import { existsSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type {
  ActiveSessionSnapshot,
  ContextBreakdown,
  GenerationMetrics,
  ProviderKind,
  ReadWriteRatios,
  RecentRequestPoint,
  RequestErrorSummary,
  TurnMetricsSummary,
} from './protocol.ts'

const ACTIVE_STEP_STATUSES = new Set([1, 2, 8, 9, 11])
const MIN_USAGE_EPOCH_S = 1577836800 // 2020-01-01T00:00:00Z
const isValidEpochSec = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= MIN_USAGE_EPOCH_S && v < 4e9

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  return Buffer.alloc(0)
}

function bytesToUtf8(buf: Uint8Array | undefined): string {
  if (!buf || buf.length === 0) return ''
  return Buffer.from(buf).toString('utf8')
}

export function readVarint(buf: Uint8Array, offset: number): [number, number] {
  let val = 0n
  let shift = 0n
  let i = offset
  while (i < buf.length && i - offset < 10) {
    const b = buf[i++]
    if (i - offset === 10 && b > 1) {
      throw new RangeError('Invalid 64-bit protobuf varint')
    }
    val |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) {
      return [Number(val), i]
    }
    shift += 7n
  }
  throw new RangeError('Truncated protobuf varint')
}

export type PbFieldValue = number | Uint8Array
export type PbMap = Map<number, PbFieldValue[]>

export function parsePbMap(buf: Uint8Array): PbMap {
  const fields: PbMap = new Map()
  let i = 0
  while (i < buf.length) {
    try {
      const [tag, nextI] = readVarint(buf, i)
      i = nextI
      const fn = tag >>> 3
      const wt = tag & 7
      if (fn === 0) break
      let list = fields.get(fn)
      if (!list) {
        list = []
        fields.set(fn, list)
      }
      if (wt === 0) {
        const [val, nI] = readVarint(buf, i)
        i = nI
        list.push(val)
      } else if (wt === 2) {
        const [len, nI] = readVarint(buf, i)
        i = nI
        if (len < 0 || i + len > buf.length) break
        list.push(buf.subarray(i, i + len))
        i += len
      } else if (wt === 5) {
        list.push(buf.subarray(i, i + 4))
        i += 4
      } else if (wt === 1) {
        list.push(buf.subarray(i, i + 8))
        i += 8
      } else {
        break
      }
    } catch {
      break
    }
  }
  return fields
}

function firstInt(fields: PbMap, key: number): number | undefined {
  const val = fields.get(key)?.[0]
  return typeof val === 'number' ? val : undefined
}

function firstBuf(fields: PbMap, key: number): Uint8Array {
  const val = fields.get(key)?.[0]
  return val instanceof Uint8Array ? val : Buffer.alloc(0)
}

export function classifyRequestError(raw = '', retryCount = 0): RequestErrorSummary {
  const cleaned = String(raw || '')
    .trim()
    .replace(/https?:\/\/[^\s"'<>]+/g, '<API>')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 360)
  if (!cleaned) return { kind: 'none', retryAfter: '', retryCount, raw: '' }
  const lower = cleaned.toLowerCase()
  const retryMatch = cleaned.match(/\b(?:retry|reset|wait|after)\s*(?:in|after)?\s*([0-9]+(?:\.[0-9]+)?\s*(?:ms|s|m|h|sec(?:ond)?s?|min(?:ute)?s?))/i)
  const retryAfter = retryMatch ? retryMatch[1] : ''

  if (/\bcontext cancel(?:ed|led)\b|user cancel(?:led|ed)|cancel(?:led|ed) by user|request was aborted|aborterror/i.test(cleaned)) {
    return { kind: 'canceled', retryAfter, retryCount, raw: cleaned }
  }
  if (/input token count(?:\s*\([^)]*\)|\s+[\d,]+)?\s+exceeds|context\s*(?:window|length|tokens?|limit|size|capacity)?.{0,35}(?:exceed|too long)|maximum context length|prompt (?:exceeds maximum context length|is too long)|max_tokens exceeded/i.test(cleaned)) {
    return { kind: 'context_overflow', retryAfter, retryCount, raw: cleaned }
  }
  if (/\b(?:deadline[ _]exceeded|(?:idle|request|connect(?:ion)?|i\/o)\s*timeout|timed out|etimedout|timeouterror)\b/i.test(lower)) {
    return { kind: 'request_timeout', retryAfter, retryCount, raw: cleaned }
  }
  if (/unauthenticated|unauthorized|permission[ _]denied|\b401\b|\b403\b|invalid api key|credentials expired/i.test(lower)) {
    return { kind: 'auth_error', retryAfter, retryCount, raw: cleaned }
  }
  if (/\beof\b|econnreset|econnrefused|enotfound|ehostunreach|enetunreach|connection reset|connection refused|socket hang up|fetch failed|networkerror|disconnected|network/i.test(lower)) {
    return { kind: 'network_error', retryAfter, retryCount, raw: cleaned }
  }
  if (/unavailable|server overloaded|high demand|bad gateway|service unavailable|\b50[0234]\b/i.test(lower)) {
    return { kind: 'service_unavailable', retryAfter, retryCount, raw: cleaned }
  }
  if (lower.includes('quota') || lower.includes('exhausted') || lower.includes('insufficient')) {
    return { kind: 'quota_exhausted', retryAfter, retryCount, raw: cleaned }
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('resource_exhausted') || lower.includes('too many requests')) {
    return { kind: 'rate_limited', retryAfter, retryCount, raw: cleaned }
  }
  return { kind: 'unknown', retryAfter, retryCount, raw: cleaned }
}

export function summarizeGeneration(raw: {
  requestIndex?: number | null
  ttft?: number | null
  streaming?: number | null
  output?: number | null
  reply?: number | null
  thinking?: number | null
} | null): GenerationMetrics {
  const num = (v: unknown): number | null =>
    v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null
  const ttft = num(raw?.ttft)
  const streaming = num(raw?.streaming)
  const duration = ttft !== null && streaming !== null ? ttft + streaming : null
  const output = num(raw?.output)
  const reply = num(raw?.reply)
  const thinking = num(raw?.thinking)
  const splitMatches = output !== null && reply !== null && thinking !== null && output === reply + thinking
  return {
    requestIndex: raw?.requestIndex ?? null,
    ttft,
    streaming,
    duration,
    output,
    reply: splitMatches ? reply : null,
    thinking: splitMatches ? thinking : null,
    tps: output !== null && output > 0 && duration !== null && duration > 0 ? output / duration : null,
    decodeTps: output !== null && output > 0 && streaming !== null && streaming > 0 ? output / streaming : null,
  }
}

type AttemptUsage = {
  read: number | null
  cachedRead: number | null
  uncachedRead: number | null
  write: number | null
  thinking: number | null
}

function recordedTokenUsage(fields: PbMap, confirmedZero = false): AttemptUsage {
  const reported = confirmedZero || [2, 3, 5, 9, 10].some((k) => fields.has(k))
  const value = (k: number) => firstInt(fields, k) || 0
  const splitMatches = value(3) === value(9) + value(10)
  return {
    read: reported ? value(2) + value(5) : null,
    cachedRead: reported ? value(5) : null,
    uncachedRead: reported ? value(2) : null,
    write: reported && splitMatches ? value(10) : null,
    thinking: reported && splitMatches ? value(9) : null,
  }
}

export type ParsedGenRow = {
  turn: number
  at: number | null
  id: string
  uncachedIn: number
  cachedIn: number
  cacheWrite: number
  contextTokens: number
  outTokens: number
  thinkTokens: number
  totalOutput: number
  maxContextTokens: number
  lastStepIndex: number
  stepIndices: number[]
  requestError: RequestErrorSummary
  attempts: { usage: AttemptUsage }[]
  missingAttempts: number
  pendingAttempt: boolean
  modelDisplayName: string
  responseModel: string
  modelName: string
  generation: {
    requestIndex: number
    ttft: number | null
    streaming: number | null
    output: number | null
    reply: number | null
    thinking: number | null
  }
}

function parseStepIndices(top: PbMap): number[] {
  const stepIndices: number[] = []
  for (const value of top.get(2) || []) {
    if (typeof value === 'number') {
      stepIndices.push(value)
    } else {
      let offset = 0
      while (offset < value.length) {
        try {
          const [idx, next] = readVarint(value, offset)
          stepIndices.push(idx)
          offset = next
        } catch {
          break
        }
      }
    }
  }
  return stepIndices
}

function extractEpochFromDurationMap(buf: Uint8Array): number | null {
  if (!buf.length) return null
  const fields = parsePbMap(buf)
  const sec = firstInt(fields, 1)
  if (sec === undefined) return null
  const nano = firstInt(fields, 2) || 0
  return sec * 1000 + nano / 1e6
}

export function parseGenRow(
  idx: number,
  data: unknown,
  stepMetadata?: (stepIndex: number) => Uint8Array | undefined,
  includeTurnMetrics = true,
): ParsedGenRow | null {
  const buf = toBytes(data)
  if (!buf.length) return null
  const top = parsePbMap(buf)
  if (!top.has(1)) return null
  const stepIndices = parseStepIndices(top)
  const m1 = parsePbMap(firstBuf(top, 1))
  const usage = parsePbMap(firstBuf(m1, 4))

  const uncachedIn = firstInt(usage, 2) || 0
  const cachedIn = firstInt(usage, 5) || 0
  const cacheWrite = firstInt(usage, 4) || 0
  const thinkTokens = firstInt(usage, 9) || 0
  const outTokens = firstInt(usage, 10) || 0
  const totalOutput = firstInt(usage, 3) || 0
  const contextTokens = uncachedIn + cachedIn

  const duration = (field: number): number | null => {
    if (!m1.has(field)) return null
    const f = parsePbMap(firstBuf(m1, field))
    return (firstInt(f, 1) || 0) + (firstInt(f, 2) || 0) / 1e9
  }
  const ttft = duration(11)
  const streaming = duration(12)

  const retries = (m1.get(17) || []).filter((x): x is Uint8Array => x instanceof Uint8Array)
  const rawRetryCount = firstInt(m1, 14)
  const validRetryCount = rawRetryCount !== undefined && Number.isInteger(rawRetryCount) && rawRetryCount >= 0 && rawRetryCount <= 0x7fffffff ? rawRetryCount : 0
  const hasOutput = m1.has(4) && (usage.has(3) || (ttft !== null && streaming !== null))
  const retryErrorTexts = retries.map((r) => bytesToUtf8(firstBuf(parsePbMap(r), 3)).trim())
  const failedRetryCount = retryErrorTexts.filter(Boolean).length
  const totalRetries = Math.max(validRetryCount, failedRetryCount, retries.length > 1 ? retries.length - 1 : 0)
  const lastRetryErr = retryErrorTexts.at(-1) || (!hasOutput ? [...retryErrorTexts].reverse().find(Boolean) || '' : '')
  const requestError = classifyRequestError(lastRetryErr, hasOutput && !retryErrorTexts.at(-1) ? 0 : totalRetries)
  let attempts: { usage: AttemptUsage }[] = []
  let missingAttempts = 0
  let pendingAttempt = false
  if (includeTurnMetrics) {
    const retryCount = validRetryCount
    const hasAttempt = retries.length > 0 || hasOutput || ttft !== null || streaming !== null || top.has(5) || retryCount > 0
    attempts = retries.map((value, index) => {
      const info = parsePbMap(value)
      const counters = parsePbMap(firstBuf(info, 2))
      const finalSuccess = index === retries.length - 1 && !firstBuf(info, 3).length && hasOutput
      const reported = [2, 3, 5, 9, 10].some((k) => counters.has(k))
      return { usage: recordedTokenUsage(finalSuccess && !reported ? usage : counters, finalSuccess) }
    })
    if (hasAttempt && attempts.length === 0) {
      attempts.push({ usage: recordedTokenUsage(usage, hasOutput) })
    }
    if (hasAttempt) {
      missingAttempts = Math.max(0, retryCount + 1 - attempts.length)
    }
    pendingAttempt = !hasAttempt && stepIndices.length > 0
  }

  let maxContextTokens = 0
  let startedAtSec: number | undefined
  if (m1.has(9)) {
    const m9 = parsePbMap(firstBuf(m1, 9))
    if (m9.has(10)) {
      const m10 = parsePbMap(firstBuf(m9, 10))
      maxContextTokens = firstInt(m10, 4) || 0
    }
    if (m9.has(4)) {
      startedAtSec = firstInt(parsePbMap(firstBuf(m9, 4)), 1)
    }
  }

  if (!isValidEpochSec(startedAtSec) && stepMetadata) {
    for (const sIdx of stepIndices) {
      const sm = stepMetadata(sIdx)
      if (!sm) continue
      const tsSec = firstInt(parsePbMap(firstBuf(parsePbMap(sm), 1)), 1)
      if (isValidEpochSec(tsSec)) {
        startedAtSec = tsSec
        break
      }
    }
  }

  let lastStepIndex = -1
  for (const kvRaw of m1.get(20) || []) {
    if (!(kvRaw instanceof Uint8Array)) continue
    const kv = parsePbMap(kvRaw)
    if (bytesToUtf8(firstBuf(kv, 1)) === 'last_step_index') {
      const n = Number(bytesToUtf8(firstBuf(kv, 2)))
      if (Number.isFinite(n)) lastStepIndex = n
      break
    }
  }

  const responseId = bytesToUtf8(firstBuf(usage, 11))
  const messageId = bytesToUtf8(firstBuf(usage, 7))
  const apiProvider = firstInt(usage, 6) || 0
  const id = responseId ? `r${apiProvider}:${responseId}` : messageId ? `m${apiProvider}:${messageId}` : ''
  const modelDisplayName = bytesToUtf8(firstBuf(m1, 21)).trim().slice(0, 80)
  const responseModel = bytesToUtf8(firstBuf(m1, 19)).trim().slice(0, 80)
  const modelName = modelDisplayName || responseModel

  return {
    turn: idx,
    at: isValidEpochSec(startedAtSec) ? startedAtSec * 1000 : null,
    id,
    uncachedIn,
    cachedIn,
    cacheWrite,
    contextTokens,
    outTokens,
    thinkTokens,
    totalOutput,
    maxContextTokens,
    lastStepIndex,
    stepIndices,
    requestError,
    attempts,
    missingAttempts,
    pendingAttempt,
    modelDisplayName,
    responseModel,
    modelName,
    generation: {
      requestIndex: idx,
      ttft,
      streaming,
      output: hasOutput ? totalOutput : null,
      reply: hasOutput ? outTokens : null,
      thinking: hasOutput ? thinkTokens : null,
    },
  }
}

export type UsageRequestRecord = {
  id: string
  at: number | null
  model: string
  provider: ProviderKind
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
  reply: number
  ttft: number | null
  duration: number | null
  source: string
}

export function parseUsageRow(
  data: unknown,
  stepMetadata: (stepIndex: number) => Uint8Array | undefined,
  provider: ProviderKind,
  source: string,
): UsageRequestRecord | null {
  const buf = toBytes(data)
  if (!buf.length) return null
  const top = parsePbMap(buf)
  const chat = parsePbMap(firstBuf(top, 1))
  const usage = parsePbMap(firstBuf(chat, 4))
  const uncached = firstInt(usage, 2) || 0
  const cacheRead = firstInt(usage, 5) || 0
  const cacheWrite = firstInt(usage, 4) || 0
  const output = firstInt(usage, 3) || 0
  if (!uncached && !cacheRead && !cacheWrite && !output) return null

  const thinkingRaw = firstInt(usage, 9) || 0
  const replyRaw = firstInt(usage, 10) || 0
  const splitOk = output > 0 && output === thinkingRaw + replyRaw
  const thinking = splitOk ? thinkingRaw : 0
  const reply = splitOk ? replyRaw : output

  const dur = (field: number): number | null => {
    if (!chat.has(field)) return null
    const f = parsePbMap(firstBuf(chat, field))
    return (firstInt(f, 1) || 0) + (firstInt(f, 2) || 0) / 1e9
  }
  const ttft = dur(11)
  const streaming = dur(12)
  const duration = ttft !== null && streaming !== null ? ttft + streaming : null

  const seconds = (stamp: Uint8Array) => firstInt(parsePbMap(stamp), 1)
  let startedAt = seconds(firstBuf(parsePbMap(firstBuf(chat, 9)), 4))
  if (!isValidEpochSec(startedAt)) {
    startedAt = undefined
    for (const sIdx of parseStepIndices(top)) {
      const candidate = seconds(firstBuf(parsePbMap(toBytes(stepMetadata(sIdx))), 1))
      if (isValidEpochSec(candidate)) {
        startedAt = candidate
        break
      }
    }
  }

  const responseId = bytesToUtf8(firstBuf(usage, 11))
  const messageId = bytesToUtf8(firstBuf(usage, 7))
  const apiProvider = firstInt(usage, 6) || 0
  const id = responseId ? `r${apiProvider}:${responseId}` : messageId ? `m${apiProvider}:${messageId}` : ''
  const model = bytesToUtf8(firstBuf(chat, 21)).trim().slice(0, 80) || bytesToUtf8(firstBuf(chat, 19)).trim().slice(0, 80)

  return {
    id,
    at: isValidEpochSec(startedAt) ? startedAt * 1000 : null,
    model,
    provider,
    uncached,
    cacheRead,
    cacheWrite,
    output,
    thinking,
    reply,
    ttft,
    duration,
    source,
  }
}

export function openSqliteReadOnly(dbPath: string, immutable = false): DatabaseSync {
  const hasActiveWal = (statSync(dbPath + '-wal', { throwIfNoEntry: false })?.size || 0) > 0
  const useImmutable = immutable && !hasActiveWal
  let location: string | URL = dbPath
  if (useImmutable) {
    const url = pathToFileURL(dbPath)
    url.searchParams.set('immutable', '1')
    location = url
  }
  const db = new DatabaseSync(location, { readOnly: true, timeout: 150 })
  if (!useImmutable) {
    try {
      db.exec('PRAGMA busy_timeout = 150')
    } catch {
      // Ignore busy pragma failure on immutable/locked files.
    }
  }
  return db
}

export function readAgyConversationUsage(
  dbPath: string,
  provider: ProviderKind,
  { immutable = true } = {},
): UsageRequestRecord[] {
  const db = openSqliteReadOnly(dbPath, immutable)
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) {
      return []
    }
    const hasSteps = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get())
    let stepStmt: ReturnType<DatabaseSync['prepare']> | null = null
    const stepMetadata = hasSteps
      ? (index: number) => {
          stepStmt ??= db.prepare('SELECT metadata FROM steps WHERE idx = ?')
          return stepStmt.get(index)?.metadata as Uint8Array | undefined
        }
      : () => undefined
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').all()
    const out: UsageRequestRecord[] = []
    for (const row of rows) {
      const parsed = parseUsageRow(row.data, stepMetadata, provider, dbPath)
      if (parsed) out.push(parsed)
    }
    return out
  } finally {
    db.close()
  }
}

type TurnStep = {
  idx: number
  step_type: number
  status: number
  completedAtMs: number
  recordedCompletedAtMs: number | null
  createdAtMs: number | null
  inputStartedAtMs: number | null
  generatingAtMs: number | null
  terminalAtMs: number | null
  executionId: string
}

export function readAgyConversationSnapshot(
  dbPath: string,
  meta: {
    id: string
    nativeId: string
    provider: ProviderKind
    title: string
    workspaceId: string | null
    workspaceName: string | null
    branch: string | null
    updatedAt?: number
  },
): ActiveSessionSnapshot {
  const db = openSqliteReadOnly(dbPath, false)
  let rawRows: { idx: number; data: unknown }[] = []
  let cpRows: { idx: number }[] = []
  let lastStepEpochMs = 0
  let userStepIndex: number | null = null
  let metricsUserStepIndex: number | null = null
  let turnSteps: TurnStep[] = []
  let executors: { reason: number; lastStepIndex: number; executionId: string }[] = []
  let subagent = false
  const stepMetaCache = new Map<number, Uint8Array>()

  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").get()) {
      const blob = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get()?.data
      const trajMeta = parsePbMap(toBytes(blob))
      subagent = Boolean(firstBuf(trajMeta, 5).length && firstBuf(trajMeta, 8).length)
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) {
      rawRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all() as { idx: number; data: unknown }[]
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get()) {
      cpRows = db.prepare('SELECT idx FROM steps WHERE step_type = 23 ORDER BY idx DESC').all() as { idx: number }[]
      userStepIndex = (db.prepare('SELECT idx FROM steps WHERE step_type = 14 AND status != 11 ORDER BY idx DESC LIMIT 1').get()?.idx as number | undefined) ?? null
      metricsUserStepIndex = (db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1').get()?.idx as number | undefined) ?? null
      const allSteps = db.prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC').all() as {
        idx: number
        step_type: number
        status: number
        metadata: Uint8Array
      }[]
      for (const s of allSteps) {
        if (s.metadata) stepMetaCache.set(s.idx, toBytes(s.metadata))
      }
      const firstTurnStep = subagent ? 0 : (userStepIndex ?? metricsUserStepIndex)
      if (firstTurnStep !== null) {
        turnSteps = allSteps
          .filter((s) => s.idx >= firstTurnStep)
          .map((step) => {
            const fields = parsePbMap(toBytes(step.metadata))
            const stamp = firstBuf(fields, 7).length ? firstBuf(fields, 7) : firstBuf(fields, 8)
            const time = stamp.length ? parsePbMap(stamp) : new Map()
            const transitions = (parsePbMap(firstBuf(fields, 26)).get(1) || [])
              .filter((v): v is Uint8Array => v instanceof Uint8Array)
              .map((v) => parsePbMap(v))
            const generating = transitions
              .filter((item) => firstInt(item, 1) === 8)
              .map((item) => extractEpochFromDurationMap(firstBuf(item, 2)))
              .filter((v): v is number => v !== null)
            const terminal = transitions
              .filter((item) => [3, 6, 7, 12].includes(firstInt(item, 1) || 0))
              .map((item) => extractEpochFromDurationMap(firstBuf(item, 2)))
              .filter((v): v is number => v !== null)
            let inputStartedAtMs: number | null = null
            if (step.step_type === 14) {
              for (const item of transitions) {
                const st = firstInt(item, 1)
                if (st === 11) inputStartedAtMs = null
                else if (st === 2 || st === 3) inputStartedAtMs ??= extractEpochFromDurationMap(firstBuf(item, 2))
              }
            }
            return {
              idx: step.idx,
              step_type: step.step_type,
              status: step.status,
              completedAtMs: (firstInt(time, 1) || 0) * 1000 + (firstInt(time, 2) || 0) / 1e6,
              recordedCompletedAtMs: extractEpochFromDurationMap(firstBuf(fields, 8)),
              createdAtMs: extractEpochFromDurationMap(firstBuf(fields, 1)),
              inputStartedAtMs,
              generatingAtMs: generating.length ? Math.min(...generating) : null,
              terminalAtMs: terminal.length ? Math.max(...terminal) : null,
              executionId: bytesToUtf8(firstBuf(fields, 12)),
            }
          })
      }
      const lastStep = allSteps.at(-1)
      if (lastStep?.metadata) {
        const tsSec = firstInt(parsePbMap(firstBuf(parsePbMap(toBytes(lastStep.metadata)), 1)), 1)
        if (tsSec) lastStepEpochMs = tsSec * 1000
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='executor_metadata'").get()) {
        executors = (db.prepare('SELECT data FROM executor_metadata ORDER BY idx').all() as { data: Uint8Array }[]).map((row) => {
          const fields = parsePbMap(toBytes(row.data))
          return {
            reason: firstInt(fields, 1) || 0,
            lastStepIndex: fields.size ? (firstInt(fields, 3) ?? 0) : -1,
            executionId: bytesToUtf8(firstBuf(fields, 9)),
          }
        })
      }
    }
  } finally {
    db.close()
  }

  if (!lastStepEpochMs) {
    try {
      const m1 = statSync(dbPath)?.mtimeMs || 0
      const m2 = existsSync(dbPath + '-wal') ? (statSync(dbPath + '-wal')?.mtimeMs || 0) : 0
      lastStepEpochMs = Math.max(m1, m2)
    } catch {
      lastStepEpochMs = 0
    }
  }

  const stepMetaLookup = (sIdx: number) => stepMetaCache.get(sIdx)
  const turns: ParsedGenRow[] = []
  const parsedRequests: ParsedGenRow[] = []
  let maxContextTokens = 0
  let latestGeneration: ParsedGenRow['generation'] | null = null
  let latestTurnRequest: ParsedGenRow | null = null
  let latestModel = ''

  for (const row of rawRows) {
    const parsed = parseGenRow(row.idx, row.data, stepMetaLookup, true)
    if (!parsed) continue
    parsedRequests.push(parsed)
    latestGeneration = parsed.generation
    if (parsed.modelName) latestModel = parsed.modelName
    const earlierRequest = userStepIndex !== null && parsed.lastStepIndex >= 0 && parsed.lastStepIndex < userStepIndex
    if (!earlierRequest) latestTurnRequest = parsed
    if (parsed.maxContextTokens > 0) maxContextTokens = parsed.maxContextTokens
    if (parsed.contextTokens > 0) turns.push(parsed)
  }

  let epochStart = 0
  const compactionIndices = new Set<number>()
  if (turns.length > 0) {
    let foundLatestCp = false
    for (const cp of cpRows) {
      const postIdx = turns.findIndex((t) => t.lastStepIndex >= cp.idx)
      if (postIdx >= 0) {
        compactionIndices.add(postIdx)
        if (!foundLatestCp) {
          epochStart = postIdx
          foundLatestCp = true
        }
      }
    }
    for (let i = epochStart + 1; i < turns.length; i++) {
      if (turns[i].contextTokens < turns[i - 1].contextTokens * 0.7) {
        compactionIndices.add(i)
        epochStart = i
      }
    }
  }
  const compactionCount = Math.max(cpRows.length, compactionIndices.size)

  const latest = turns.at(-1) || {
    uncachedIn: 0,
    cachedIn: 0,
    contextTokens: 0,
    outTokens: 0,
    thinkTokens: 0,
  }
  if (turns.length === 0 || latest.contextTokens === 0) {
    lastStepEpochMs = 0
  }

  let rawOut = 0
  let rawThink = 0
  for (let i = epochStart; i < turns.length - 1; i++) {
    rawOut += turns[i].outTokens
    rawThink += turns[i].thinkTokens
  }
  const turn0Tokens = Math.min(turns[epochStart]?.contextTokens || 0, latest.contextTokens)
  const availGen = Math.max(0, latest.contextTokens - turn0Tokens)
  const genSum = rawOut + rawThink
  const genScale = genSum > availGen && genSum > 0 ? availGen / genSum : 1
  const totalOutputTokens = Math.round(rawOut * genScale)
  const totalThinkingTokens = Math.round(rawThink * genScale)
  const readTokens = Math.max(0, latest.contextTokens - turn0Tokens - totalOutputTokens - totalThinkingTokens)

  // Session speed & TTFT aggregates
  let totalSpeedOutput = 0
  let totalSpeedDuration = 0
  const tpsValues: number[] = []
  const ttftValues: number[] = []
  for (const req of parsedRequests) {
    if (req.requestError.kind !== 'none') continue
    const gen = summarizeGeneration(req.generation)
    if (gen.ttft !== null) ttftValues.push(gen.ttft)
    if (gen.tps !== null && gen.output && gen.duration) {
      totalSpeedOutput += gen.output
      totalSpeedDuration += gen.duration
      tpsValues.push(gen.tps)
    }
  }
  let tpsStdDev: number | null = null
  if (tpsValues.length >= 2) {
    const mean = tpsValues.reduce((s, v) => s + v, 0) / tpsValues.length
    const variance = tpsValues.reduce((s, v) => s + (v - mean) ** 2, 0) / tpsValues.length
    tpsStdDev = Math.sqrt(variance)
  }

  // Whole-conversation cumulative usage (deduplicated by response/message ID)
  const seenIds = new Set<string>()
  let sessionUncached = 0
  let sessionCacheRead = 0
  let sessionCacheWrite = 0
  let sessionTotalWrite = 0
  let sessionReply = 0
  let sessionThinking = 0
  let cacheMissCount = 0

  const recentRequests: RecentRequestPoint[] = []
  for (const req of parsedRequests) {
    if (req.contextTokens > 0 && req.cachedIn === 0 && (userStepIndex === null || req.lastStepIndex < 0 || req.lastStepIndex >= userStepIndex)) {
      cacheMissCount++
    }
    const gen = summarizeGeneration(req.generation)
    recentRequests.push({
      index: req.turn,
      at: req.at,
      model: req.modelName || latestModel,
      uncached: req.uncachedIn,
      cacheRead: req.cachedIn,
      cacheWrite: req.cacheWrite,
      output: req.totalOutput,
      reply: gen.reply,
      thinking: gen.thinking,
      contextTokens: req.contextTokens,
      cacheHitPct: req.contextTokens > 0 ? (req.cachedIn / req.contextTokens) * 100 : null,
      ttft: gen.ttft,
      streaming: gen.streaming,
      duration: gen.duration,
      tps: gen.tps,
      errorKind: req.requestError.kind,
    })

    if (req.id) {
      if (seenIds.has(req.id)) continue
      seenIds.add(req.id)
    }
    if (!req.uncachedIn && !req.cachedIn && !req.cacheWrite && !req.totalOutput) continue
    sessionUncached += req.uncachedIn
    sessionCacheRead += req.cachedIn
    sessionCacheWrite += req.cacheWrite
    sessionTotalWrite += req.totalOutput
    if (req.totalOutput === req.outTokens + req.thinkTokens) {
      sessionReply += req.outTokens
      sessionThinking += req.thinkTokens
    } else {
      sessionReply += req.totalOutput
    }
  }

  // Request error & active multi-retry visibility (cleared if a newer response resumed or turn completed cleanly)
  const turnMetrics = summarizeTurnMetrics(parsedRequests, turnSteps, metricsUserStepIndex, executors)
  let requestError = latestTurnRequest?.requestError ?? classifyRequestError()
  if ((requestError.kind !== 'none' || requestError.retryCount > 0) && latestTurnRequest?.stepIndices.length) {
    const lastOutputIndex = latestTurnRequest.stepIndices.reduce((m, i) => Math.max(m, i), -1)
    const lastOutput = turnSteps.find((s) => s.idx === lastOutputIndex)
    const failedAt = lastOutput ? (lastOutput.recordedCompletedAtMs || lastOutput.terminalAtMs) : 0
    const resumed = lastOutput && turnSteps.some(
      (step) =>
        step.idx > lastOutputIndex &&
        step.step_type === 15 &&
        (step.status === 8 || (step.status === 3 && (step.generatingAtMs || 0) > 0)) &&
        (!lastOutput.executionId || step.executionId === lastOutput.executionId) &&
        (!failedAt || (step.createdAtMs || 0) >= failedAt),
    )
    if (resumed) requestError = classifyRequestError()
  }
  if (requestError.kind === 'none' && requestError.retryCount > 0 && turnMetrics?.state !== 'running') {
    requestError = classifyRequestError()
  }
  const ctx = latest.contextTokens
  const hasMax = maxContextTokens > 0
  const replyPlusThink = sessionReply + sessionThinking
  const totalRead = sessionUncached + sessionCacheRead + sessionCacheWrite
  const readPlusWrite = totalRead + sessionTotalWrite
  const uncachedPlusWrite = sessionUncached + sessionTotalWrite

  const context: ContextBreakdown = {
    contextTokens: ctx,
    maxContextTokens,
    usedPct: hasMax ? (ctx / maxContextTokens) * 100 : null,
    remainingTokens: hasMax ? Math.max(0, maxContextTokens - ctx) : null,
    cachedIn: latest.cachedIn,
    uncachedIn: latest.uncachedIn,
    turn0Tokens,
    readTokens,
    totalOutputTokens,
    totalThinkingTokens,
    compactionCount,
    turn0PctOfLimit: hasMax ? (turn0Tokens / maxContextTokens) * 100 : null,
    readPctOfLimit: hasMax ? (readTokens / maxContextTokens) * 100 : null,
    thinkPctOfLimit: hasMax ? (totalThinkingTokens / maxContextTokens) * 100 : null,
    writePctOfLimit: hasMax ? (totalOutputTokens / maxContextTokens) * 100 : null,
    turn0PctOfUsed: ctx > 0 ? (turn0Tokens / ctx) * 100 : null,
    readPctOfUsed: ctx > 0 ? (readTokens / ctx) * 100 : null,
    thinkPctOfUsed: ctx > 0 ? (totalThinkingTokens / ctx) * 100 : null,
    writePctOfUsed: ctx > 0 ? (totalOutputTokens / ctx) * 100 : null,
  }

  const ratios: ReadWriteRatios = {
    totalRead,
    totalWrite: sessionTotalWrite,
    uncachedRead: sessionUncached,
    cacheRead: sessionCacheRead,
    cacheWrite: sessionCacheWrite,
    replyTokens: sessionReply,
    thinkingTokens: sessionThinking,
    readSharePct: readPlusWrite > 0 ? (totalRead / readPlusWrite) * 100 : null,
    writeSharePct: readPlusWrite > 0 ? (sessionTotalWrite / readPlusWrite) * 100 : null,
    readToWriteRatio: sessionTotalWrite > 0 ? totalRead / sessionTotalWrite : null,
    uncachedReadSharePct: uncachedPlusWrite > 0 ? (sessionUncached / uncachedPlusWrite) * 100 : null,
    uncachedWriteSharePct: uncachedPlusWrite > 0 ? (sessionTotalWrite / uncachedPlusWrite) * 100 : null,
    uncachedToWriteRatio: sessionTotalWrite > 0 ? sessionUncached / sessionTotalWrite : null,
    replySharePct: replyPlusThink > 0 ? (sessionReply / replyPlusThink) * 100 : null,
    thinkingSharePct: replyPlusThink > 0 ? (sessionThinking / replyPlusThink) * 100 : null,
    sessionCacheHitPct: totalRead > 0 ? (sessionCacheRead / totalRead) * 100 : null,
    latestCacheHitPct: ctx > 0 ? (latest.cachedIn / ctx) * 100 : null,
  }

  return {
    id: meta.id,
    nativeId: meta.nativeId,
    provider: meta.provider,
    title: meta.title,
    workspaceId: meta.workspaceId,
    workspaceName: meta.workspaceName,
    branch: meta.branch,
    model: latestModel || 'Antigravity',
    updatedAt: meta.updatedAt || lastStepEpochMs || Date.now(),
    lastStepEpochMs,
    cacheMissCount,
    context,
    ratios,
    generation: summarizeGeneration(latestGeneration),
    avgTps: totalSpeedDuration > 0 ? totalSpeedOutput / totalSpeedDuration : null,
    tpsStdDev,
    avgTtft: ttftValues.length ? ttftValues.reduce((s, v) => s + v, 0) / ttftValues.length : null,
    minTtft: ttftValues.length ? Math.min(...ttftValues) : null,
    maxTtft: ttftValues.length ? Math.max(...ttftValues) : null,
    measuredSpeedRequests: tpsValues.length,
    measuredTtftRequests: ttftValues.length,
    turnMetrics,
    requestError,
    recentRequests: recentRequests.slice(-24),
  }
}

function summarizeTurnMetrics(
  requests: ParsedGenRow[],
  steps: TurnStep[],
  userStepIndex: number | null,
  executors: { reason: number; lastStepIndex: number; executionId: string }[],
): TurnMetricsSummary | null {
  if (!Number.isInteger(userStepIndex)) return null
  const user = steps.find((s) => s.idx === userStepIndex && s.step_type === 14)
  if (!user) return null
  const scope = steps.filter((s) => s.idx >= userStepIndex!)
  const attributable = requests.filter((r) => r.lastStepIndex >= userStepIndex!)
  const ambiguous = requests.some((r) => r.lastStepIndex < 0 && r.stepIndices.some((i) => i > userStepIndex!))
  const active = scope.some((s) => s.step_type !== 14 && ACTIVE_STEP_STATUSES.has(s.status))
  const executor = executors.filter((item) => item.lastStepIndex >= userStepIndex!).at(-1)
  const finalStep = executor && scope.find((s) => s.idx === executor.lastStepIndex)
  const laterExecution = executor && scope.some((s) => s.idx > executor.lastStepIndex && ![14, 101, 17].includes(s.step_type))
  const executionMatches = finalStep && (!executor.executionId || !finalStep.executionId || executor.executionId === finalStep.executionId)

  let state: TurnMetricsSummary['state'] = 'unknown'
  let endedAtMs: number | null = null
  if (user.status === 11) {
    state = 'queued'
  } else if (active) {
    state = 'running'
  } else if (executor && executionMatches && !laterExecution && ![0, 7, 12].includes(executor.reason)) {
    state = executor.reason === 1 ? 'failed' : [2, 3, 6, 11].includes(executor.reason) ? 'interrupted' : 'completed'
    if (executor.reason === 2 && finalStep) {
      const lastCompleted = finalStep.recordedCompletedAtMs || finalStep.terminalAtMs || 0
      const cancels = scope
        .filter((s) => [6, 12].includes(s.status) && (!executor.executionId || !s.executionId || s.executionId === executor.executionId))
        .map((s) => s.terminalAtMs || s.recordedCompletedAtMs)
        .filter((v): v is number => Boolean(v && v >= lastCompleted))
      endedAtMs = cancels.length ? Math.max(...cancels) : null
    } else {
      const errorStep = executor.reason === 1 ? scope.findLast((s) => s.step_type === 17 && s.idx >= executor.lastStepIndex) : undefined
      const end = errorStep || finalStep
      endedAtMs = end?.recordedCompletedAtMs || end?.terminalAtMs || null
    }
  } else if ([6, 12].includes(user.status) && scope.every((s) => s.step_type === 14)) {
    state = 'interrupted'
    endedAtMs = user.terminalAtMs
  }
  const startedAtMs = user.createdAtMs
  if (startedAtMs && endedAtMs && endedAtMs < startedAtMs) endedAtMs = null

  const attempts = attributable.flatMap((r) => r.attempts)
  const missing = attributable.reduce((s, r) => s + r.missingAttempts, 0)
  const pending = attributable.some((r) => r.pendingAttempt)
  const sumKey = (k: keyof AttemptUsage) => {
    if (ambiguous || pending || missing || attempts.some((a) => a.usage[k] === null)) return null
    return attempts.reduce((s, a) => s + (a.usage[k] ?? 0), 0)
  }

  const coveredSteps = new Set<number>()
  const waits: number[] = []
  for (const r of attributable) {
    if (r.generation.ttft !== null) {
      waits.push(r.generation.ttft)
      for (const sIdx of r.stepIndices) coveredSteps.add(sIdx)
    }
  }
  for (const step of scope) {
    if (step.step_type !== 15 || coveredSteps.has(step.idx)) continue
    if (step.createdAtMs && step.generatingAtMs && step.generatingAtMs >= step.createdAtMs) {
      waits.push((step.generatingAtMs - step.createdAtMs) / 1000)
    }
  }

  let waitingSinceMs: number | null = null
  const hasActiveTool = scope.some((s) => s.step_type !== 14 && s.step_type !== 15 && ACTIVE_STEP_STATUSES.has(s.status))
  const hasStreamingPlanner = scope.some((s) => s.step_type === 15 && s.status === 8)
  const pendingPlanner = scope.findLast((s) => s.step_type === 15 && [1, 2].includes(s.status))
  if (state === 'running' && !hasActiveTool && !hasStreamingPlanner) {
    if (pendingPlanner && !coveredSteps.has(pendingPlanner.idx) && !pendingPlanner.generatingAtMs) {
      waitingSinceMs = pendingPlanner.createdAtMs
    } else if (!pendingPlanner) {
      const relevant = scope.filter((s) => !(s.step_type === 14 && s.status === 11) && ![101, 17].includes(s.step_type))
      const last = relevant.at(-1)
      if (last) {
        waitingSinceMs = last.step_type === 14 ? last.inputStartedAtMs : (last.recordedCompletedAtMs || last.terminalAtMs)
      }
    }
  }

  return {
    state,
    startedAtMs,
    endedAtMs,
    duration: startedAtMs && endedAtMs ? (endedAtMs - startedAtMs) / 1000 : null,
    requestCount: ambiguous || pending ? null : attempts.length + missing,
    read: sumKey('read'),
    cachedRead: sumKey('cachedRead'),
    uncachedRead: sumKey('uncachedRead'),
    write: sumKey('write'),
    thinking: sumKey('thinking'),
    waits,
    waitingSinceMs,
  }
}
