import { formatCompactTokens, localDay, splitModelName } from './model_names.ts'
import type {
  ActiveSessionSnapshot,
  PulseDashboardState,
  PulseSettings,
  UsageBucket,
} from './protocol.ts'
import { computePeriodTotals } from './usage_store.ts'

export type StatusGroupId = 'context' | 'perf' | 'daily'
export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type StatusIcon = 'gauge' | 'zap' | 'bar-chart-3' | 'warning'
export type StatusSeparator = 'dot' | 'pipe' | 'slash' | 'space'
export type ContextToneMode = 'cache' | 'none'

export type ContextElementId =
  | 'latestCache'
  | 'sessionCache'
  | 'cacheState'
  | 'idleAge'
  | 'cacheMiss'
  | 'compaction'
  | 'sessionTokens'
  | 'readTokens'
  | 'writeTokens'
  | 'thinkTokens'
  | 'rwRatio'
  | 'newRwRatio'
  | 'model'
  | 'branch'

export type PerfElementId =
  | 'alerts'
  | 'tps'
  | 'decodeTps'
  | 'avgTps'
  | 'ttft'
  | 'avgTtft'
  | 'stream'
  | 'duration'
  | 'latestOut'
  | 'latestReply'
  | 'latestThink'
  | 'turnDuration'
  | 'turnReqs'

export type DailyElementId =
  | 'todayTotal'
  | 'todayCachePct'
  | 'todayRequests'
  | 'todayUncached'
  | 'todayCacheRead'
  | 'todayCacheWrite'
  | 'todayOutput'
  | 'todayRwRatio'
  | 'todayAvgTps'
  | 'todayAvgTtft'
  | 'weekTotal'
  | 'monthTotal'
  | 'allTotal'

export type StatusElementId = ContextElementId | PerfElementId | DailyElementId

export type StatusBarItemPatch = {
  id: 'pulse-context' | 'pulse-perf' | 'pulse-daily'
  group: StatusGroupId
  visible: boolean
  icon?: StatusIcon
  text?: string
  tone?: StatusTone
  tooltip?: string
}

export type StatusElementMeta = {
  id: StatusElementId
  group: StatusGroupId
  defaultOn: boolean
}

export type StatusPresetMeta = {
  id: string
  elements: StatusElementId[]
}

export type StatusRenderContext = {
  nowMs: number
  settings: PulseSettings
  active: ActiveSessionSnapshot | null
  hasContext: boolean
  hasStepTime: boolean
  ageSec: number
  ageMin: number
  isStale: boolean
  isCold: boolean
  isWarn: boolean
  cacheState: '' | 'Fresh' | 'Expiring' | 'Cold'
  cacheStateShort: '' | 'Fresh' | 'Exp' | 'Cold'
  isErrAlert: boolean
  isMultiRetry: boolean
  waitSec: number
  isSlowWait: boolean
  alertLabel: string
  alertTooltip: string
  periods: {
    today: UsageBucket
    week: UsageBucket
    month: UsageBucket
    all: UsageBucket
  }
  separator: string
}

type StatusElementDef<Id extends StatusElementId = StatusElementId> = {
  id: Id
  group: StatusGroupId
  defaultOn: boolean
  format: (ctx: StatusRenderContext, options?: { solo?: boolean }) => string | null
  placeholder?: string
}

const SEPARATOR_MAP: Record<StatusSeparator, string> = {
  dot: ' · ',
  pipe: ' | ',
  slash: ' / ',
  space: '  ',
}

export function resolveSeparator(sep: StatusSeparator): string {
  return SEPARATOR_MAP[sep] ?? SEPARATOR_MAP.dot
}

function fmtSecCompact(sec: number | null | undefined): string | null {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return null
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return s > 0 ? `${m}m${s}s` : `${m}m`
}

function fmtRatioCompact(ratio: number | null | undefined): string | null {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio) || ratio < 0) return null
  return `${ratio >= 100 ? Math.round(ratio) : ratio.toFixed(1)}:1`
}

function fmtIdleAgeCompact(ageSec: number): string {
  if (ageSec < 60) return `${ageSec}s`
  return `${Math.floor(ageSec / 60)}m`
}

function truncateLabel(raw: string, maxLen: number): string {
  const clean = raw.trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, Math.max(1, maxLen - 1)) + '…'
}

function fmtShortModel(model: string): string | null {
  const trimmed = model.trim()
  if (!trimmed) return null
  if (trimmed.length <= 24) return trimmed
  const { family } = splitModelName(trimmed)
  return truncateLabel(family || trimmed, 22)
}

function bucketTotalTokens(b: UsageBucket): number {
  return b.uncached + b.cacheRead + b.cacheWrite + b.output
}

function bucketInputTokens(b: UsageBucket): number {
  return b.uncached + b.cacheRead + b.cacheWrite
}

function bucketCacheHitPct(b: UsageBucket): number | null {
  const totalIn = bucketInputTokens(b)
  return totalIn > 0 ? Math.round((b.cacheRead / totalIn) * 100) : null
}

function bucketRwRatio(b: UsageBucket): number | null {
  return b.output > 0 ? bucketInputTokens(b) / b.output : null
}

function bucketAvgTps(b: UsageBucket): number | null {
  return b.speedDurationSum > 0 ? b.speedOutputSum / b.speedDurationSum : null
}

function bucketAvgTtft(b: UsageBucket): number | null {
  return b.ttftCount > 0 ? b.ttftSum / b.ttftCount : null
}

function formatCachePair(active: ActiveSessionSnapshot): string {
  const latestPct = active.ratios.latestCacheHitPct
  const sessPct = active.ratios.sessionCacheHitPct
  const latestStr = latestPct !== null ? `${Math.round(latestPct)}%` : '--'
  const sessStr = sessPct !== null ? `${Math.round(sessPct)}%` : '--'
  if (latestPct !== null && sessPct !== null) return `${latestStr}/${sessStr}`
  if (latestPct !== null || sessPct !== null) return `${Math.round((latestPct ?? sessPct)!)}%`
  return '--'
}

const CONTEXT_ELEMENT_DEFS: readonly StatusElementDef<ContextElementId>[] = [
  {
    id: 'latestCache',
    group: 'context',
    defaultOn: true,
    format: (rc) => {
      if (!rc.hasContext || !rc.active) return null
      const pct = rc.active.ratios.latestCacheHitPct
      return pct !== null ? `Cache ${Math.round(pct)}%` : 'Cache --'
    },
    placeholder: 'Cache --',
  },
  {
    id: 'sessionCache',
    group: 'context',
    defaultOn: true,
    format: (rc) => {
      if (!rc.hasContext || !rc.active) return null
      const pct = rc.active.ratios.sessionCacheHitPct
      return pct !== null ? `Sess ${Math.round(pct)}%` : 'Sess --'
    },
    placeholder: 'Sess --',
  },
  {
    id: 'cacheState',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.hasContext && rc.cacheStateShort ? rc.cacheStateShort : null),
  },
  {
    id: 'idleAge',
    group: 'context',
    defaultOn: false,
    // Strictly hidden once idle reaches >= 60m (or cacheColdMin + 30m).
    format: (rc) => (rc.hasContext && rc.hasStepTime && !rc.isStale ? fmtIdleAgeCompact(rc.ageSec) : null),
  },
  {
    id: 'cacheMiss',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.hasContext && rc.active ? `Miss ${rc.active.cacheMissCount}` : null),
  },
  {
    id: 'compaction',
    group: 'context',
    defaultOn: true,
    format: (rc) => (rc.hasContext && rc.active ? `C${rc.active.context.compactionCount}` : null),
    placeholder: 'C--',
  },
  {
    id: 'sessionTokens',
    group: 'context',
    defaultOn: true,
    format: (rc) => {
      if (!rc.hasContext || !rc.active) return null
      const total = rc.active.ratios.totalRead + rc.active.ratios.totalWrite
      return `Tok ${formatCompactTokens(total)}`
    },
    placeholder: 'Tok --',
  },
  {
    id: 'readTokens',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.hasContext && rc.active ? `In ${formatCompactTokens(rc.active.ratios.totalRead)}` : null),
  },
  {
    id: 'writeTokens',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.hasContext && rc.active ? `Out ${formatCompactTokens(rc.active.ratios.totalWrite)}` : null),
  },
  {
    id: 'thinkTokens',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.hasContext && rc.active ? `Thk ${formatCompactTokens(rc.active.ratios.thinkingTokens)}` : null),
  },
  {
    id: 'rwRatio',
    group: 'context',
    defaultOn: false,
    format: (rc) => {
      if (!rc.hasContext || !rc.active) return null
      const ratio = fmtRatioCompact(rc.active.ratios.readToWriteRatio)
      return ratio ? `R:W ${ratio}` : null
    },
  },
  {
    id: 'newRwRatio',
    group: 'context',
    defaultOn: false,
    format: (rc) => {
      if (!rc.hasContext || !rc.active) return null
      const ratio = fmtRatioCompact(rc.active.ratios.uncachedToWriteRatio)
      return ratio ? `New ${ratio}` : null
    },
  },
  {
    id: 'model',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.active ? fmtShortModel(rc.active.model) : null),
  },
  {
    id: 'branch',
    group: 'context',
    defaultOn: false,
    format: (rc) => (rc.active?.branch ? truncateLabel(rc.active.branch, 18) : null),
  },
]

const PERF_ELEMENT_DEFS: readonly StatusElementDef<PerfElementId>[] = [
  {
    id: 'alerts',
    group: 'perf',
    defaultOn: true,
    format: (rc) => (rc.alertLabel ? rc.alertLabel : null),
  },
  {
    id: 'tps',
    group: 'perf',
    defaultOn: true,
    format: (rc) => {
      if (!rc.active) return null
      const tps = rc.active.generation.tps
      if (tps !== null) return `${Math.round(tps)} tok/s`
      return rc.alertLabel ? null : '— tok/s'
    },
    placeholder: '-- tok/s',
  },
  {
    id: 'decodeTps',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active) return null
      const dec = rc.active.generation.decodeTps
      if (dec !== null) return `Dec ${Math.round(dec)}/s`
      return rc.alertLabel ? null : 'Dec —'
    },
    placeholder: 'Dec --',
  },
  {
    id: 'avgTps',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active) return null
      const avg = rc.active.avgTps
      if (avg !== null) return `Avg ${Math.round(avg)}/s`
      return rc.alertLabel ? null : 'Avg —'
    },
    placeholder: 'Avg --',
  },
  {
    id: 'ttft',
    group: 'perf',
    defaultOn: true,
    format: (rc) => {
      if (!rc.active) return null
      const s = fmtSecCompact(rc.active.generation.ttft)
      if (s !== null) return `TTFT ${s}`
      return rc.alertLabel ? null : 'TTFT —'
    },
    placeholder: 'TTFT --',
  },
  {
    id: 'avgTtft',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active) return null
      const s = fmtSecCompact(rc.active.avgTtft)
      if (s !== null) return `aTTFT ${s}`
      return rc.alertLabel ? null : 'aTTFT —'
    },
    placeholder: 'aTTFT --',
  },
  {
    id: 'stream',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active) return null
      const s = fmtSecCompact(rc.active.generation.streaming)
      return s !== null ? `Str ${s}` : null
    },
    placeholder: 'Str --',
  },
  {
    id: 'duration',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active) return null
      const s = fmtSecCompact(rc.active.generation.duration)
      return s !== null ? `Dur ${s}` : null
    },
    placeholder: 'Dur --',
  },
  {
    id: 'latestOut',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active || rc.active.generation.output === null) return null
      return `Out ${formatCompactTokens(rc.active.generation.output)}`
    },
  },
  {
    id: 'latestReply',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active || rc.active.generation.reply === null) return null
      return `Rep ${formatCompactTokens(rc.active.generation.reply)}`
    },
  },
  {
    id: 'latestThink',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      if (!rc.active || rc.active.generation.thinking === null) return null
      return `Thk ${formatCompactTokens(rc.active.generation.thinking)}`
    },
  },
  {
    id: 'turnDuration',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      const s = fmtSecCompact(rc.active?.turnMetrics?.duration)
      return s !== null ? `Turn ${s}` : null
    },
  },
  {
    id: 'turnReqs',
    group: 'perf',
    defaultOn: false,
    format: (rc) => {
      const n = rc.active?.turnMetrics?.requestCount
      return n !== null && n !== undefined ? `${n} req` : null
    },
  },
]

const DAILY_ELEMENT_DEFS: readonly StatusElementDef<DailyElementId>[] = [
  {
    id: 'todayTotal',
    group: 'daily',
    defaultOn: true,
    format: (rc) => `Today ${formatCompactTokens(bucketTotalTokens(rc.periods.today))}`,
  },
  {
    id: 'todayCachePct',
    group: 'daily',
    defaultOn: true,
    format: (rc, opts) => {
      const pct = bucketCacheHitPct(rc.periods.today)
      if (pct !== null) return `C:${pct}%`
      return opts?.solo ? 'C:—' : null
    },
  },
  {
    id: 'todayRequests',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `${rc.periods.today.requests.toLocaleString('en-US')}r`,
  },
  {
    id: 'todayUncached',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `New ${formatCompactTokens(rc.periods.today.uncached)}`,
  },
  {
    id: 'todayCacheRead',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `CR ${formatCompactTokens(rc.periods.today.cacheRead)}`,
  },
  {
    id: 'todayCacheWrite',
    group: 'daily',
    defaultOn: false,
    format: (rc, opts) => {
      const cw = rc.periods.today.cacheWrite
      if (cw > 0 || opts?.solo) return `CW ${formatCompactTokens(cw)}`
      return null
    },
  },
  {
    id: 'todayOutput',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `Out ${formatCompactTokens(rc.periods.today.output)}`,
  },
  {
    id: 'todayRwRatio',
    group: 'daily',
    defaultOn: false,
    format: (rc, opts) => {
      const ratio = fmtRatioCompact(bucketRwRatio(rc.periods.today))
      if (ratio) return `R:W ${ratio}`
      return opts?.solo ? 'R:W —' : null
    },
  },
  {
    id: 'todayAvgTps',
    group: 'daily',
    defaultOn: false,
    format: (rc, opts) => {
      const tps = bucketAvgTps(rc.periods.today)
      if (tps !== null) return `Avg ${Math.round(tps)}/s`
      return opts?.solo ? 'Avg —' : null
    },
  },
  {
    id: 'todayAvgTtft',
    group: 'daily',
    defaultOn: false,
    format: (rc, opts) => {
      const ttft = fmtSecCompact(bucketAvgTtft(rc.periods.today))
      if (ttft !== null) return `TTFT ${ttft}`
      return opts?.solo ? 'TTFT —' : null
    },
  },
  {
    id: 'weekTotal',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `Wk ${formatCompactTokens(bucketTotalTokens(rc.periods.week))}`,
  },
  {
    id: 'monthTotal',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `Mo ${formatCompactTokens(bucketTotalTokens(rc.periods.month))}`,
  },
  {
    id: 'allTotal',
    group: 'daily',
    defaultOn: false,
    format: (rc) => `All ${formatCompactTokens(bucketTotalTokens(rc.periods.all))}`,
  },
]

const DEF_BY_GROUP_AND_ID: Record<StatusGroupId, Map<string, StatusElementDef>> = {
  context: new Map(CONTEXT_ELEMENT_DEFS.map((d) => [d.id, d])),
  perf: new Map(PERF_ELEMENT_DEFS.map((d) => [d.id, d])),
  daily: new Map(DAILY_ELEMENT_DEFS.map((d) => [d.id, d])),
}

export const DEFAULT_STATUS_ELEMENTS: Record<StatusGroupId, StatusElementId[]> = {
  context: ['latestCache', 'sessionCache', 'compaction', 'sessionTokens'],
  perf: ['alerts', 'tps', 'ttft'],
  daily: ['todayTotal', 'todayCachePct'],
}

export const STATUS_ELEMENT_CATALOG: Record<StatusGroupId, StatusElementMeta[]> = {
  context: CONTEXT_ELEMENT_DEFS.map(({ id, group, defaultOn }) => ({ id, group, defaultOn })),
  perf: PERF_ELEMENT_DEFS.map(({ id, group, defaultOn }) => ({ id, group, defaultOn })),
  daily: DAILY_ELEMENT_DEFS.map(({ id, group, defaultOn }) => ({ id, group, defaultOn })),
}

export const STATUS_ELEMENT_PRESETS: Record<StatusGroupId, StatusPresetMeta[]> = {
  context: [
    { id: 'minimal', elements: ['latestCache', 'sessionTokens'] },
    { id: 'default', elements: ['latestCache', 'sessionCache', 'compaction', 'sessionTokens'] },
    { id: 'detailed', elements: ['model', 'latestCache', 'sessionCache', 'cacheState', 'compaction', 'sessionTokens', 'rwRatio'] },
  ],
  perf: [
    { id: 'minimal', elements: ['alerts', 'tps'] },
    { id: 'default', elements: ['alerts', 'tps', 'ttft'] },
    { id: 'speedLatency', elements: ['alerts', 'tps', 'decodeTps', 'avgTps', 'ttft', 'avgTtft'] },
    { id: 'detailed', elements: ['alerts', 'tps', 'decodeTps', 'avgTps', 'ttft', 'stream', 'duration', 'latestOut', 'turnDuration'] },
  ],
  daily: [
    { id: 'minimal', elements: ['todayTotal'] },
    { id: 'default', elements: ['todayTotal', 'todayCachePct'] },
    { id: 'breakdown', elements: ['todayTotal', 'todayCachePct', 'todayRequests', 'todayUncached', 'todayOutput'] },
    { id: 'multiPeriod', elements: ['todayTotal', 'todayCachePct', 'weekTotal', 'monthTotal', 'allTotal'] },
  ],
}

export function parseElementList<Id extends StatusElementId>(raw: unknown, group: StatusGroupId): Id[] {
  const defaults = DEFAULT_STATUS_ELEMENTS[group] as Id[]
  if (typeof raw !== 'string') return [...defaults]
  const trimmed = raw.trim()
  if (!trimmed) return []
  const valid = DEF_BY_GROUP_AND_ID[group]
  const seen = new Set<string>()
  const out: Id[] = []
  for (const part of trimmed.split(',')) {
    const id = part.trim()
    if (!id || seen.has(id) || !valid.has(id)) continue
    seen.add(id)
    out.push(id as Id)
  }
  return out.length > 0 ? out : [...defaults]
}

export function serializeElementList(ids: readonly string[]): string {
  return ids.join(',')
}

const TONE_RANK: Record<StatusTone, number> = {
  neutral: 0,
  success: 1,
  accent: 1,
  warning: 2,
  danger: 3,
}

function worstTone(a: StatusTone, b: StatusTone): StatusTone {
  return TONE_RANK[b] > TONE_RANK[a] ? b : a
}

export function buildStatusRenderContext(
  state: Pick<PulseDashboardState, 'activeSession' | 'usage' | 'settings'>,
  nowMs = Date.now(),
): StatusRenderContext {
  const active = state.activeSession
  const settings = state.settings
  const hasContext = Boolean(active && active.context.contextTokens > 0)
  const hasStepTime = Boolean(active && active.lastStepEpochMs > 0)
  const ageSec = hasStepTime ? Math.max(0, Math.floor((nowMs - active!.lastStepEpochMs) / 1000)) : 0
  const ageMin = Math.floor(ageSec / 60)
  const isStale = hasStepTime && ageMin >= Math.max(60, settings.cacheColdMin + 30)
  const isCold = hasStepTime && !isStale && ageSec >= settings.cacheColdMin * 60
  const isWarn = hasStepTime && !isStale && ageSec >= settings.cacheWarnMin * 60

  const cacheState: StatusRenderContext['cacheState'] =
    !hasStepTime || isStale ? '' : isCold ? 'Cold' : isWarn ? 'Expiring' : 'Fresh'
  const cacheStateShort: StatusRenderContext['cacheStateShort'] =
    !hasStepTime || isStale ? '' : isCold ? 'Cold' : isWarn ? 'Exp' : 'Fresh'

  const err = active?.requestError
  const errKind = err?.kind || 'none'
  const isErrAlert = Boolean(
    err &&
      [
        'network_error',
        'request_timeout',
        'rate_limited',
        'quota_exhausted',
        'service_unavailable',
        'auth_error',
        'unknown',
      ].includes(errKind),
  )
  const isMultiRetry = Boolean(err && !isErrAlert && err.retryCount >= 2)
  const waitSec =
    active?.turnMetrics?.state === 'running' && active.turnMetrics.waitingSinceMs
      ? Math.max(0, Math.floor((nowMs - active.turnMetrics.waitingSinceMs) / 1000))
      : 0
  const isSlowWait = !isErrAlert && !isMultiRetry && waitSec >= 25

  let alertLabel = ''
  let alertTooltip = ''
  if (isErrAlert && err) {
    const shortLabel: Record<string, string> = {
      network_error: 'Disconnected',
      request_timeout: 'Timeout',
      rate_limited: err.retryAfter ? `429 Retry ${err.retryAfter}` : 'Rate limited',
      quota_exhausted: 'Quota full',
      service_unavailable: 'Unavailable',
      auth_error: 'Auth error',
      unknown: 'Req failed',
    }
    const label = shortLabel[err.kind] || 'Req failed'
    const retryTag = err.retryCount > 0 ? ` ×${err.retryCount}` : ''
    alertLabel = `${label}${retryTag}`
    const avgTpsStr = active?.avgTps !== null && active?.avgTps !== undefined ? `${Math.round(active.avgTps)}/s` : '—'
    const ttftStr = active?.generation.ttft !== null && active?.generation.ttft !== undefined ? `${active.generation.ttft.toFixed(1)}s` : '—'
    const diag = err.raw ? err.raw.slice(0, 72) : `Avg ${avgTpsStr} · TTFT ${ttftStr}`
    alertTooltip = `${label}${err.retryCount > 0 ? ` (Retry ×${err.retryCount})` : ''} | ${diag}`
  } else if (isMultiRetry && err) {
    alertLabel = `Retry ×${err.retryCount}`
    const avgTpsStr = active?.avgTps !== null && active?.avgTps !== undefined ? `${Math.round(active.avgTps)}/s` : '—'
    const ttftStr = active?.generation.ttft !== null && active?.generation.ttft !== undefined ? `${active.generation.ttft.toFixed(1)}s` : '—'
    const durStr = active?.generation.duration !== null && active?.generation.duration !== undefined ? `${active.generation.duration.toFixed(1)}s` : '—'
    alertTooltip = `Retrying ×${err.retryCount} | Avg ${avgTpsStr} · TTFT ${ttftStr} · Total ${durStr}`
  } else if (isSlowWait) {
    alertLabel = `Wait ${waitSec}s`
    const avgTpsStr = active?.avgTps !== null && active?.avgTps !== undefined ? `${Math.round(active.avgTps)}/s` : '—'
    const decTpsStr = active?.generation.decodeTps !== null && active?.generation.decodeTps !== undefined ? `${Math.round(active.generation.decodeTps)}/s` : '—'
    const ttftStr = active?.generation.ttft !== null && active?.generation.ttft !== undefined ? `${active.generation.ttft.toFixed(1)}s` : '—'
    alertTooltip = `Waiting ${waitSec}s | Avg ${avgTpsStr} · Decode ${decTpsStr} | TTFT ${ttftStr}`
  }

  return {
    nowMs,
    settings,
    active,
    hasContext,
    hasStepTime,
    ageSec,
    ageMin,
    isStale,
    isCold,
    isWarn,
    cacheState,
    cacheStateShort,
    isErrAlert,
    isMultiRetry,
    waitSec,
    isSlowWait,
    alertLabel,
    alertTooltip,
    periods: computePeriodTotals(state.usage, localDay(nowMs)),
    separator: resolveSeparator(settings.statusSeparator),
  }
}

function resolveContextTone(rc: StatusRenderContext): StatusTone {
  const mode = rc.settings.contextToneMode
  const alertTone: StatusTone = rc.isErrAlert ? 'danger' : rc.isMultiRetry ? 'warning' : 'neutral'
  if (mode === 'none') return alertTone
  if (!rc.hasContext || !rc.active) return alertTone

  let cacheTone: StatusTone = rc.hasStepTime && !rc.isStale ? 'success' : 'neutral'
  if (rc.isCold) cacheTone = 'danger'
  else if (rc.isWarn) cacheTone = 'warning'

  return worstTone(cacheTone, alertTone)
}

function renderContextItem(rc: StatusRenderContext): StatusBarItemPatch {
  const ids = parseElementList<ContextElementId>(rc.settings.statusContextElements, 'context')
  if (!rc.settings.showStatusContext || ids.length === 0) {
    return { id: 'pulse-context', group: 'context', visible: false }
  }
  const tone = resolveContextTone(rc)
  if (!rc.hasContext || !rc.active) {
    const placeholders: string[] = []
    const wantsCachePair = ids.includes('latestCache') || ids.includes('sessionCache')
    if (wantsCachePair) {
      placeholders.push('Cache --')
    } else {
      for (const id of ids) {
        const ph = DEF_BY_GROUP_AND_ID.context.get(id)?.placeholder
        if (ph && !placeholders.includes(ph)) {
          placeholders.push(ph)
          if (placeholders.length >= 2) break
        }
      }
      if (placeholders.length === 0) placeholders.push('Cache --')
    }
    return {
      id: 'pulse-context',
      group: 'context',
      visible: true,
      icon: 'gauge',
      text: placeholders.join(rc.separator),
      tone,
      tooltip: 'No active Cache telemetry',
    }
  }

  const active = rc.active
  const parts: string[] = []
  const solo = ids.length === 1
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    // Keep the compact "<latest%>/<sess%>" notation when both appear side by side.
    if (id === 'latestCache' && ids[i + 1] === 'sessionCache') {
      parts.push(formatCachePair(active))
      i++
      continue
    }
    const def = DEF_BY_GROUP_AND_ID.context.get(id)
    const token = def?.format(rc, { solo })
    if (token) parts.push(token)
  }

  const ctx = active.context
  const latestPct = active.ratios.latestCacheHitPct
  const sessPct = active.ratios.sessionCacheHitPct
  const latestStr = latestPct !== null ? `${Math.round(latestPct)}%` : '--'
  const sessStr = sessPct !== null ? `${Math.round(sessPct)}%` : '--'
  const tokStr = formatCompactTokens(active.ratios.totalRead + active.ratios.totalWrite)

  const tipParts = [
    `Cache ${latestStr} / Sess ${sessStr}${rc.cacheState ? ` (${rc.cacheState})` : ''}`,
    `Compact ${ctx.compactionCount}`,
    `Tok ${tokStr}`,
  ]
  if (ids.includes('cacheMiss')) tipParts.push(`Miss ${active.cacheMissCount}`)
  if (ids.includes('rwRatio') || ids.includes('newRwRatio')) {
    const rw = fmtRatioCompact(active.ratios.readToWriteRatio)
    const nrw = fmtRatioCompact(active.ratios.uncachedToWriteRatio)
    if (rw) tipParts.push(`R:W ${rw}${nrw ? ` (New ${nrw})` : ''}`)
  }
  if (ids.includes('model') && active.model) tipParts.push(active.model)
  if (ids.includes('branch') && active.branch) tipParts.push(`Branch ${active.branch}`)
  if (ids.includes('idleAge') && rc.hasStepTime && !rc.isStale) tipParts.push(`Idle ${fmtIdleAgeCompact(rc.ageSec)}`)

  return {
    id: 'pulse-context',
    group: 'context',
    visible: true,
    icon: 'gauge',
    text: parts.length > 0 ? parts.join(rc.separator) : 'Cache --',
    tone,
    tooltip: tipParts.join(' | '),
  }
}

function renderPerfItem(rc: StatusRenderContext): StatusBarItemPatch {
  const ids = parseElementList<PerfElementId>(rc.settings.statusPerfElements, 'perf')
  if (!rc.settings.showStatusPerf || ids.length === 0) {
    return { id: 'pulse-perf', group: 'perf', visible: false }
  }
  const alertsEnabled = ids.includes('alerts')
  const showAlert = alertsEnabled && Boolean(rc.alertLabel)

  if (!rc.active) {
    const placeholders: string[] = []
    for (const id of ids) {
      if (id === 'alerts') continue
      const ph = DEF_BY_GROUP_AND_ID.perf.get(id)?.placeholder
      if (ph && !placeholders.includes(ph)) {
        placeholders.push(ph)
        if (placeholders.length >= 2) break
      }
    }
    return {
      id: 'pulse-perf',
      group: 'perf',
      visible: true,
      icon: 'zap',
      text: placeholders.length > 0 ? placeholders.join(rc.separator) : '-- tok/s',
      tone: 'neutral',
      tooltip: 'No Speed / TTFT telemetry',
    }
  }

  const active = rc.active
  const gen = active.generation
  const parts: string[] = []
  const solo = ids.length === 1
  for (const id of ids) {
    if (id === 'alerts' && !showAlert) continue
    const token = DEF_BY_GROUP_AND_ID.perf.get(id)?.format(rc, { solo })
    if (token) parts.push(token)
  }

  const ttftStr = gen.ttft !== null ? `${gen.ttft.toFixed(1)}s` : '—'
  const avgTpsStr = active.avgTps !== null ? `${Math.round(active.avgTps)}/s` : '—'
  const decTpsStr = gen.decodeTps !== null ? `${Math.round(gen.decodeTps)}/s` : '—'
  const streamStr = gen.streaming !== null ? `${gen.streaming.toFixed(1)}s` : '—'
  const durStr = gen.duration !== null ? `${gen.duration.toFixed(1)}s` : '—'

  let tooltip: string
  if (showAlert && rc.alertTooltip) {
    tooltip = rc.alertTooltip
  } else {
    const tipParts = [
      `Avg ${avgTpsStr} · Decode ${decTpsStr}`,
      `TTFT ${ttftStr} · Stream ${streamStr} · Total ${durStr}`,
    ]
    if (ids.includes('avgTtft') && active.avgTtft !== null) {
      tipParts.push(`Avg TTFT ${fmtSecCompact(active.avgTtft)}`)
    }
    if ((ids.includes('latestOut') || ids.includes('latestReply') || ids.includes('latestThink')) && gen.output !== null) {
      tipParts.push(`Out ${formatCompactTokens(gen.output)}`)
    }
    if ((ids.includes('turnDuration') || ids.includes('turnReqs')) && active.turnMetrics) {
      const td = fmtSecCompact(active.turnMetrics.duration)
      const tr = active.turnMetrics.requestCount
      const turnBits = [td ? `Turn ${td}` : '', tr !== null ? `${tr} req` : ''].filter(Boolean)
      if (turnBits.length) tipParts.push(turnBits.join(' · '))
    }
    tooltip = tipParts.join(' | ')
  }

  const tone: StatusTone = showAlert
    ? rc.isErrAlert
      ? 'danger'
      : 'warning'
    : 'neutral'
  const icon: StatusIcon = showAlert && rc.active.requestError.kind === 'network_error' && rc.isErrAlert
    ? 'warning'
    : 'zap'

  return {
    id: 'pulse-perf',
    group: 'perf',
    visible: true,
    icon,
    text: parts.length > 0 ? parts.join(rc.separator) : '— tok/s',
    tone,
    tooltip,
  }
}

function renderDailyItem(rc: StatusRenderContext): StatusBarItemPatch {
  const ids = parseElementList<DailyElementId>(rc.settings.statusDailyElements, 'daily')
  if (!rc.settings.showStatusDaily || ids.length === 0) {
    return { id: 'pulse-daily', group: 'daily', visible: false }
  }
  const parts: string[] = []
  const solo = ids.length === 1
  for (const id of ids) {
    const token = DEF_BY_GROUP_AND_ID.daily.get(id)?.format(rc, { solo })
    if (token) parts.push(token)
  }

  const today = rc.periods.today
  let tooltip: string
  if (today.requests <= 0) {
    tooltip = '0 req(s) today'
  } else {
    const bits = [
      `Uncached ${formatCompactTokens(today.uncached)}`,
      `Cache ${formatCompactTokens(today.cacheRead)}`,
      ...(today.cacheWrite > 0 ? [`CW ${formatCompactTokens(today.cacheWrite)}`] : []),
      `Output ${formatCompactTokens(today.output)}`,
    ]
    tooltip = `${today.requests.toLocaleString('en-US')} req(s) | ${bits.join(' · ')}`
  }
  const extraPeriods: string[] = []
  if (ids.includes('weekTotal')) extraPeriods.push(`Wk ${formatCompactTokens(bucketTotalTokens(rc.periods.week))}`)
  if (ids.includes('monthTotal')) extraPeriods.push(`Mo ${formatCompactTokens(bucketTotalTokens(rc.periods.month))}`)
  if (ids.includes('allTotal')) extraPeriods.push(`All ${formatCompactTokens(bucketTotalTokens(rc.periods.all))}`)
  if (extraPeriods.length) tooltip += ` | ${extraPeriods.join(' · ')}`

  return {
    id: 'pulse-daily',
    group: 'daily',
    visible: true,
    icon: 'bar-chart-3',
    text: parts.length > 0 ? parts.join(rc.separator) : `Today ${formatCompactTokens(bucketTotalTokens(today))}`,
    tone: 'neutral',
    tooltip,
  }
}

export function buildStatusBarItems(
  state: Pick<PulseDashboardState, 'activeSession' | 'usage' | 'settings'>,
  nowMs = Date.now(),
): StatusBarItemPatch[] {
  const rc = buildStatusRenderContext(state, nowMs)
  return [renderContextItem(rc), renderPerfItem(rc), renderDailyItem(rc)]
}

export function buildStatusBarPreviews(
  state: Pick<PulseDashboardState, 'activeSession' | 'usage' | 'settings'>,
  nowMs = Date.now(),
): StatusBarItemPatch[] {
  // Always preview the rendered text for each group even when the master toggle is off,
  // so users can compose elements before turning the item on.
  const previewState = {
    ...state,
    settings: {
      ...state.settings,
      showStatusContext: true,
      showStatusPerf: true,
      showStatusDaily: true,
    },
  }
  const rc = buildStatusRenderContext(previewState, nowMs)
  return [
    { ...renderContextItem(rc), visible: state.settings.showStatusContext && parseElementList(state.settings.statusContextElements, 'context').length > 0 },
    { ...renderPerfItem(rc), visible: state.settings.showStatusPerf && parseElementList(state.settings.statusPerfElements, 'perf').length > 0 },
    { ...renderDailyItem(rc), visible: state.settings.showStatusDaily && parseElementList(state.settings.statusDailyElements, 'daily').length > 0 },
  ]
}
