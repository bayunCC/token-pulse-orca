import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { buildContextBreakdown, buildReadWriteRatios } from './metrics_helpers.ts'
import { classifyRequestError, openSqliteReadOnly, readAgyConversationSnapshot, readAgyConversationUsage, type UsageRequestRecord } from './pb.ts'
import type { ActiveSessionSnapshot, ProviderKind, RecentRequestPoint, RequestErrorSummary } from './protocol.ts'

export type SourceRoots = {
  orcaDataDir: string
  agyOrcaDir: string
  agyIdeDirs: string[]
  codexDirs: string[]
  claudeDirs: string[]
}

export function resolveOrcaDataDir(): string {
  if (process.env.ORCA_DATA_DIR) return process.env.ORCA_DATA_DIR
  const home = homedir()
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  }
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca')
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')
}

export function resolveSourceRoots(overrides: Partial<SourceRoots> = {}): SourceRoots {
  const home = homedir()
  const orcaDataDir = overrides.orcaDataDir ?? resolveOrcaDataDir()
  return {
    orcaDataDir,
    agyOrcaDir: overrides.agyOrcaDir ?? join(orcaDataDir, 'agy-sessions'),
    agyIdeDirs: overrides.agyIdeDirs ?? [
      join(home, '.gemini', 'antigravity', 'conversations'),
      join(home, '.gemini', 'antigravity-cli', 'conversations'),
    ],
    codexDirs: overrides.codexDirs ?? [
      join(home, '.codex', 'sessions'),
      join(orcaDataDir, 'codex-runtime-home', 'home', 'sessions'),
    ],
    claudeDirs: overrides.claudeDirs ?? [
      join(home, '.claude', 'projects'),
      join(home, '.config', 'claude', 'projects'),
    ],
  }
}

export type FileStamp = {
  key: string
  mtimeMs: number
  hasWal: boolean
}

export function getFileStamp(filePath: string, checkWal = false): FileStamp | null {
  try {
    const main = statSync(filePath)
    if (!main || !main.isFile()) return null
    let key = `${main.size}:${Math.trunc(main.mtimeMs)}`
    let mtimeMs = main.mtimeMs
    let hasWal = false
    if (checkWal) {
      const wal = statSync(filePath + '-wal', { throwIfNoEntry: false })
      if (wal && wal.size > 0) {
        hasWal = true
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs)
        key += `|${wal.size}:${Math.trunc(wal.mtimeMs)}`
      }
    }
    return { key, mtimeMs, hasWal }
  } catch {
    return null
  }
}

export type ActiveTabInfo = {
  worktreeId: string
  worktreePathKey: string
  tabId: string
  entityId: string
  contentType: string
  lastFocusedAt: number
}

export type OrcaProfileTabState = {
  activeWorktreeId: string | null
  activeWorktreePathKey: string
  tabsByWorktreeId: Map<string, ActiveTabInfo>
  tabsByPathKey: Map<string, ActiveTabInfo>
}

export function normalizeWorkspacePathKey(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function extractWorkspacePathKey(wsId: string | null | undefined): string {
  if (!wsId) return ''
  const sep = wsId.indexOf('::')
  if (sep >= 0) return normalizeWorkspacePathKey(wsId.slice(sep + 2))
  return ''
}

export function resolveActiveProfileStateDbPath(orcaDataDir: string): string | null {
  let profileId = 'local-default'
  const indexPath = join(orcaDataDir, 'orca-profile-index.json')
  if (existsSync(indexPath)) {
    try {
      const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as { activeProfileId?: unknown }
      if (typeof idx.activeProfileId === 'string' && idx.activeProfileId) {
        profileId = idx.activeProfileId
      }
    } catch {
      // Fallback to local-default.
    }
  }
  const dbPath = join(orcaDataDir, 'profiles', profileId, 'profile-state.db')
  return existsSync(dbPath) ? dbPath : null
}

export function readOrcaProfileTabState(orcaDataDir: string): OrcaProfileTabState {
  const empty: OrcaProfileTabState = {
    activeWorktreeId: null,
    activeWorktreePathKey: '',
    tabsByWorktreeId: new Map(),
    tabsByPathKey: new Map(),
  }
  const dbPath = resolveActiveProfileStateDbPath(orcaDataDir)
  if (!dbPath) return empty

  try {
    const db = openSqliteReadOnly(dbPath, false)
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_state_document_parts'").get()) {
        return empty
      }
      const rows = db.prepare(
        "SELECT part_key, payload FROM profile_state_document_parts WHERE domain = 'workspaceSession'",
      ).all() as { part_key: string; payload: string }[]

      let activeWorktreeId: string | null = null
      const activeGroupByWt = new Map<string, string>()
      const groupsByWt = new Map<string, { id?: string; activeTabId?: string }[]>()
      const tabsByWt = new Map<string, { id?: string; entityId?: string; contentType?: string; lastFocusedAt?: number }[]>()

      for (const row of rows) {
        let keyArr: unknown
        try {
          keyArr = JSON.parse(row.part_key)
        } catch {
          continue
        }
        if (!Array.isArray(keyArr) || !keyArr.length) continue
        const kind = keyArr[0]
        const wtId = typeof keyArr[1] === 'string' ? keyArr[1] : ''
        let payload: unknown
        try {
          payload = JSON.parse(row.payload)
        } catch {
          continue
        }

        if (kind === 'activeWorktreeId' && typeof payload === 'string') {
          activeWorktreeId = payload
        } else if (kind === 'activeGroupIdByWorktree' && wtId && typeof payload === 'string') {
          activeGroupByWt.set(wtId, payload)
        } else if (kind === 'tabGroups' && wtId && Array.isArray(payload)) {
          groupsByWt.set(wtId, payload as { id?: string; activeTabId?: string }[])
        } else if (kind === 'unifiedTabs' && wtId && Array.isArray(payload)) {
          tabsByWt.set(wtId, payload as { id?: string; entityId?: string; contentType?: string; lastFocusedAt?: number }[])
        }
      }

      const tabsByWorktreeId = new Map<string, ActiveTabInfo>()
      const tabsByPathKey = new Map<string, ActiveTabInfo>()

      for (const [wtId, groups] of groupsByWt.entries()) {
        const activeGroupId = activeGroupByWt.get(wtId)
        const group = (activeGroupId ? groups.find((g) => g.id === activeGroupId) : undefined) || groups[0]
        const activeTabId = typeof group?.activeTabId === 'string' ? group.activeTabId : ''
        if (!activeTabId) continue

        const tabs = tabsByWt.get(wtId) || []
        const tab = tabs.find((t) => t.id === activeTabId)
        const entityId =
          typeof tab?.entityId === 'string' && tab.entityId
            ? tab.entityId
            : activeTabId.startsWith('structured-agent-session-')
              ? activeTabId.slice('structured-agent-session-'.length)
              : activeTabId
        const pathKey = extractWorkspacePathKey(wtId)
        const info: ActiveTabInfo = {
          worktreeId: wtId,
          worktreePathKey: pathKey,
          tabId: activeTabId,
          entityId,
          contentType: typeof tab?.contentType === 'string' ? tab.contentType : 'agent-session',
          lastFocusedAt: Number(tab?.lastFocusedAt) || 0,
        }
        tabsByWorktreeId.set(wtId, info)
        if (pathKey) tabsByPathKey.set(pathKey, info)
      }

      return {
        activeWorktreeId,
        activeWorktreePathKey: extractWorkspacePathKey(activeWorktreeId),
        tabsByWorktreeId,
        tabsByPathKey,
      }
    } finally {
      db.close()
    }
  } catch {
    return empty
  }
}

export type OrcaDomainSession = {
  sessionId: string
  nativeId: string | null
  provider: string
  workspaceId: string | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  isOpenTab: boolean
}

export function readOrcaDomainSessions(orcaDataDir: string): OrcaDomainSession[] {
  const dbPath = join(orcaDataDir, 'agent-session-domain.db')
  if (!existsSync(dbPath)) return []
  try {
    const db = openSqliteReadOnly(dbPath, false)
    try {
      const hasRecords = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_session_records'").get())
      if (!hasRecords) return []
      const hasTabs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_session_tabs'").get())
      const hasState = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='journal_chat_state'").get())
      const sql = `
        SELECT
          r.session_id AS session_id,
          r.adopted_native_id AS adopted_native_id,
          json_extract(r.record_json, '$.provider') AS provider,
          json_extract(r.record_json, '$.location.workspaceId') AS workspace_id,
          json_extract(r.record_json, '$.createdAt') AS created_at,
          json_extract(r.record_json, '$.updatedAt') AS updated_at,
          ${hasState ? 's.last_activity_at' : '0'} AS last_activity_at,
          ${hasTabs ? 'CASE WHEN t.tab_id IS NOT NULL THEN 1 ELSE 0 END' : '0'} AS is_open_tab
        FROM agent_session_records r
        ${hasState ? 'LEFT JOIN journal_chat_state s ON s.session_id = r.session_id' : ''}
        ${hasTabs ? 'LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id' : ''}
      `
      const rows = db.prepare(sql).all()
      return rows.map((row) => ({
        sessionId: String(row.session_id || ''),
        nativeId: row.adopted_native_id ? String(row.adopted_native_id) : null,
        provider: String(row.provider || ''),
        workspaceId: row.workspace_id ? String(row.workspace_id) : null,
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
        lastActivityAt: Number(row.last_activity_at) || 0,
        isOpenTab: Number(row.is_open_tab) === 1,
      }))
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

export type ConversationTitleInfo = {
  title: string
  preview: string
  updatedAt: number
}

export function readAgySummaryMap(summaryDbPaths: string[]): Map<string, ConversationTitleInfo> {
  const result = new Map<string, ConversationTitleInfo>()
  for (const dbPath of summaryDbPaths) {
    if (!existsSync(dbPath)) continue
    try {
      const db = openSqliteReadOnly(dbPath, false)
      try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get()) {
          continue
        }
        const rows = db.prepare('SELECT conversation_id, title, preview, last_modified_time FROM conversation_summaries').all()
        for (const row of rows) {
          const id = String(row.conversation_id || '')
          if (!id) continue
          const title = String(row.title || '').trim()
          const preview = String(row.preview || '').trim()
          const updatedAt = Date.parse(String(row.last_modified_time || '')) || 0
          const existing = result.get(id)
          if (!existing || (!existing.title && title) || updatedAt > existing.updatedAt) {
            result.set(id, { title, preview, updatedAt })
          }
        }
      } finally {
        db.close()
      }
    } catch {
      // Ignore busy/unreadable summary db.
    }
  }
  return result
}

export type DiscoveredSourceFile = {
  sourceKey: string
  nativeId: string
  provider: ProviderKind
  path: string
  summaryDbPath?: string
  cwd?: string | null
  gitBranch?: string | null
}

type CodexSessionHeader = {
  sessionId: string | null
  originator: string
  cwd: string | null
  gitBranch: string | null
}

function isPathUnderRoot(filePath: string, rootDir: string): boolean {
  const normFile = normalizeWorkspacePathKey(filePath)
  const normRoot = normalizeWorkspacePathKey(rootDir)
  if (!normFile || !normRoot) return false
  return normFile === normRoot || normFile.startsWith(normRoot + '/')
}

// Reads only the first JSONL record (`session_meta`) using bounded chunk reads,
// avoiding auth/config/SQLite files and skipping oversized instruction payloads.
function readCodexSessionHeader(filePath: string): CodexSessionHeader {
  const empty: CodexSessionHeader = { sessionId: null, originator: '', cwd: null, gitBranch: null }
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const chunk = Buffer.alloc(8192)
    const parts: string[] = []
    const decoder = new TextDecoder()
    let totalBytes = 0
    while (totalBytes < 131_072) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n <= 0) break
      totalBytes += n
      const text = decoder.decode(chunk.subarray(0, n))
      const nl = text.indexOf('\n')
      if (nl >= 0) {
        parts.push(text.slice(0, nl))
        break
      }
      parts.push(text)
    }
    const firstLine = parts.join('').trim()
    if (!firstLine) return empty
    const obj = JSON.parse(firstLine) as Record<string, unknown>
    if (obj?.type !== 'session_meta' || !obj.payload || typeof obj.payload !== 'object') return empty
    const p = obj.payload as Record<string, unknown>
    const sessionId =
      typeof p.session_id === 'string' && p.session_id
        ? p.session_id
        : typeof p.id === 'string' && p.id
          ? p.id
          : null
    const originator = typeof p.originator === 'string' ? p.originator.trim() : ''
    const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : null
    const git = p.git && typeof p.git === 'object' ? (p.git as Record<string, unknown>) : null
    const gitBranch = git && typeof git.branch === 'string' && git.branch ? git.branch : null
    return { sessionId, originator, cwd, gitBranch }
  } catch {
    return empty
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function collectFilesByExt(dir: string, ext: string): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: { name: string; isFile(): boolean; isDirectory(): boolean }[] = []
    try {
      entries = readdirSync(current, { withFileTypes: true }) as { name: string; isFile(): boolean; isDirectory(): boolean }[]
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        found.push(full)
      }
    }
  }
  return found
}

function readClaudeSessionHeader(filePath: string): { cwd: string | null; gitBranch: string | null } {
  const result: { cwd: string | null; gitBranch: string | null } = { cwd: null, gitBranch: null }
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const chunk = Buffer.alloc(8192)
    const decoder = new TextDecoder()
    let raw = ''
    while (raw.length < 65_536) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n <= 0) break
      raw += decoder.decode(chunk.subarray(0, n))
      if (raw.split('\n').length >= 12) break
    }
    const lines = raw.split(/\r?\n/)
    const limit = lines.length - 1 > 0 ? lines.length - 1 : lines.length
    for (let i = 0; i < Math.min(limit, 12); i++) {
      const line = lines[i].trim()
      if (!line) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      if (!result.cwd && typeof obj.cwd === 'string' && obj.cwd) result.cwd = obj.cwd
      if (!result.gitBranch && typeof obj.gitBranch === 'string' && obj.gitBranch) result.gitBranch = obj.gitBranch
      if (result.cwd && result.gitBranch) break
    }
    return result
  } catch {
    return result
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function discoverSourceFiles(
  roots: SourceRoots,
  enabled: {
    includeAgyOrca: boolean
    includeAgyIde: boolean
    includeCodex: boolean
    includeClaude: boolean
    orcaOnly?: boolean
    orcaSessionIds?: Set<string>
  },
): { files: DiscoveredSourceFile[]; summaryDbPaths: string[] } {
  const files: DiscoveredSourceFile[] = []
  const summaryDbPaths: string[] = []
  const seenPaths = new Set<string>()

  if (enabled.includeAgyOrca && existsSync(roots.agyOrcaDir)) {
    let profiles: string[] = []
    try {
      profiles = readdirSync(roots.agyOrcaDir) as string[]
    } catch {
      profiles = []
    }
    for (const profile of profiles) {
      const profileDir = join(roots.agyOrcaDir, profile)
      const sumPath = join(profileDir, 'conversation_summaries.db')
      if (existsSync(sumPath)) summaryDbPaths.push(sumPath)
      const convDir = join(profileDir, 'conversations')
      if (!existsSync(convDir)) continue
      for (const dbPath of collectFilesByExt(convDir, '.db')) {
        if (seenPaths.has(dbPath)) continue
        seenPaths.add(dbPath)
        const nativeId = basename(dbPath, '.db')
        files.push({
          sourceKey: `agy-orca:${nativeId}:${profile}`,
          nativeId,
          provider: 'antigravity-orca',
          path: dbPath,
          summaryDbPath: sumPath,
        })
      }
    }
  }

  if (enabled.includeAgyIde) {
    for (const dir of roots.agyIdeDirs) {
      const sumPath = join(dir, '..', 'conversation_summaries.db')
      if (existsSync(sumPath)) summaryDbPaths.push(sumPath)
      for (const dbPath of collectFilesByExt(dir, '.db')) {
        if (seenPaths.has(dbPath)) continue
        seenPaths.add(dbPath)
        const nativeId = basename(dbPath, '.db')
        files.push({
          sourceKey: `agy-ide:${nativeId}`,
          nativeId,
          provider: 'antigravity-ide',
          path: dbPath,
        })
      }
    }
  }

  const orcaOnly = enabled.orcaOnly !== false
  const orcaSessionIds = enabled.orcaSessionIds

  if (enabled.includeCodex) {
    for (const dir of roots.codexDirs) {
      for (const jsonlPath of collectFilesByExt(dir, '.jsonl')) {
        if (seenPaths.has(jsonlPath)) continue
        seenPaths.add(jsonlPath)
        const hdr = readCodexSessionHeader(jsonlPath)
        const nativeId = hdr.sessionId || extractCodexUuidFromFilename(basename(jsonlPath, '.jsonl'))
        if (orcaOnly) {
          const isOrca =
            isPathUnderRoot(jsonlPath, roots.orcaDataDir) ||
            Boolean(orcaSessionIds?.has(nativeId)) ||
            hdr.originator.toLowerCase().startsWith('orca')
          if (!isOrca) continue
        }
        files.push({
          sourceKey: `codex:${nativeId}`,
          nativeId,
          provider: 'codex',
          path: jsonlPath,
          cwd: hdr.cwd,
          gitBranch: hdr.gitBranch,
        })
      }
    }
  }

  if (enabled.includeClaude) {
    for (const dir of roots.claudeDirs) {
      for (const jsonlPath of collectFilesByExt(dir, '.jsonl')) {
        if (seenPaths.has(jsonlPath)) continue
        seenPaths.add(jsonlPath)
        const nativeId = basename(jsonlPath, '.jsonl')
        if (orcaOnly && orcaSessionIds && !isPathUnderRoot(jsonlPath, roots.orcaDataDir) && !orcaSessionIds.has(nativeId)) {
          continue
        }
        const hdr = readClaudeSessionHeader(jsonlPath)
        files.push({
          sourceKey: `claude:${nativeId}`,
          nativeId,
          provider: 'claude',
          path: jsonlPath,
          cwd: hdr.cwd,
          gitBranch: hdr.gitBranch,
        })
      }
    }
  }

  return { files, summaryDbPaths }
}

function extractCodexUuidFromFilename(stem: string): string {
  const match = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
  return match ? match[1] : stem
}

function formatCodexModelLabel(model: string, effort: string): string {
  const cleanModel = (model || '').trim()
  if (!cleanModel) return 'Codex'
  const cleanEffort = (effort || '').trim()
  if (!cleanEffort) return cleanModel
  const label = cleanEffort.charAt(0).toUpperCase() + cleanEffort.slice(1).toLowerCase()
  return `${cleanModel} (${label})`
}

type CodexParsedTurn = {
  at: number | null
  id: string
  model: string
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
  reply: number
  contextTokens: number
  maxContextTokens: number
}

type CodexTimedItem = {
  tokens: number
  dtSec: number
  tps: number
}

type CodexTaskTiming = {
  ttftSec: number | null
  durationSec: number | null
}

function parseCodexFile(filePath: string): {
  sessionId: string
  title: string
  cwd: string | null
  gitBranch: string | null
  turns: CodexParsedTurn[]
  timedItems: CodexTimedItem[]
  taskTimings: CodexTaskTiming[]
  hasTurnEvents: boolean
  activeTurn: boolean
  turnStartedAtMs: number | null
  turnEndedAtMs: number | null
  currentTurnReqs: number
  lastTurnReqs: number
  lastStepEpochMs: number
} {
  const raw = readFileSync(filePath, 'utf8')
  const lines = raw.split(/\r?\n/)
  let sessionId = extractCodexUuidFromFilename(basename(filePath, '.jsonl'))
  let title = ''
  let cwd: string | null = null
  let gitBranch: string | null = null
  let currentModel = ''
  let currentEffort = ''
  let prevTotalTokens = -1
  let lastStepEpochMs = 0
  let hasTurnEvents = false
  let activeTurn = false
  let turnStartedAtMs: number | null = null
  let turnEndedAtMs: number | null = null
  let currentTurnReqs = 0
  let lastTurnReqs = 0
  const turns: CodexParsedTurn[] = []
  const timedItems: CodexTimedItem[] = []
  const taskTimings: CodexTaskTiming[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const tsMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
    if (Number.isFinite(tsMs) && tsMs > lastStepEpochMs) lastStepEpochMs = tsMs
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : null) as Record<string, unknown> | null
    if (!payload) continue

    if (obj.type === 'session_meta') {
      if (typeof payload.session_id === 'string' && payload.session_id) sessionId = payload.session_id
      else if (typeof payload.id === 'string' && payload.id) sessionId = payload.id
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
      const git = payload.git && typeof payload.git === 'object' ? (payload.git as Record<string, unknown>) : null
      if (git && typeof git.branch === 'string' && git.branch) gitBranch = git.branch
    } else if (obj.type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model) currentModel = payload.model
      if (typeof payload.effort === 'string') currentEffort = payload.effort
      if (!cwd && typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
    } else if (obj.type === 'event_msg' && payload.type === 'task_started') {
      hasTurnEvents = true
      activeTurn = true
      turnStartedAtMs =
        typeof payload.started_at === 'number' && Number.isFinite(payload.started_at) && payload.started_at > 0
          ? payload.started_at * 1000
          : Number.isFinite(tsMs)
            ? tsMs
            : null
      turnEndedAtMs = null
      currentTurnReqs = 0
    } else if (obj.type === 'event_msg' && payload.type === 'item_completed') {
      const tok = Number(payload.content_token_count)
      const sMs = Number(payload.started_at_ms)
      const eMs = Number(payload.completed_at_ms)
      if (Number.isFinite(tok) && tok > 0 && Number.isFinite(sMs) && Number.isFinite(eMs)) {
        const dtMs = eMs - sMs
        if (dtMs >= 50 && dtMs < 3_600_000) {
          const dtSec = dtMs / 1000
          timedItems.push({ tokens: tok, dtSec, tps: tok / dtSec })
        }
      }
    } else if (obj.type === 'event_msg' && payload.type === 'task_complete') {
      hasTurnEvents = true
      activeTurn = false
      const ttftMs = Number(payload.time_to_first_token_ms)
      const durMs = Number(payload.duration_ms)
      const ttftSec = Number.isFinite(ttftMs) && ttftMs >= 0 && ttftMs < 86_400_000 ? ttftMs / 1000 : null
      const durationSec = Number.isFinite(durMs) && durMs > 0 && durMs < 86_400_000 ? durMs / 1000 : null
      if (ttftSec !== null || durationSec !== null) {
        taskTimings.push({ ttftSec, durationSec })
      }
      turnEndedAtMs =
        typeof payload.completed_at === 'number' && Number.isFinite(payload.completed_at) && payload.completed_at > 0
          ? payload.completed_at * 1000
          : Number.isFinite(tsMs)
            ? tsMs
            : null
      lastTurnReqs = currentTurnReqs
    } else if (obj.type === 'event_msg' && payload.type === 'user_message' && !title) {
      if (typeof payload.message === 'string') {
        title = payload.message.replace(/\s+/g, ' ').trim().slice(0, 80)
      }
    } else if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && !title) {
      const content = Array.isArray(payload.content) ? payload.content : []
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          const text = String((part as Record<string, unknown>).text).replace(/\s+/g, ' ').trim()
          if (text && !text.startsWith('<')) {
            title = text.slice(0, 80)
            break
          }
        }
      }
    } else if (obj.type === 'event_msg' && payload.type === 'token_count') {
      const info = (payload.info && typeof payload.info === 'object' ? payload.info : null) as Record<string, unknown> | null
      if (!info) continue
      const totalUsage = (info.total_token_usage && typeof info.total_token_usage === 'object' ? info.total_token_usage : null) as Record<string, unknown> | null
      const lastUsage = (info.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null) as Record<string, unknown> | null
      if (!lastUsage) continue
      const totalTokens = Number(totalUsage?.total_tokens) || 0
      if (totalTokens > 0 && totalTokens === prevTotalTokens) continue
      if (totalTokens > 0) prevTotalTokens = totalTokens

      const inputTokens = Math.max(0, Number(lastUsage.input_tokens) || 0)
      const cacheRead = Math.max(0, Number(lastUsage.cached_input_tokens) || 0)
      const cacheWrite = Math.max(0, Number(lastUsage.cache_write_input_tokens) || 0)
      const uncached = Math.max(0, inputTokens - cacheRead)
      const output = Math.max(0, Number(lastUsage.output_tokens) || 0)
      const thinking = Math.min(output, Math.max(0, Number(lastUsage.reasoning_output_tokens) || 0))
      const reply = Math.max(0, output - thinking)
      const maxCtx = Math.max(0, Number(info.model_context_window) || 0)
      if (!uncached && !cacheRead && !cacheWrite && !output) continue

      if (activeTurn) currentTurnReqs++
      const ord = typeof obj.ordinal === 'number' ? obj.ordinal : i
      turns.push({
        at: Number.isFinite(tsMs) ? tsMs : null,
        id: `codex:${sessionId}:${ord}:${totalTokens}`,
        model: formatCodexModelLabel(currentModel, currentEffort),
        uncached,
        cacheRead,
        cacheWrite,
        output,
        thinking,
        reply,
        contextTokens: inputTokens,
        maxContextTokens: maxCtx,
      })
    }
  }

  if (!lastStepEpochMs) {
    lastStepEpochMs = statSync(filePath)?.mtimeMs || 0
  }

  return {
    sessionId,
    title: title || `Codex ${sessionId.slice(0, 8)}`,
    cwd,
    gitBranch,
    turns,
    timedItems,
    taskTimings,
    hasTurnEvents,
    activeTurn,
    turnStartedAtMs,
    turnEndedAtMs,
    currentTurnReqs,
    lastTurnReqs,
    lastStepEpochMs,
  }
}

export function readCodexUsage(filePath: string): UsageRequestRecord[] {
  const parsed = parseCodexFile(filePath)
  return parsed.turns.map((t) => ({
    id: t.id,
    at: t.at,
    model: t.model,
    provider: 'codex',
    uncached: t.uncached,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    output: t.output,
    thinking: t.thinking,
    reply: t.reply,
    ttft: null,
    duration: null,
    source: filePath,
  }))
}

export function readCodexSnapshot(
  filePath: string,
  meta: {
    id: string
    nativeId: string
    title?: string
    workspaceId: string | null
    workspaceName: string | null
    branch: string | null
    updatedAt?: number
  },
): ActiveSessionSnapshot {
  const parsed = parseCodexFile(filePath)
  const turns = parsed.turns
  const latest = turns.at(-1)
  const ctx = latest?.contextTokens || 0
  const maxCtx = latest?.maxContextTokens || 0
  const turn0 = turns.length > 0 ? Math.min(turns[0].contextTokens, ctx) : 0

  let rawOut = 0
  let rawThink = 0
  let epochStart = 0
  let compactions = 0
  for (let i = 1; i < turns.length; i++) {
    if (turns[i].contextTokens < turns[i - 1].contextTokens * 0.7) {
      compactions++
      epochStart = i
    }
  }
  const effectiveTurn0 = turns[epochStart] ? Math.min(turns[epochStart].contextTokens, ctx) : turn0
  for (let i = epochStart; i < turns.length - 1; i++) {
    rawOut += turns[i].reply
    rawThink += turns[i].thinking
  }
  const availGen = Math.max(0, ctx - effectiveTurn0)
  const genSum = rawOut + rawThink
  const scale = genSum > availGen && genSum > 0 ? availGen / genSum : 1

  let uncachedSum = 0
  let cacheReadSum = 0
  let cacheWriteSum = 0
  let outputSum = 0
  let replySum = 0
  let thinkSum = 0
  let cacheMissCount = 0
  const recent: RecentRequestPoint[] = []

  turns.forEach((t, idx) => {
    uncachedSum += t.uncached
    cacheReadSum += t.cacheRead
    cacheWriteSum += t.cacheWrite
    outputSum += t.output
    replySum += t.reply
    thinkSum += t.thinking
    if (t.contextTokens > 0 && t.cacheRead === 0) cacheMissCount++
    recent.push({
      index: idx,
      at: t.at,
      model: t.model,
      uncached: t.uncached,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      output: t.output,
      reply: t.reply,
      thinking: t.thinking,
      contextTokens: t.contextTokens,
      cacheHitPct: t.contextTokens > 0 ? (t.cacheRead / t.contextTokens) * 100 : null,
      ttft: null,
      streaming: null,
      duration: null,
      tps: null,
      errorKind: 'none',
    })
  })

  const latestTimed = parsed.timedItems.at(-1) ?? null
  const latestTask = parsed.taskTimings.at(-1) ?? null
  let itemTokSum = 0
  let itemDtSum = 0
  for (const item of parsed.timedItems) {
    itemTokSum += item.tokens
    itemDtSum += item.dtSec
  }
  const avgTps = itemDtSum > 0 ? itemTokSum / itemDtSum : null
  const tpsStdDev =
    parsed.timedItems.length >= 2 && avgTps !== null
      ? Math.sqrt(parsed.timedItems.reduce((acc, it) => acc + (it.tps - avgTps) ** 2, 0) / parsed.timedItems.length)
      : null
  const ttftVals = parsed.taskTimings.map((t) => t.ttftSec).filter((v): v is number => v !== null)
  const avgTtft = ttftVals.length ? ttftVals.reduce((a, b) => a + b, 0) / ttftVals.length : null
  const minTtft = ttftVals.length ? Math.min(...ttftVals) : null
  const maxTtft = ttftVals.length ? Math.max(...ttftVals) : null
  const latestTtft = latestTask?.ttftSec ?? null
  const latestStream = latestTimed?.dtSec ?? null
  const latestDuration =
    latestTtft !== null && latestStream !== null
      ? latestTtft + latestStream
      : latestStream ?? latestTask?.durationSec ?? null
  const latestTps = latestTimed?.tps ?? null

  if (recent.length > 0) {
    const tail = recent[recent.length - 1]
    tail.ttft = latestTtft
    tail.streaming = latestStream
    tail.duration = latestDuration
    tail.tps = latestTps
  }

  return {
    id: meta.id,
    nativeId: meta.nativeId,
    provider: 'codex',
    title: meta.title || parsed.title,
    workspaceId: meta.workspaceId,
    workspaceName: meta.workspaceName,
    branch: meta.branch || parsed.gitBranch || null,
    model: latest?.model || 'Codex',
    updatedAt: meta.updatedAt || parsed.lastStepEpochMs || Date.now(),
    lastStepEpochMs: parsed.lastStepEpochMs,
    cacheMissCount,
    context: buildContextBreakdown({
      contextTokens: ctx,
      maxContextTokens: maxCtx,
      cachedIn: latest?.cacheRead || 0,
      uncachedIn: latest?.uncached || 0,
      turn0Tokens: effectiveTurn0,
      totalOutputTokens: Math.round(rawOut * scale),
      totalThinkingTokens: Math.round(rawThink * scale),
      compactionCount: compactions,
    }),
    ratios: buildReadWriteRatios({
      uncachedRead: uncachedSum,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
      totalWrite: outputSum,
      replyTokens: replySum,
      thinkingTokens: thinkSum,
      latestContextTokens: ctx,
      latestCachedIn: latest?.cacheRead || 0,
    }),
    generation: {
      requestIndex: turns.length ? turns.length - 1 : null,
      ttft: latestTtft,
      streaming: latestStream,
      duration: latestDuration,
      output: latest?.output ?? null,
      reply: latest?.reply ?? null,
      thinking: latest?.thinking ?? null,
      tps: latestTps,
      decodeTps: latestTps,
    },
    avgTps,
    tpsStdDev,
    avgTtft,
    minTtft,
    maxTtft,
    measuredSpeedRequests: parsed.timedItems.length,
    measuredTtftRequests: ttftVals.length,
    turnMetrics: parsed.hasTurnEvents
      ? {
          state: parsed.activeTurn ? 'running' : 'completed',
          startedAtMs: parsed.turnStartedAtMs,
          endedAtMs: parsed.turnEndedAtMs,
          duration: latestTask?.durationSec ?? null,
          requestCount: parsed.activeTurn
            ? (parsed.currentTurnReqs || null)
            : (parsed.lastTurnReqs || parsed.currentTurnReqs || null),
          read: null,
          cachedRead: null,
          uncachedRead: null,
          write: null,
          thinking: null,
          waits: ttftVals,
          waitingSinceMs: parsed.activeTurn ? parsed.turnStartedAtMs : null,
        }
      : null,
    requestError: { kind: 'none', retryAfter: '', retryCount: 0, raw: '' },
    recentRequests: recent.slice(-24),
  }
}

function claudeContextLimit(model: string): number {
  const lower = (model || '').toLowerCase()
  if (lower.includes('1m') || lower.includes('[1m]')) return 1_000_000
  return 200_000
}

type ClaudeTurn = {
  id: string
  at: number | null
  model: string
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
  reply: number
  contextTokens: number
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim()
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
        const text = String((part as Record<string, unknown>).text).replace(/\s+/g, ' ').trim()
        if (text && !text.startsWith('<')) return text
      }
    }
  }
  return ''
}

function parseClaudeFile(filePath: string): {
  sessionId: string
  title: string
  cwd: string | null
  branch: string | null
  turns: ClaudeTurn[]
  lastStepEpochMs: number
  lastTurnDurationSec: number | null
  lastTurnEndedAtMs: number | null
  requestError: RequestErrorSummary
} {
  const raw = readFileSync(filePath, 'utf8')
  const lines = raw.split(/\r?\n/)
  const sessionId = basename(filePath, '.jsonl')
  let title = ''
  let cwd: string | null = null
  let branch: string | null = null
  let lastStepEpochMs = 0
  let lastTurnDurationSec: number | null = null
  let lastTurnEndedAtMs: number | null = null
  let requestError: RequestErrorSummary = classifyRequestError()
  const byId = new Map<string, ClaudeTurn>()
  const anonymous: ClaudeTurn[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const tsMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
    if (Number.isFinite(tsMs) && tsMs > lastStepEpochMs) lastStepEpochMs = tsMs
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd
    if (!branch && typeof obj.gitBranch === 'string' && obj.gitBranch) branch = obj.gitBranch

    if (obj.type === 'user' && !title) {
      const msg = obj.message as Record<string, unknown> | undefined
      const text = extractTextFromMessageContent(msg?.content)
      if (text) title = text.slice(0, 80)
    }

    if (obj.type === 'system' && obj.subtype === 'turn_duration') {
      const durMs = Number(obj.durationMs)
      if (Number.isFinite(durMs) && durMs > 0 && durMs < 86_400_000) {
        lastTurnDurationSec = durMs / 1000
        if (Number.isFinite(tsMs)) lastTurnEndedAtMs = tsMs
      }
      continue
    }

    if (obj.type === 'system' && obj.subtype === 'api_error') {
      const errRaw =
        typeof obj.error === 'string'
          ? obj.error
          : obj.error && typeof obj.error === 'object'
            ? String((obj.error as Record<string, unknown>).message || JSON.stringify(obj.error))
            : typeof obj.message === 'string'
              ? obj.message
              : ''
      const retryAttempt =
        typeof obj.retryAttempt === 'number' && Number.isInteger(obj.retryAttempt) && obj.retryAttempt > 0
          ? obj.retryAttempt
          : 0
      const parsedErr = classifyRequestError(errRaw, retryAttempt)
      requestError = parsedErr.kind === 'none' && retryAttempt > 0
        ? { kind: 'none', retryAfter: '', retryCount: retryAttempt, raw: '' }
        : parsedErr
      continue
    }

    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>
      if (obj.isApiErrorMessage === true) {
        const errText =
          typeof obj.error === 'string'
            ? obj.error
            : extractTextFromMessageContent(msg.content)
        requestError = classifyRequestError(errText, requestError.retryCount)
        continue
      }
      const usage = msg.usage as Record<string, unknown> | undefined
      if (!usage) continue
      const uncached = Math.max(0, Number(usage.input_tokens) || 0)
      const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0)
      const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens) || 0)
      const output = Math.max(0, Number(usage.output_tokens) || 0)
      if (!uncached && !cacheRead && !cacheWrite && !output) continue

      const explicitThinking =
        typeof usage.thinking_tokens === 'number' && Number.isFinite(usage.thinking_tokens) && usage.thinking_tokens > 0
          ? Math.min(output, Math.round(usage.thinking_tokens))
          : 0
      const reply = Math.max(0, output - explicitThinking)
      const msgId = typeof msg.id === 'string' ? msg.id : typeof obj.requestId === 'string' ? obj.requestId : ''
      const turn: ClaudeTurn = {
        id: msgId ? `claude:${msgId}` : '',
        at: Number.isFinite(tsMs) ? tsMs : null,
        model: typeof msg.model === 'string' ? msg.model : 'Claude',
        uncached,
        cacheRead,
        cacheWrite,
        output,
        thinking: explicitThinking,
        reply,
        contextTokens: uncached + cacheRead + cacheWrite,
      }
      requestError = classifyRequestError()
      if (turn.id) {
        byId.set(turn.id, turn)
      } else {
        anonymous.push(turn)
      }
    }
  }

  if (!lastStepEpochMs) {
    lastStepEpochMs = statSync(filePath)?.mtimeMs || 0
  }

  const turns = [...byId.values(), ...anonymous]
  return {
    sessionId,
    title: title || `Claude ${sessionId.slice(0, 8)}`,
    cwd,
    branch,
    turns,
    lastStepEpochMs,
    lastTurnDurationSec,
    lastTurnEndedAtMs,
    requestError,
  }
}

export function readClaudeUsage(filePath: string): UsageRequestRecord[] {
  const parsed = parseClaudeFile(filePath)
  return parsed.turns.map((t) => ({
    id: t.id,
    at: t.at,
    model: t.model,
    provider: 'claude',
    uncached: t.uncached,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    output: t.output,
    thinking: t.thinking,
    reply: t.reply,
    ttft: null,
    duration: null,
    source: filePath,
  }))
}

export function readClaudeSnapshot(
  filePath: string,
  meta: {
    id: string
    nativeId: string
    title?: string
    workspaceId: string | null
    workspaceName: string | null
    branch: string | null
    updatedAt?: number
  },
): ActiveSessionSnapshot {
  const parsed = parseClaudeFile(filePath)
  const turns = parsed.turns
  const latest = turns.at(-1)
  const ctx = latest?.contextTokens || 0
  const maxCtx = claudeContextLimit(latest?.model || '')

  let epochStart = 0
  let compactions = 0
  for (let i = 1; i < turns.length; i++) {
    if (turns[i].contextTokens < turns[i - 1].contextTokens * 0.7) {
      compactions++
      epochStart = i
    }
  }
  const turn0 = turns[epochStart] ? Math.min(turns[epochStart].contextTokens, ctx) : 0
  let rawOut = 0
  let rawThink = 0
  for (let i = epochStart; i < turns.length - 1; i++) {
    rawOut += turns[i].reply
    rawThink += turns[i].thinking
  }
  const availGen = Math.max(0, ctx - turn0)
  const genSum = rawOut + rawThink
  const scale = genSum > availGen && genSum > 0 ? availGen / genSum : 1

  let uncachedSum = 0
  let cacheReadSum = 0
  let cacheWriteSum = 0
  let outputSum = 0
  let replySum = 0
  let thinkSum = 0
  let cacheMissCount = 0
  const recent: RecentRequestPoint[] = []

  turns.forEach((t, idx) => {
    uncachedSum += t.uncached
    cacheReadSum += t.cacheRead
    cacheWriteSum += t.cacheWrite
    outputSum += t.output
    replySum += t.reply
    thinkSum += t.thinking
    if (t.contextTokens > 0 && t.cacheRead === 0) cacheMissCount++
    recent.push({
      index: idx,
      at: t.at,
      model: t.model,
      uncached: t.uncached,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      output: t.output,
      reply: t.reply,
      thinking: t.thinking > 0 ? t.thinking : null,
      contextTokens: t.contextTokens,
      cacheHitPct: t.contextTokens > 0 ? (t.cacheRead / t.contextTokens) * 100 : null,
      ttft: null,
      streaming: null,
      duration: null,
      tps: null,
      errorKind: 'none',
    })
  })

  return {
    id: meta.id,
    nativeId: meta.nativeId,
    provider: 'claude',
    title: meta.title || parsed.title,
    workspaceId: meta.workspaceId,
    workspaceName: meta.workspaceName,
    branch: meta.branch || parsed.branch,
    model: latest?.model || 'Claude',
    updatedAt: meta.updatedAt || parsed.lastStepEpochMs || Date.now(),
    lastStepEpochMs: parsed.lastStepEpochMs,
    cacheMissCount,
    context: buildContextBreakdown({
      contextTokens: ctx,
      maxContextTokens: maxCtx,
      cachedIn: latest?.cacheRead || 0,
      uncachedIn: (latest?.uncached || 0) + (latest?.cacheWrite || 0),
      turn0Tokens: turn0,
      totalOutputTokens: Math.round(rawOut * scale),
      totalThinkingTokens: Math.round(rawThink * scale),
      compactionCount: compactions,
    }),
    ratios: buildReadWriteRatios({
      uncachedRead: uncachedSum,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
      totalWrite: outputSum,
      replyTokens: replySum,
      thinkingTokens: thinkSum,
      latestContextTokens: ctx,
      latestCachedIn: latest?.cacheRead || 0,
    }),
    generation: {
      requestIndex: turns.length ? turns.length - 1 : null,
      ttft: null,
      streaming: null,
      duration: parsed.lastTurnDurationSec,
      output: latest?.output ?? null,
      reply: latest?.reply ?? null,
      thinking: latest && latest.thinking > 0 ? latest.thinking : null,
      tps: null,
      decodeTps: null,
    },
    avgTps: null,
    tpsStdDev: null,
    avgTtft: null,
    minTtft: null,
    maxTtft: null,
    measuredSpeedRequests: 0,
    measuredTtftRequests: 0,
    turnMetrics: parsed.lastTurnDurationSec !== null
      ? {
          state: parsed.requestError.kind !== 'none' ? 'failed' : 'completed',
          startedAtMs: null,
          endedAtMs: parsed.lastTurnEndedAtMs,
          duration: parsed.lastTurnDurationSec,
          requestCount: null,
          read: null,
          cachedRead: null,
          uncachedRead: null,
          write: null,
          thinking: null,
          waits: [],
          waitingSinceMs: null,
        }
      : null,
    requestError: parsed.requestError,
    recentRequests: recent.slice(-24),
  }
}

export function readSourceUsageRecords(
  file: DiscoveredSourceFile,
  { immutable = true } = {},
): UsageRequestRecord[] {
  if (file.provider === 'antigravity-orca' || file.provider === 'antigravity-ide') {
    return readAgyConversationUsage(file.path, file.provider, { immutable })
  }
  if (file.provider === 'codex') {
    return readCodexUsage(file.path)
  }
  return readClaudeUsage(file.path)
}

export function readSourceSnapshot(
  file: DiscoveredSourceFile,
  meta: {
    id: string
    title: string
    workspaceId: string | null
    workspaceName: string | null
    branch: string | null
    updatedAt?: number
  },
): ActiveSessionSnapshot {
  if (file.provider === 'antigravity-orca' || file.provider === 'antigravity-ide') {
    return readAgyConversationSnapshot(file.path, {
      ...meta,
      nativeId: file.nativeId,
      provider: file.provider,
    })
  }
  if (file.provider === 'codex') {
    return readCodexSnapshot(file.path, {
      ...meta,
      nativeId: file.nativeId,
    })
  }
  return readClaudeSnapshot(file.path, {
    ...meta,
    nativeId: file.nativeId,
  })
}
