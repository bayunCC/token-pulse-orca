import type { JsonValue } from 'orca'
import type {
  ContextToneMode,
  StatusBarItemPatch,
  StatusElementMeta,
  StatusGroupId,
  StatusPresetMeta,
  StatusSeparator,
} from './status_elements.ts'

export type ProviderKind = 'antigravity-orca' | 'antigravity-ide' | 'codex' | 'claude'
export type SourceFilter = 'all' | 'orca' | 'antigravity' | 'codex' | 'claude'

export type PulseSettings = {
  language: 'auto' | 'zh-CN' | 'en'
  showStatusContext: boolean
  showStatusPerf: boolean
  showStatusDaily: boolean
  statusContextElements: string
  statusPerfElements: string
  statusDailyElements: string
  statusSeparator: StatusSeparator
  contextToneMode: ContextToneMode
  includeAgyOrca: boolean
  includeAgyIde: boolean
  includeCodex: boolean
  includeClaude: boolean
  keepDeletedHistory: boolean
  contextWarnPct: number
  contextCriticalPct: number
  cacheWarnMin: number
  cacheColdMin: number
  pollIntervalSec: number
}

export type RequestErrorSummary = {
  kind:
    | 'none'
    | 'canceled'
    | 'context_overflow'
    | 'quota_exhausted'
    | 'rate_limited'
    | 'request_timeout'
    | 'network_error'
    | 'auth_error'
    | 'service_unavailable'
    | 'unknown'
  retryAfter: string
  retryCount: number
  raw: string
}

export type GenerationMetrics = {
  requestIndex: number | null
  ttft: number | null
  streaming: number | null
  duration: number | null
  output: number | null
  reply: number | null
  thinking: number | null
  tps: number | null
  decodeTps: number | null
}

export type RecentRequestPoint = {
  index: number
  at: number | null
  model: string
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
  reply: number | null
  thinking: number | null
  contextTokens: number
  cacheHitPct: number | null
  ttft: number | null
  streaming: number | null
  duration: number | null
  tps: number | null
  errorKind: RequestErrorSummary['kind']
}

export type TurnMetricsSummary = {
  state: 'running' | 'queued' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  startedAtMs: number | null
  endedAtMs: number | null
  duration: number | null
  requestCount: number | null
  read: number | null
  cachedRead: number | null
  uncachedRead: number | null
  write: number | null
  thinking: number | null
  waits: number[]
  waitingSinceMs: number | null
}

export type ReadWriteRatios = {
  totalRead: number
  totalWrite: number
  uncachedRead: number
  cacheRead: number
  cacheWrite: number
  replyTokens: number
  thinkingTokens: number
  readSharePct: number | null
  writeSharePct: number | null
  readToWriteRatio: number | null
  uncachedReadSharePct: number | null
  uncachedWriteSharePct: number | null
  uncachedToWriteRatio: number | null
  replySharePct: number | null
  thinkingSharePct: number | null
  sessionCacheHitPct: number | null
  latestCacheHitPct: number | null
}

export type ContextBreakdown = {
  contextTokens: number
  maxContextTokens: number
  usedPct: number | null
  remainingTokens: number | null
  cachedIn: number
  uncachedIn: number
  turn0Tokens: number
  readTokens: number
  totalOutputTokens: number
  totalThinkingTokens: number
  compactionCount: number
  turn0PctOfLimit: number | null
  readPctOfLimit: number | null
  thinkPctOfLimit: number | null
  writePctOfLimit: number | null
  turn0PctOfUsed: number | null
  readPctOfUsed: number | null
  thinkPctOfUsed: number | null
  writePctOfUsed: number | null
}

export type SessionSummaryItem = {
  id: string
  nativeId: string
  provider: ProviderKind
  title: string
  workspaceId: string | null
  workspaceName: string | null
  branch: string | null
  model: string
  updatedAt: number
  contextTokens: number
  maxContextTokens: number
  totalTokens: number
  cacheHitPct: number | null
  tps: number | null
  ttft: number | null
  isOpenTab: boolean
  isActiveWorkspace: boolean
}

export type ActiveSessionSnapshot = {
  id: string
  nativeId: string
  provider: ProviderKind
  title: string
  workspaceId: string | null
  workspaceName: string | null
  branch: string | null
  model: string
  updatedAt: number
  lastStepEpochMs: number
  cacheMissCount: number
  context: ContextBreakdown
  ratios: ReadWriteRatios
  generation: GenerationMetrics
  avgTps: number | null
  tpsStdDev: number | null
  avgTtft: number | null
  minTtft: number | null
  maxTtft: number | null
  measuredSpeedRequests: number
  measuredTtftRequests: number
  turnMetrics: TurnMetricsSummary | null
  requestError: RequestErrorSummary
  recentRequests: RecentRequestPoint[]
}

export type UsageBucket = {
  requests: number
  uncached: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
  reply: number
  ttftSum: number
  ttftCount: number
  speedOutputSum: number
  speedDurationSum: number
}

export type DailyModelUsage = UsageBucket & {
  name: string
  provider: ProviderKind
}

export type DailyUsageRow = UsageBucket & {
  date: string
  models: DailyModelUsage[]
}

export type UsageSummaryPayload = {
  sourceFilter: SourceFilter
  generatedAt: number
  unreadFiles: number
  scannedFiles: number
  days: DailyUsageRow[]
  undated: UsageBucket
}

export type PulseDashboardState = {
  locale: 'zh-CN' | 'en'
  focusedWorkspace: {
    workspaceId: string | null
    displayName: string | null
    branch: string | null
  }
  pinnedSessionId: string | null
  resolvedSessionId: string | null
  activeSession: ActiveSessionSnapshot | null
  sessions: SessionSummaryItem[]
  usage: UsageSummaryPayload
  settings: PulseSettings
  statusBar: {
    previews: StatusBarItemPatch[]
    catalog: Record<StatusGroupId, StatusElementMeta[]>
    presets: Record<StatusGroupId, StatusPresetMeta[]>
  }
  lastScanMs: number
}

declare module 'orca' {
  interface PluginRequests {
    'telemetry.getState': {
      input: { sourceFilter?: SourceFilter } | undefined
      output: PulseDashboardState
    }
    'telemetry.refresh': {
      input: { forceRescan?: boolean; sourceFilter?: SourceFilter } | undefined
      output: PulseDashboardState
    }
    'telemetry.selectSession': {
      input: { sessionId: string | null; sourceFilter?: SourceFilter }
      output: PulseDashboardState
    }
    'telemetry.updateSetting': {
      input: { key: keyof PulseSettings; value: JsonValue; sourceFilter?: SourceFilter }
      output: PulseDashboardState
    }
    'telemetry.exportUsage': {
      input: { format: 'json' | 'csv'; sourceFilter?: SourceFilter }
      output: { filename: string; mimeType: string; data: string }
    }
  }

  interface PluginPanelEvents {
    'telemetry.updated': PulseDashboardState
  }
}
