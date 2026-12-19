import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { formatCompactTokens, localDay } from './model_names.ts'
import type {
  ActiveSessionSnapshot,
  CapsuleDashboardState,
  CapsuleSettings,
  ProviderKind,
  SessionSummaryItem,
  SourceFilter,
  UsageBucket,
  UsageSummaryPayload,
} from './protocol.ts'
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
import { computeTodayTotal, UsageLedgerStore } from './usage_store.ts'

const STORAGE_LEDGER_KEY = 'daily_usage_ledger_v2'
const STORAGE_PINNED_SESSION_KEY = 'pinned_session_id'
const STORAGE_SOURCE_FILTER_KEY = 'source_filter'
const PERSIST_THROTTLE_MS = 30_000

export const DEFAULT_SETTINGS: CapsuleSettings = {
  language: 'auto',
  showStatusContext: true,
  showStatusPerf: true,
  showStatusDaily: true,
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

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

export function normalizeSettings(raw: Record<string, unknown> = {}): CapsuleSettings {
  const lang = raw.language === 'zh-CN' || raw.language === 'en' ? raw.language : 'auto'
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

function resolveLocale(settings: CapsuleSettings): 'zh-CN' | 'en' {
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

export class CapsuleWorkerService {
  private readonly orca: OrcaWorkerApi
  private readonly roots: SourceRoots
  private readonly enableTimer: boolean
  private readonly ledger = new UsageLedgerStore()
  private readonly snapshotCache = new Map<string, CachedSnapshot>()

  private settings: CapsuleSettings = { ...DEFAULT_SETTINGS }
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
  private lastState: CapsuleDashboardState | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private tabPollTimer: ReturnType<typeof setInterval> | null = null
  private lastProfileStamp = ''
  private lastObservedTabEntityId: string | null = null
  private refreshInFlight: Promise<CapsuleDashboardState> | null = null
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
            filename: `ai-chat-usage-${stamp}.csv`,
            mimeType: 'text/csv;charset=utf-8',
            data: rows.join('\n') + '\n',
          }
        }
        return {
          filename: `ai-chat-usage-${stamp}.json`,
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

  async refresh(options: { forceRescan?: boolean; pushToPanels?: boolean } = {}): Promise<CapsuleDashboardState> {
    if (this.refreshInFlight && !options.forceRescan) {
      return this.refreshInFlight
    }
    const run = this.runRefresh(options).finally(() => {
      if (this.refreshInFlight === run) this.refreshInFlight = null
    })
    this.refreshInFlight = run
    return run
  }

  private async runRefresh(options: { forceRescan?: boolean; pushToPanels?: boolean }): Promise<CapsuleDashboardState> {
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

    const state: CapsuleDashboardState = {
      locale,
      focusedWorkspace: this.focusedWorkspace,
      pinnedSessionId: this.pinnedSessionId,
      resolvedSessionId: resolved?.id || null,
      activeSession: resolved,
      sessions,
      usage,
      settings: this.settings,
      lastScanMs: Date.now() - startMs,
    }

    this.lastState = state
    await this.updateStatusBar(state)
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

  private async updateStatusBar(state: CapsuleDashboardState): Promise<void> {
    const active = state.activeSession

    const err = active?.requestError
    const errKind = err?.kind || 'none'
    const isErrAlert = Boolean(
      err && ['network_error', 'request_timeout', 'rate_limited', 'quota_exhausted', 'service_unavailable', 'auth_error', 'unknown'].includes(errKind),
    )
    const isMultiRetry = Boolean(err && !isErrAlert && err.retryCount >= 2)
    const waitSec =
      active?.turnMetrics?.state === 'running' && active.turnMetrics.waitingSinceMs
        ? Math.max(0, Math.floor((Date.now() - active.turnMetrics.waitingSinceMs) / 1000))
        : 0
    const isSlowWait = !isErrAlert && !isMultiRetry && waitSec >= 25

    // 1. Cache, compaction count & session total token capsule (color reflects cooling/alert state)
    if (!this.settings.showStatusContext) {
      await this.pushStatusItem('capsule-context', { visible: false })
    } else if (!active || active.context.contextTokens <= 0) {
      await this.pushStatusItem('capsule-context', {
        visible: true,
        icon: 'gauge',
        text: 'Cache --',
        tone: isErrAlert ? 'danger' : isMultiRetry ? 'warning' : 'neutral',
        tooltip: 'No active Cache telemetry',
      })
    } else {
      const ctx = active.context
      const hasStepTime = active.lastStepEpochMs > 0
      const ageSec = hasStepTime ? Math.max(0, Math.floor((Date.now() - active.lastStepEpochMs) / 1000)) : 0
      const ageMin = Math.floor(ageSec / 60)
      const isStale = hasStepTime && ageMin >= Math.max(60, this.settings.cacheColdMin + 30)
      const isCold = hasStepTime && !isStale && ageSec >= this.settings.cacheColdMin * 60
      const isWarn = hasStepTime && !isStale && ageSec >= this.settings.cacheWarnMin * 60

      let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = hasStepTime && !isStale ? 'success' : 'neutral'
      if (isErrAlert || isCold) {
        tone = 'danger'
      } else if (isWarn || isMultiRetry) {
        tone = 'warning'
      }

      const latestPct = active.ratios.latestCacheHitPct
      const sessPct = active.ratios.sessionCacheHitPct
      const latestStr = latestPct !== null ? `${Math.round(latestPct)}%` : '--'
      const sessStr = sessPct !== null ? `${Math.round(sessPct)}%` : '--'
      const cacheRatio =
        latestPct !== null && sessPct !== null
          ? `${latestStr}/${sessStr}`
          : latestPct !== null || sessPct !== null
            ? `${Math.round((latestPct ?? sessPct)!)}%`
            : '--'
      const sessionTotalTok = active.ratios.totalRead + active.ratios.totalWrite
      const tokStr = formatCompactTokens(sessionTotalTok)
      const cacheState = !hasStepTime || isStale ? '' : isCold ? 'Cold' : isWarn ? 'Expiring' : 'Fresh'

      await this.pushStatusItem('capsule-context', {
        visible: true,
        icon: 'gauge',
        text: `${cacheRatio} · C${ctx.compactionCount} · Tok ${tokStr}`,
        tone,
        tooltip: `Cache ${latestStr} / Sess ${sessStr}${cacheState ? ` (${cacheState})` : ''} | Compact ${ctx.compactionCount} | Tok ${tokStr}`,
      })
    }

    // 2. Speed, TTFT & Connection/Retry alert capsule
    if (!this.settings.showStatusPerf) {
      await this.pushStatusItem('capsule-perf', { visible: false })
    } else if (!active) {
      await this.pushStatusItem('capsule-perf', {
        visible: true,
        icon: 'zap',
        text: `-- tok/s · TTFT --`,
        tone: 'neutral',
        tooltip: 'No Speed / TTFT telemetry',
      })
    } else {
      const gen = active.generation
      const tpsStr = gen.tps !== null ? `${Math.round(gen.tps)} tok/s` : '— tok/s'
      const ttftStr = gen.ttft !== null ? `${gen.ttft.toFixed(1)}s` : '—'
      const avgTpsStr = active.avgTps !== null ? `${Math.round(active.avgTps)}/s` : '—'
      const decTpsStr = gen.decodeTps !== null ? `${Math.round(gen.decodeTps)}/s` : '—'
      const streamStr = gen.streaming !== null ? `${gen.streaming.toFixed(1)}s` : '—'
      const durStr = gen.duration !== null ? `${gen.duration.toFixed(1)}s` : '—'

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
        const diag = err.raw ? err.raw.slice(0, 72) : `Avg ${avgTpsStr} · TTFT ${ttftStr}`
        await this.pushStatusItem('capsule-perf', {
          visible: true,
          icon: err.kind === 'network_error' ? 'warning' : 'zap',
          text: `${label}${retryTag}${gen.tps !== null ? ` · ${tpsStr}` : ''}`,
          tone: 'danger',
          tooltip: `${label}${err.retryCount > 0 ? ` (Retry ×${err.retryCount})` : ''} | ${diag}`,
        })
      } else if (isMultiRetry && err) {
        await this.pushStatusItem('capsule-perf', {
          visible: true,
          icon: 'zap',
          text: `Retry ×${err.retryCount}${gen.tps !== null ? ` · ${tpsStr}` : ''}`,
          tone: 'warning',
          tooltip: `Retrying ×${err.retryCount} | Avg ${avgTpsStr} · TTFT ${ttftStr} · Total ${durStr}`,
        })
      } else if (isSlowWait) {
        await this.pushStatusItem('capsule-perf', {
          visible: true,
          icon: 'zap',
          text: `Wait ${waitSec}s${gen.tps !== null ? ` · ${tpsStr}` : ''}`,
          tone: 'warning',
          tooltip: `Waiting ${waitSec}s | Avg ${avgTpsStr} · Decode ${decTpsStr} | TTFT ${ttftStr}`,
        })
      } else {
        await this.pushStatusItem('capsule-perf', {
          visible: true,
          icon: 'zap',
          text: `${tpsStr} · TTFT ${ttftStr}`,
          tone: 'neutral',
          tooltip: `Avg ${avgTpsStr} · Decode ${decTpsStr} | TTFT ${ttftStr} · Stream ${streamStr} · Total ${durStr}`,
        })
      }
    }

    // 3. Today's usage capsule
    if (!this.settings.showStatusDaily) {
      await this.pushStatusItem('capsule-daily', { visible: false })
    } else {
      const todayBucket: UsageBucket = computeTodayTotal(state.usage)
      const todayIn = todayBucket.uncached + todayBucket.cacheRead + todayBucket.cacheWrite
      const todayTotal = todayIn + todayBucket.output
      const todayCache = todayIn > 0 ? Math.round((todayBucket.cacheRead / todayIn) * 100) : null
      const dailyTooltip =
        todayBucket.requests <= 0
          ? '0 req(s) today'
          : `${todayBucket.requests.toLocaleString('en-US')} req(s) | Uncached ${formatCompactTokens(todayBucket.uncached)} · Cache ${formatCompactTokens(todayBucket.cacheRead)} · Output ${formatCompactTokens(todayBucket.output)}`
      await this.pushStatusItem('capsule-daily', {
        visible: true,
        icon: 'bar-chart-3',
        text: `Today ${formatCompactTokens(todayTotal)}${todayCache !== null ? ` · C:${todayCache}%` : ''}`,
        tone: 'neutral',
        tooltip: dailyTooltip,
      })
    }
  }

  private async pushStatusItem(
    id: string,
    patch: { text?: string; icon?: 'gauge' | 'zap' | 'bar-chart-3'; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; tooltip?: string; visible?: boolean },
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

let activeService: CapsuleWorkerService | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const service = new CapsuleWorkerService(orca)
  activeService = service
  await service.start()
}

export async function deactivate(): Promise<void> {
  if (activeService) {
    await activeService.stop()
    activeService = null
  }
}
