import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { localDay } from './model_names.ts'
import type {
  ActiveSessionSnapshot,
  PulseDashboardState,
  PulseSettings,
  ProviderKind,
  SessionSummaryItem,
  SourceFilter,
} from './protocol.ts'
import {
  buildStatusBarItems,
  buildStatusBarPreviews,
  DEFAULT_STATUS_ELEMENTS,
  parseElementList,
  serializeElementList,
  STATUS_ELEMENT_CATALOG,
  STATUS_ELEMENT_PRESETS,
  type ContextToneMode,
  type StatusIcon,
  type StatusSeparator,
  type StatusTone,
} from './status_elements.ts'
import {
  discoverSourceFiles,
  getFileStamp,
  readAgySummaryMap,
  readOrcaDomainSessions,
  readOrcaProfileTabState,
  readSourceSnapshot,
  resolveActiveProfileStateDbPath,
  resolveSourceRoots,
  type DiscoveredSourceFile,
  type SourceRoots,
} from './sources.ts'
import { UsageLedgerStore } from './usage_store.ts'

const STORAGE_LEDGER_KEY = 'daily_usage_ledger_v2'
const STORAGE_PINNED_SESSION_KEY = 'pinned_session_id'
const STORAGE_SOURCE_FILTER_KEY = 'source_filter'
const PERSIST_THROTTLE_MS = 30_000

export const DEFAULT_SETTINGS: PulseSettings = {
  language: 'auto',
  showStatusContext: true,
  showStatusPerf: true,
  showStatusDaily: true,
  statusContextElements: serializeElementList(DEFAULT_STATUS_ELEMENTS.context),
  statusPerfElements: serializeElementList(DEFAULT_STATUS_ELEMENTS.perf),
  statusDailyElements: serializeElementList(DEFAULT_STATUS_ELEMENTS.daily),
  statusSeparator: 'dot',
  contextToneMode: 'cache',
  includeAgyOrca: true,
  includeAgyIde: false,
  includeCodex: true,
  includeClaude: false,
  keepDeletedHistory: true,
  contextWarnPct: 75,
  contextCriticalPct: 90,
  cacheWarnMin: 3,
  cacheColdMin: 4,
  pollIntervalSec: 3,
}

const VALID_SEPARATORS = new Set<StatusSeparator>(['dot', 'pipe', 'slash', 'space'])
const VALID_TONE_MODES = new Set<ContextToneMode>(['cache', 'none'])

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

export function normalizeSettings(raw: Record<string, unknown> = {}): PulseSettings {
  const lang = raw.language === 'zh-CN' || raw.language === 'en' ? raw.language : 'auto'
  const statusSeparator: StatusSeparator =
    typeof raw.statusSeparator === 'string' && VALID_SEPARATORS.has(raw.statusSeparator as StatusSeparator)
      ? (raw.statusSeparator as StatusSeparator)
      : DEFAULT_SETTINGS.statusSeparator
  const contextToneMode: ContextToneMode =
    typeof raw.contextToneMode === 'string' && VALID_TONE_MODES.has(raw.contextToneMode as ContextToneMode)
      ? (raw.contextToneMode as ContextToneMode)
      : DEFAULT_SETTINGS.contextToneMode
  const contextWarnPct = clampInt(raw.contextWarnPct, DEFAULT_SETTINGS.contextWarnPct, 1, 98)
  const contextCriticalPct = Math.max(
    contextWarnPct + 1,
    clampInt(raw.contextCriticalPct, DEFAULT_SETTINGS.contextCriticalPct, 2, 99),
  )
  const cacheWarnMin = clampInt(raw.cacheWarnMin, DEFAULT_SETTINGS.cacheWarnMin, 1, 998)
  const cacheColdMin = Math.max(
    cacheWarnMin + 1,
    clampInt(raw.cacheColdMin, DEFAULT_SETTINGS.cacheColdMin, 2, 999),
  )
  const bool = (val: unknown, fallback: boolean) => (typeof val === 'boolean' ? val : fallback)
  return {
    language: lang,
    showStatusContext: bool(raw.showStatusContext, DEFAULT_SETTINGS.showStatusContext),
    showStatusPerf: bool(raw.showStatusPerf, DEFAULT_SETTINGS.showStatusPerf),
    showStatusDaily: bool(raw.showStatusDaily, DEFAULT_SETTINGS.showStatusDaily),
    statusContextElements: serializeElementList(parseElementList(raw.statusContextElements, 'context')),
    statusPerfElements: serializeElementList(parseElementList(raw.statusPerfElements, 'perf')),
    statusDailyElements: serializeElementList(parseElementList(raw.statusDailyElements, 'daily')),
    statusSeparator,
    contextToneMode,
    includeAgyOrca: bool(raw.includeAgyOrca, DEFAULT_SETTINGS.includeAgyOrca),
    includeAgyIde: bool(raw.includeAgyIde, DEFAULT_SETTINGS.includeAgyIde),
    includeCodex: bool(raw.includeCodex, DEFAULT_SETTINGS.includeCodex),
    includeClaude: bool(raw.includeClaude, DEFAULT_SETTINGS.includeClaude),
    keepDeletedHistory: bool(raw.keepDeletedHistory, DEFAULT_SETTINGS.keepDeletedHistory),
    contextWarnPct,
    contextCriticalPct,
    cacheWarnMin,
    cacheColdMin,
    pollIntervalSec: clampInt(raw.pollIntervalSec, DEFAULT_SETTINGS.pollIntervalSec, 1, 60),
  }
}

function normalizePathKey(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function extractPathFromWorkspaceId(wsId: string | null | undefined): string {
  if (!wsId) return ''
  const sep = wsId.indexOf('::')
  if (sep >= 0) return normalizePathKey(wsId.slice(sep + 2))
  return ''
}

function matchWorkspaceByPath<T extends { path: string }>(pathKey: string, byPath: Map<string, T>): T | undefined {
  if (!pathKey) return undefined
  const direct = byPath.get(pathKey)
  if (direct) return direct
  let best: T | undefined
  let bestLen = 0
  for (const [candidateKey, entry] of byPath.entries()) {
    if (candidateKey.length > bestLen && (pathKey === candidateKey || pathKey.startsWith(candidateKey + '/'))) {
      best = entry
      bestLen = candidateKey.length
    }
  }
  return best
}

function resolveLocale(settings: PulseSettings): 'zh-CN' | 'en' {
  if (settings.language === 'zh-CN' || settings.language === 'en') return settings.language
  try {
    const sys = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase()
    if (sys.startsWith('zh')) return 'zh-CN'
  } catch {
    // Fallback below.
  }
  return 'en'
}

function normalizeSourceFilter(raw: unknown): SourceFilter {
  if (raw === 'orca' || raw === 'antigravity' || raw === 'codex' || raw === 'claude') return raw
  return 'all'
}

type CachedSnapshot = {
  stampKey: string
  snapshot: ActiveSessionSnapshot
}

export class PulseWorkerService {
  private readonly orca: OrcaWorkerApi
  private readonly roots: SourceRoots
  private readonly enableTimer: boolean
  private readonly ledger = new UsageLedgerStore()
  private readonly snapshotCache = new Map<string, CachedSnapshot>()

  private settings: PulseSettings = { ...DEFAULT_SETTINGS }
  private pinnedSessionId: string | null = null
  private sourceFilter: SourceFilter = 'all'
  private focusedWorkspace: { workspaceId: string | null; displayName: string | null; branch: string | null } = {
    workspaceId: null,
    displayName: null,
    branch: null,
  }
  private focusedWorkspacePathKey = ''
  private activeAgentSessionIds = new Set<string>()
  private lastPersistedAt = 0
  private lastStatusPayloads = new Map<string, string>()
  private lastState: PulseDashboardState | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private tabPollTimer: ReturnType<typeof setInterval> | null = null
  private lastProfileStamp = ''
  private lastObservedTabEntityId: string | null = null
  private refreshInFlight: Promise<PulseDashboardState> | null = null
  private disposables: { dispose(): void }[] = []
  private disposed = false

  constructor(orca: OrcaWorkerApi, options: { roots?: Partial<SourceRoots>; enableTimer?: boolean } = {}) {
    this.orca = orca
    this.roots = resolveSourceRoots(options.roots)
    this.enableTimer = options.enableTimer !== false
  }

  async start(): Promise<void> {
    await this.loadInitialState()
    this.registerHandlers()
    this.subscribeEvents()
    await this.refresh({ forceRescan: false, pushToPanels: true })
    this.restartPollTimer()
  }

  async stop(): Promise<void> {
    this.disposed = true
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.tabPollTimer !== null) {
      clearInterval(this.tabPollTimer)
      this.tabPollTimer = null
    }
    for (const d of this.disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.disposables = []
    await this.persistLedger(true)
  }

  private async loadInitialState(): Promise<void> {
    try {
      const storedSettings = await this.orca.settings.get()
      this.settings = normalizeSettings(storedSettings)
    } catch {
      this.settings = { ...DEFAULT_SETTINGS }
    }
    try {
      const pinned = await this.orca.storage.get(STORAGE_PINNED_SESSION_KEY)
      this.pinnedSessionId = typeof pinned === 'string' && pinned ? pinned : null
    } catch {
      this.pinnedSessionId = null
    }
    try {
      const filter = await this.orca.storage.get(STORAGE_SOURCE_FILTER_KEY)
      this.sourceFilter = normalizeSourceFilter(filter)
    } catch {
      this.sourceFilter = 'all'
    }
    try {
      if (this.settings.keepDeletedHistory) {
        const ledgerRaw = await this.orca.storage.get(STORAGE_LEDGER_KEY)
        this.ledger.hydrate(ledgerRaw)
      }
    } catch {
      // Ignore corrupt storage; next scan rebuilds cleanly.
    }
    try {
      const ctx = await this.orca.host.call('workspace.readContext')
      if (ctx) {
        this.focusedWorkspace = {
          workspaceId: ctx.workspaceId || null,
          displayName: ctx.displayName || null,
          branch: ctx.branch || null,
        }
      }
    } catch {
      // Host may have no focused workspace yet.
    }
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('telemetry.getState', async (input) => {
        if (input?.sourceFilter) {
          this.sourceFilter = normalizeSourceFilter(input.sourceFilter)
          void this.safeStorageSet(STORAGE_SOURCE_FILTER_KEY, this.sourceFilter)
        }
        if (this.lastState) {
          if (input?.sourceFilter && this.lastState.usage.sourceFilter !== this.sourceFilter) {
            return this.refresh({ forceRescan: false, pushToPanels: false })
          }
          return this.lastState
        }
        return this.refresh({ forceRescan: false, pushToPanels: false })
      }),

      this.orca.panels.handle('telemetry.refresh', async (input) => {
        if (input?.sourceFilter) {
          this.sourceFilter = normalizeSourceFilter(input.sourceFilter)
          void this.safeStorageSet(STORAGE_SOURCE_FILTER_KEY, this.sourceFilter)
        }
        return this.refresh({ forceRescan: Boolean(input?.forceRescan), pushToPanels: true })
      }),

      this.orca.panels.handle('telemetry.selectSession', async (input) => {
        this.pinnedSessionId = input?.sessionId ? String(input.sessionId) : null
        if (input?.sourceFilter) {
          this.sourceFilter = normalizeSourceFilter(input.sourceFilter)
          void this.safeStorageSet(STORAGE_SOURCE_FILTER_KEY, this.sourceFilter)
        }
        await this.safeStorageSet(STORAGE_PINNED_SESSION_KEY, this.pinnedSessionId)
        return this.refresh({ forceRescan: false, pushToPanels: true })
      }),

      this.orca.panels.handle('telemetry.updateSetting', async (input) => {
        if (!input?.key) {
          const err = new Error('Missing setting key') as Error & { code: string }
          err.code = 'invalid_params'
          throw err
        }
        await this.orca.settings.set(input.key, input.value as JsonValue)
        const nextRaw = await this.orca.settings.get()
        const prevInterval = this.settings.pollIntervalSec
        this.settings = normalizeSettings(nextRaw)
        if (this.settings.pollIntervalSec !== prevInterval) {
          this.restartPollTimer()
        }
        if (!this.settings.keepDeletedHistory && input.key === 'keepDeletedHistory') {
          this.ledger.clear()
          return this.refresh({ forceRescan: true, pushToPanels: true })
        }
        return this.refresh({ forceRescan: false, pushToPanels: true })
      }),

      this.orca.panels.handle('telemetry.exportUsage', async (input) => {
        const filter = normalizeSourceFilter(input?.sourceFilter ?? this.sourceFilter)
        const summary = this.ledger.summarize(filter)
        const stamp = localDay().replace(/-/g, '')
        if (input?.format === 'csv') {
          const rows = ['date,provider,model,requests,uncached,cache_read,cache_write,output,thinking,reply,total,cache_hit_pct,avg_ttft_s,avg_tps']
          for (const day of summary.days) {
            for (const m of day.models) {
              const totalIn = m.uncached + m.cacheRead + m.cacheWrite
              const total = totalIn + m.output
              const cachePct = totalIn > 0 ? ((m.cacheRead / totalIn) * 100).toFixed(2) : '0.00'
              const avgTtft = m.ttftCount > 0 ? (m.ttftSum / m.ttftCount).toFixed(3) : ''
              const avgTps = m.speedDurationSum > 0 ? (m.speedOutputSum / m.speedDurationSum).toFixed(2) : ''
              rows.push([
                day.date,
                m.provider,
                `"${m.name.replace(/"/g, '""')}"`,
                m.requests,
                m.uncached,
                m.cacheRead,
                m.cacheWrite,
                m.output,
                m.thinking,
                m.reply,
                total,
                cachePct,
                avgTtft,
                avgTps,
              ].join(','))
            }
          }
          return {
            filename: `orca-token-pulse-usage-${stamp}.csv`,
            mimeType: 'text/csv;charset=utf-8',
            data: rows.join('\n') + '\n',
          }
        }
        return {
          filename: `orca-token-pulse-usage-${stamp}.json`,
          mimeType: 'application/json;charset=utf-8',
          data: JSON.stringify(summary, null, 2) + '\n',
        }
      }),

      this.orca.commands.register('refreshTelemetry', async () => {
        const state = await this.refresh({ forceRescan: false, pushToPanels: true })
        return `Refreshed ${state.usage.scannedFiles} sessions`
      }),

      this.orca.commands.register('rescanUsageHistory', async () => {
        this.ledger.clear()
        this.snapshotCache.clear()
        const state = await this.refresh({ forceRescan: true, pushToPanels: true })
        await this.persistLedger(true)
        return `Rescanned ${state.usage.scannedFiles} sessions`
      }),
    )
  }

  private subscribeEvents(): void {
    this.disposables.push(
      this.orca.events.on('workspace.changed', (payload) => {
        const ctx = payload?.context
        this.focusedWorkspace = {
          workspaceId: ctx?.workspaceId || null,
          displayName: ctx?.displayName || null,
          branch: ctx?.branch || null,
        }
        void this.refresh({ forceRescan: false, pushToPanels: true })
      }),

      this.orca.events.on('agent.status.changed', (payload) => {
        if (payload?.sessionId) {
          if (payload.state === 'working') {
            this.activeAgentSessionIds.add(payload.sessionId)
          } else {
            this.activeAgentSessionIds.delete(payload.sessionId)
          }
        }
        void this.refresh({ forceRescan: false, pushToPanels: true })
      }),

      this.orca.settings.onDidChange(async () => {
        try {
          const prevInterval = this.settings.pollIntervalSec
          this.settings = normalizeSettings(await this.orca.settings.get())
          if (this.settings.pollIntervalSec !== prevInterval) {
            this.restartPollTimer()
          }
          await this.refresh({ forceRescan: false, pushToPanels: true })
        } catch {
          // Ignore settings reload error.
        }
      }),
    )
  }

  private restartPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.tabPollTimer !== null) {
      clearInterval(this.tabPollTimer)
      this.tabPollTimer = null
    }
    if (!this.enableTimer || this.disposed) return
    const ms = Math.max(1000, this.settings.pollIntervalSec * 1000)
    this.pollTimer = setInterval(() => {
      void this.refresh({ forceRescan: false, pushToPanels: true })
    }, ms)
    this.tabPollTimer = setInterval(() => {
      this.checkActiveTabChange()
    }, 900)
  }

  private checkActiveTabChange(): void {
    if (this.disposed || this.pinnedSessionId) return
    const profileDb = resolveActiveProfileStateDbPath(this.roots.orcaDataDir)
    if (!profileDb) return
    const stamp = getFileStamp(profileDb, true)
    if (!stamp || stamp.key === this.lastProfileStamp) return
    this.lastProfileStamp = stamp.key

    const tabState = readOrcaProfileTabState(this.roots.orcaDataDir)
    const focusedWsId = this.focusedWorkspace.workspaceId
    const focusedPathKey = this.focusedWorkspacePathKey || extractPathFromWorkspaceId(focusedWsId)
    const tab =
      (focusedWsId ? tabState.tabsByWorktreeId.get(focusedWsId) : undefined) ||
      (focusedPathKey ? tabState.tabsByPathKey.get(focusedPathKey) : undefined) ||
      (tabState.activeWorktreeId ? tabState.tabsByWorktreeId.get(tabState.activeWorktreeId) : undefined)
    const nextEntityId = tab?.entityId || null
    if (nextEntityId !== this.lastObservedTabEntityId) {
      this.lastObservedTabEntityId = nextEntityId
      void this.refresh({ forceRescan: false, pushToPanels: true })
    }
  }

  async refresh(options: { forceRescan?: boolean; pushToPanels?: boolean } = {}): Promise<PulseDashboardState> {
    if (this.refreshInFlight && !options.forceRescan) {
      return this.refreshInFlight
    }
    const run = this.runRefresh(options).finally(() => {
      if (this.refreshInFlight === run) this.refreshInFlight = null
    })
    this.refreshInFlight = run
    return run
  }

  private async runRefresh(options: { forceRescan?: boolean; pushToPanels?: boolean }): Promise<PulseDashboardState> {
    const startMs = Date.now()
    const domainSessions = readOrcaDomainSessions(this.roots.orcaDataDir)
    const domainByNativeId = new Map(
      domainSessions.filter((s) => s.nativeId).map((s) => [s.nativeId!, s]),
    )
    const domainBySessionId = new Map(domainSessions.map((s) => [s.sessionId, s]))

    const [wsLookup, hostSessionsMap, liveAgents] = await Promise.all([
      this.readWorkspaceLookup(),
      this.readHostSessionsLookup(),
      this.readLiveAgents(),
    ])

    const orcaSessionIds = new Set<string>()
    for (const dom of domainSessions) {
      if (dom.nativeId) orcaSessionIds.add(dom.nativeId)
      if (dom.sessionId) orcaSessionIds.add(dom.sessionId)
    }
    for (const k of hostSessionsMap.keys()) orcaSessionIds.add(k)
    for (const a of liveAgents) {
      if (a.sessionId) orcaSessionIds.add(a.sessionId)
    }

    const { files, summaryDbPaths } = discoverSourceFiles(this.roots, {
      includeAgyOrca: this.settings.includeAgyOrca,
      includeAgyIde: this.settings.includeAgyIde,
      includeCodex: this.settings.includeCodex,
      includeClaude: this.settings.includeClaude,
      orcaOnly: true,
      orcaSessionIds,
    })

    for (const a of liveAgents) {
      if (a.sessionId && a.state === 'working') {
        this.activeAgentSessionIds.add(a.sessionId)
      }
    }

    const activeNativeIds = new Set<string>()
    for (const sid of this.activeAgentSessionIds) {
      const dom = domainBySessionId.get(sid)
      activeNativeIds.add(dom?.nativeId || sid)
    }

    const pruneDisabledProviders = new Set<ProviderKind>()
    if (!this.settings.includeAgyOrca) pruneDisabledProviders.add('antigravity-orca')
    if (!this.settings.includeAgyIde) pruneDisabledProviders.add('antigravity-ide')
    if (!this.settings.includeCodex) pruneDisabledProviders.add('codex')
    if (!this.settings.includeClaude) pruneDisabledProviders.add('claude')

    await this.ledger.scanFiles(files, {
      activeNativeIds,
      keepDeletedHistory: this.settings.keepDeletedHistory,
      forceRescan: Boolean(options.forceRescan),
      pruneDisabledProviders,
    })

    const agySummaries = readAgySummaryMap(summaryDbPaths)

    // Deduplicate identical nativeId if present in both orca & ide (prefer orca)
    const chosenFilesByKey = new Map<string, DiscoveredSourceFile>()
    for (const file of files) {
      const dedupKey = `${file.provider === 'antigravity-ide' ? 'antigravity' : file.provider}:${file.nativeId}`
      const existing = chosenFilesByKey.get(dedupKey)
      if (!existing || (existing.provider === 'antigravity-ide' && file.provider === 'antigravity-orca')) {
        chosenFilesByKey.set(dedupKey, file)
      }
    }

    const snapshots: { file: DiscoveredSourceFile; snap: ActiveSessionSnapshot; isOpenTab: boolean; isActiveWorkspace: boolean; isFocusedTab: boolean }[] = []
    const focusedWsId = this.focusedWorkspace.workspaceId
    const focusedWsInfo = focusedWsId ? wsLookup.byId.get(focusedWsId) : undefined
    const focusedPathKey = focusedWsInfo ? normalizePathKey(focusedWsInfo.path) : extractPathFromWorkspaceId(focusedWsId)
    this.focusedWorkspacePathKey = focusedPathKey

    const profileDbPath = resolveActiveProfileStateDbPath(this.roots.orcaDataDir)
    if (profileDbPath) {
      const pStamp = getFileStamp(profileDbPath, true)
      if (pStamp) this.lastProfileStamp = pStamp.key
    }
    const tabState = readOrcaProfileTabState(this.roots.orcaDataDir)
    const focusedTab =
      (focusedWsId ? tabState.tabsByWorktreeId.get(focusedWsId) : undefined) ||
      (focusedPathKey ? tabState.tabsByPathKey.get(focusedPathKey) : undefined) ||
      (tabState.activeWorktreeId ? tabState.tabsByWorktreeId.get(tabState.activeWorktreeId) : undefined)

    let activeTabSessionId = focusedTab?.entityId || null
    if (focusedTab?.contentType === 'terminal' && activeTabSessionId) {
      const agentInTerminal = liveAgents.find((a) => a.terminalId === activeTabSessionId && a.sessionId)
      if (agentInTerminal?.sessionId) activeTabSessionId = agentInTerminal.sessionId
    }
    this.lastObservedTabEntityId = activeTabSessionId
    const activeTabNativeId = activeTabSessionId
      ? (domainBySessionId.get(activeTabSessionId)?.nativeId || activeTabSessionId)
      : null

    for (const file of chosenFilesByKey.values()) {
      const isSqlite = file.provider === 'antigravity-orca' || file.provider === 'antigravity-ide'
      const stamp = getFileStamp(file.path, isSqlite)
      if (!stamp) continue

      const dom = domainByNativeId.get(file.nativeId)
      const hostMeta = hostSessionsMap.get(dom?.sessionId || file.nativeId) || hostSessionsMap.get(file.nativeId)
      const agyMeta = agySummaries.get(file.nativeId)
      const rawWsId = dom?.workspaceId || hostMeta?.workspaceId || null
      const fileCwdKey = file.cwd ? normalizePathKey(file.cwd) : ''
      const wsPathKey = extractPathFromWorkspaceId(rawWsId)
      const wsInfo =
        (rawWsId ? wsLookup.byId.get(rawWsId) : undefined) ||
        (wsPathKey ? wsLookup.byPath.get(wsPathKey) : undefined) ||
        matchWorkspaceByPath(fileCwdKey, wsLookup.byPath)
      const wsId = rawWsId || wsInfo?.id || null
      const resolvedPathKey = wsPathKey || (wsInfo ? normalizePathKey(wsInfo.path) : fileCwdKey)

      const isActiveWorkspace = Boolean(
        (focusedWsId && wsId && wsId === focusedWsId) ||
        (focusedWsId && wsInfo && wsInfo.id === focusedWsId) ||
        (focusedPathKey && resolvedPathKey && focusedPathKey === resolvedPathKey),
      )
      const isFocusedTab = Boolean(
        activeTabNativeId &&
        (file.nativeId === activeTabNativeId || dom?.sessionId === activeTabSessionId),
      )

      const explicitTitle = hostMeta?.title || agyMeta?.title || agyMeta?.preview?.slice(0, 60) || ''
      const fallbackTitle = `${file.provider === 'codex' ? 'Codex' : file.provider === 'claude' ? 'Claude' : 'Chat'} ${file.nativeId.slice(0, 8)}`
      const workspaceName = wsInfo?.project || wsInfo?.name || (isActiveWorkspace ? this.focusedWorkspace.displayName : null)
      const branch = hostMeta?.branch || wsInfo?.branch || file.gitBranch || (isActiveWorkspace ? this.focusedWorkspace.branch : null)
      const updatedAt = Math.max(dom?.lastActivityAt || 0, dom?.updatedAt || 0, hostMeta?.updatedAt || 0, agyMeta?.updatedAt || 0, stamp.mtimeMs)

      const cached = this.snapshotCache.get(file.sourceKey)
      let snap: ActiveSessionSnapshot
      if (!options.forceRescan && cached && cached.stampKey === stamp.key) {
        snap = {
          ...cached.snapshot,
          title: explicitTitle || cached.snapshot.title || fallbackTitle,
          workspaceId: wsId ?? cached.snapshot.workspaceId,
          workspaceName: workspaceName ?? cached.snapshot.workspaceName,
          branch: branch ?? cached.snapshot.branch,
          updatedAt: Math.max(updatedAt, cached.snapshot.updatedAt),
        }
      } else {
        try {
          snap = readSourceSnapshot(file, {
            id: file.sourceKey,
            title: explicitTitle,
            workspaceId: wsId,
            workspaceName,
            branch,
            updatedAt,
          })
          if (!snap.title) snap.title = fallbackTitle
          this.snapshotCache.set(file.sourceKey, { stampKey: stamp.key, snapshot: snap })
        } catch {
          continue
        }
      }

      const isOpenTab = Boolean(dom?.isOpenTab)
      snapshots.push({ file, snap, isOpenTab, isActiveWorkspace, isFocusedTab })
    }

    snapshots.sort((a, b) => {
      if (a.isFocusedTab !== b.isFocusedTab) return a.isFocusedTab ? -1 : 1
      if (a.isActiveWorkspace !== b.isActiveWorkspace) return a.isActiveWorkspace ? -1 : 1
      if (a.isOpenTab !== b.isOpenTab) return a.isOpenTab ? -1 : 1
      return b.snap.updatedAt - a.snap.updatedAt
    })

    const resolved = this.resolveActiveSnapshot(snapshots, liveAgents, domainBySessionId)
    const usage = this.ledger.summarize(this.sourceFilter)
    const locale = resolveLocale(this.settings)

    const sessions: SessionSummaryItem[] = snapshots.slice(0, 60).map(({ snap, isOpenTab, isActiveWorkspace }) => ({
      id: snap.id,
      nativeId: snap.nativeId,
      provider: snap.provider,
      title: snap.title,
      workspaceId: snap.workspaceId,
      workspaceName: snap.workspaceName,
      branch: snap.branch,
      model: snap.model,
      updatedAt: snap.updatedAt,
      contextTokens: snap.context.contextTokens,
      maxContextTokens: snap.context.maxContextTokens,
      totalTokens: snap.ratios.totalRead + snap.ratios.totalWrite,
      cacheHitPct: snap.ratios.latestCacheHitPct,
      tps: snap.generation.tps,
      ttft: snap.generation.ttft,
      isOpenTab,
      isActiveWorkspace,
    }))

    const nowMs = Date.now()
    const statusPreviews = buildStatusBarPreviews(
      { activeSession: resolved, usage, settings: this.settings },
      nowMs,
    )

    const state: PulseDashboardState = {
      locale,
      focusedWorkspace: this.focusedWorkspace,
      pinnedSessionId: this.pinnedSessionId,
      resolvedSessionId: resolved?.id || null,
      activeSession: resolved,
      sessions,
      usage,
      settings: this.settings,
      statusBar: {
        previews: statusPreviews,
        catalog: STATUS_ELEMENT_CATALOG,
        presets: STATUS_ELEMENT_PRESETS,
      },
      lastScanMs: nowMs - startMs,
    }

    this.lastState = state
    await this.updateStatusBar(state, nowMs)
    await this.persistLedger(false)

    if (options.pushToPanels && !this.disposed) {
      try {
        this.orca.panels.post('telemetry.updated', state)
      } catch {
        // Ignore if no panels open or payload rate-limited.
      }
    }

    return state
  }

  private resolveActiveSnapshot(
    snapshots: { file: DiscoveredSourceFile; snap: ActiveSessionSnapshot; isOpenTab: boolean; isActiveWorkspace: boolean; isFocusedTab: boolean }[],
    liveAgents: { sessionId?: string | null; state: string }[],
    domainBySessionId: Map<string, { nativeId: string | null }>,
  ): ActiveSessionSnapshot | null {
    if (snapshots.length === 0) return null

    if (this.pinnedSessionId) {
      const pinned = snapshots.find(
        (item) => item.snap.id === this.pinnedSessionId || item.snap.nativeId === this.pinnedSessionId,
      )
      if (pinned) return pinned.snap
    }

    // Active tab in the focused workspace always takes precedence over background tabs.
    const focused = snapshots.find((s) => s.isFocusedTab)
    if (focused) return focused.snap

    // Prefer an actively working agent in the focused workspace.
    for (const agent of liveAgents) {
      if (!agent.sessionId || agent.state !== 'working') continue
      const nativeId = domainBySessionId.get(agent.sessionId)?.nativeId || agent.sessionId
      const match = snapshots.find((s) => s.snap.nativeId === nativeId && s.isActiveWorkspace)
      if (match) return match.snap
    }

    return snapshots[0].snap
  }

  private async readWorkspaceLookup(): Promise<{
    byId: Map<string, { id: string; name: string; project: string | null; branch: string | null; path: string }>
    byPath: Map<string, { id: string; name: string; project: string | null; branch: string | null; path: string }>
  }> {
    const byId = new Map<string, { id: string; name: string; project: string | null; branch: string | null; path: string }>()
    const byPath = new Map<string, { id: string; name: string; project: string | null; branch: string | null; path: string }>()
    try {
      const res = await this.orca.host.call('workspace.list')
      for (const ws of res.workspaces || []) {
        const entry = { id: ws.id, name: ws.name, project: ws.project ?? null, branch: ws.branch, path: ws.path }
        byId.set(ws.id, entry)
        const pathKey = normalizePathKey(ws.path)
        if (pathKey) byPath.set(pathKey, entry)
      }
    } catch {
      // Capability may be absent or host busy.
    }
    return { byId, byPath }
  }

  private async readHostSessionsLookup(): Promise<Map<string, { title: string; workspaceId: string | null; branch: string | null; updatedAt: number }>> {
    const map = new Map<string, { title: string; workspaceId: string | null; branch: string | null; updatedAt: number }>()
    try {
      const res = await this.orca.host.call('agent.listSessions', { limit: 200 })
      for (const s of res.sessions || []) {
        map.set(s.sessionId, {
          title: s.title,
          workspaceId: s.workspaceId,
          branch: s.branch,
          updatedAt: s.updatedAt,
        })
      }
    } catch {
      // history:read optional or unavailable.
    }
    return map
  }

  private async readLiveAgents(): Promise<{ sessionId?: string | null; state: string }[]> {
    try {
      const res = await this.orca.host.call('agents.list')
      return res.agents || []
    } catch {
      return []
    }
  }

  private async updateStatusBar(state: PulseDashboardState, nowMs = Date.now()): Promise<void> {
    const items = buildStatusBarItems(state, nowMs)
    for (const item of items) {
      if (!item.visible) {
        await this.pushStatusItem(item.id, { visible: false })
      } else {
        await this.pushStatusItem(item.id, {
          visible: true,
          icon: item.icon,
          text: item.text,
          tone: item.tone,
          tooltip: item.tooltip,
        })
      }
    }
  }

  private async pushStatusItem(
    id: string,
    patch: { text?: string; icon?: StatusIcon; tone?: StatusTone; tooltip?: string; visible?: boolean },
  ): Promise<void> {
    const serialized = JSON.stringify(patch)
    if (this.lastStatusPayloads.get(id) === serialized) return
    this.lastStatusPayloads.set(id, serialized)
    try {
      await this.orca.host.call('statusBar.update', { id, ...patch })
    } catch {
      // Status bar unavailable in headless or test host without status bar.
    }
  }

  private async persistLedger(force: boolean): Promise<void> {
    if (!this.settings.keepDeletedHistory) return
    if (!this.ledger.isDirty()) return
    const now = Date.now()
    if (!force && now - this.lastPersistedAt < PERSIST_THROTTLE_MS) return
    try {
      await this.orca.storage.set(STORAGE_LEDGER_KEY, this.ledger.serialize() as unknown as JsonValue)
      this.ledger.markClean()
      this.lastPersistedAt = now
    } catch {
      // Ignore storage write failure.
    }
  }

  private async safeStorageSet(key: string, value: JsonValue): Promise<void> {
    try {
      await this.orca.storage.set(key, value)
    } catch {
      // Ignore storage write failure.
    }
  }
}

let activeService: PulseWorkerService | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const service = new PulseWorkerService(orca)
  activeService = service
  await service.start()
}

export async function deactivate(): Promise<void> {
  if (activeService) {
    await activeService.stop()
    activeService = null
  }
}
