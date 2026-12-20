import { localDay } from './model_names.ts'
import type { UsageRequestRecord } from './pb.ts'
import type {
  DailyModelUsage,
  DailyUsageRow,
  ProviderKind,
  SourceFilter,
  UsageBucket,
  UsageSummaryPayload,
} from './protocol.ts'
import { getFileStamp, readSourceUsageRecords, type DiscoveredSourceFile } from './sources.ts'

const RECENT_WRITE_MS = 60_000

export function emptyBucket(): UsageBucket {
  return {
    requests: 0,
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
    reply: 0,
    ttftSum: 0,
    ttftCount: 0,
    speedOutputSum: 0,
    speedDurationSum: 0,
  }
}

function addRecordToBucket(bucket: UsageBucket, rec: SerializedRequest): void {
  bucket.requests++
  bucket.uncached += rec.uncached
  bucket.cacheRead += rec.cacheRead
  bucket.cacheWrite += rec.cacheWrite
  bucket.output += rec.output
  bucket.thinking += rec.thinking
  bucket.reply += rec.reply
  if (rec.ttft !== null && Number.isFinite(rec.ttft) && rec.ttft >= 0) {
    bucket.ttftSum += rec.ttft
    bucket.ttftCount++
  }
  if (rec.output > 0 && rec.duration !== null && Number.isFinite(rec.duration) && rec.duration > 0) {
    bucket.speedOutputSum += rec.output
    bucket.speedDurationSum += rec.duration
  }
}

function mergeBucketInto(target: UsageBucket, src: UsageBucket): void {
  target.requests += src.requests
  target.uncached += src.uncached
  target.cacheRead += src.cacheRead
  target.cacheWrite += src.cacheWrite
  target.output += src.output
  target.thinking += src.thinking
  target.reply += src.reply
  target.ttftSum += src.ttftSum
  target.ttftCount += src.ttftCount
  target.speedOutputSum += src.speedOutputSum
  target.speedDurationSum += src.speedDurationSum
}

export type SerializedRequest = {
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
  sourceKey: string
}

export type StoredLedgerEntry = {
  sourceKey: string
  stampKey: string
  provider: ProviderKind
  records: SerializedRequest[]
}

export type PersistedLedger = {
  version: 1
  entries: Record<string, StoredLedgerEntry>
}

const requestTokenScore = (r: SerializedRequest) => r.uncached + r.cacheRead + r.cacheWrite + r.output

function preferRequest(candidate: SerializedRequest, known: SerializedRequest): boolean {
  const diff = requestTokenScore(candidate) - requestTokenScore(known)
  if (diff !== 0) return diff > 0
  const candDated = candidate.at !== null
  const knownDated = known.at !== null
  if (candDated !== knownDated) return candDated
  if (candDated && candidate.at !== known.at) return candidate.at! < known.at!
  if (Boolean(candidate.model) !== Boolean(known.model)) return Boolean(candidate.model)
  if (candidate.model !== known.model) return candidate.model < known.model
  return candidate.sourceKey < known.sourceKey
}

export function matchesSourceFilter(provider: ProviderKind, filter: SourceFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'orca') return provider !== 'antigravity-ide'
  if (filter === 'antigravity') return provider === 'antigravity-orca' || provider === 'antigravity-ide'
  return provider === filter
}

export class UsageLedgerStore {
  private entries = new Map<string, StoredLedgerEntry>()
  private dirty = false
  private lastUnread = 0

  hydrate(raw: unknown): void {
    this.entries.clear()
    if (!raw || typeof raw !== 'object') return
    const obj = raw as { version?: unknown; entries?: unknown }
    if (obj.version !== 1 || !obj.entries || typeof obj.entries !== 'object') return
    for (const [key, val] of Object.entries(obj.entries as Record<string, StoredLedgerEntry>)) {
      if (!val || !Array.isArray(val.records)) continue
      this.entries.set(key, {
        sourceKey: val.sourceKey || key,
        stampKey: val.stampKey || '',
        provider: val.provider,
        records: val.records,
      })
    }
  }

  serialize(): PersistedLedger {
    const entries: Record<string, StoredLedgerEntry> = {}
    for (const [k, v] of this.entries.entries()) {
      entries[k] = v
    }
    return { version: 1, entries }
  }

  clear(): void {
    this.entries.clear()
    this.dirty = true
  }

  isDirty(): boolean {
    return this.dirty
  }

  markClean(): void {
    this.dirty = false
  }

  async scanFiles(
    files: DiscoveredSourceFile[],
    options: {
      activeNativeIds?: Set<string>
      keepDeletedHistory: boolean
      forceRescan?: boolean
      pruneDisabledProviders?: Set<ProviderKind>
      now?: () => number
    },
  ): Promise<{ scannedFiles: number; unreadFiles: number; changed: boolean }> {
    const now = options.now ?? Date.now
    const activeIds = options.activeNativeIds ?? new Set<string>()
    const present = new Set<string>()
    let changed = false
    let unreadFiles = 0
    let count = 0

    for (const file of files) {
      present.add(file.sourceKey)
      const isSqlite = file.provider === 'antigravity-orca' || file.provider === 'antigravity-ide'
      const before = getFileStamp(file.path, isSqlite)
      if (!before) continue

      const existing = this.entries.get(file.sourceKey)
      if (!options.forceRescan && existing && existing.stampKey === before.key) {
        if (++count % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        continue
      }

      const recentlyModified = now() - before.mtimeMs < RECENT_WRITE_MS
      const immutable = isSqlite && !before.hasWal && !activeIds.has(file.nativeId) && !recentlyModified

      try {
        const records = readSourceUsageRecords(file, { immutable })
        const after = getFileStamp(file.path, isSqlite)
        if (!after || after.key !== before.key) {
          unreadFiles++
        } else {
          this.entries.set(file.sourceKey, {
            sourceKey: file.sourceKey,
            stampKey: before.key,
            provider: file.provider,
            records: records.map((r: UsageRequestRecord) => ({
              id: r.id,
              at: r.at,
              model: r.model,
              provider: r.provider,
              uncached: r.uncached,
              cacheRead: r.cacheRead,
              cacheWrite: r.cacheWrite,
              output: r.output,
              thinking: r.thinking,
              reply: r.reply,
              ttft: r.ttft,
              duration: r.duration,
              sourceKey: file.sourceKey,
            })),
          })
          changed = true
          this.dirty = true
        }
      } catch {
        unreadFiles++
      }

      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    if (!options.keepDeletedHistory || options.pruneDisabledProviders?.size) {
      for (const [key, entry] of [...this.entries.entries()]) {
        const dropMissing = !options.keepDeletedHistory && !present.has(key)
        const dropDisabled = Boolean(options.pruneDisabledProviders?.has(entry.provider))
        if (dropMissing || dropDisabled) {
          this.entries.delete(key)
          changed = true
          this.dirty = true
        }
      }
    }

    this.lastUnread = unreadFiles
    return { scannedFiles: files.length, unreadFiles, changed }
  }

  summarize(sourceFilter: SourceFilter = 'all'): UsageSummaryPayload {
    const deduped = new Map<string, SerializedRequest>()
    const anonymous: SerializedRequest[] = []

    for (const entry of this.entries.values()) {
      if (!matchesSourceFilter(entry.provider, sourceFilter)) continue
      for (const rec of entry.records) {
        if (!rec.id) {
          anonymous.push(rec)
          continue
        }
        const existing = deduped.get(rec.id)
        if (!existing || preferRequest(rec, existing)) {
          deduped.set(rec.id, rec)
        }
      }
    }

    const days = new Map<string, { total: UsageBucket; models: Map<string, DailyModelUsage> }>()
    const undated = emptyBucket()

    const countRecord = (rec: SerializedRequest) => {
      if (rec.at === null) {
        addRecordToBucket(undated, rec)
        return
      }
      const date = localDay(rec.at)
      let day = days.get(date)
      if (!day) {
        day = { total: emptyBucket(), models: new Map() }
        days.set(date, day)
      }
      addRecordToBucket(day.total, rec)

      const modelName = rec.model || 'Unknown model'
      const providerGroup = rec.provider.startsWith('antigravity') ? 'antigravity-orca' : rec.provider
      const modelKey = `${providerGroup}\u0000${modelName}`
      let modelBucket = day.models.get(modelKey)
      if (!modelBucket) {
        modelBucket = { ...emptyBucket(), name: modelName, provider: rec.provider }
        day.models.set(modelKey, modelBucket)
      }
      addRecordToBucket(modelBucket, rec)
    }

    for (const rec of deduped.values()) countRecord(rec)
    for (const rec of anonymous) countRecord(rec)

    const sortedDays: DailyUsageRow[] = [...days.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([date, day]) => ({
        date,
        ...day.total,
        models: [...day.models.values()].sort((a, b) => {
          const totA = a.uncached + a.cacheRead + a.cacheWrite + a.output
          const totB = b.uncached + b.cacheRead + b.cacheWrite + b.output
          return totB - totA || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        }),
      }))

    return {
      sourceFilter,
      generatedAt: Date.now(),
      unreadFiles: this.lastUnread,
      scannedFiles: this.entries.size,
      days: sortedDays,
      undated,
    }
  }
}

export function computeTodayTotal(summary: UsageSummaryPayload, today = localDay()): UsageBucket {
  const bucket = emptyBucket()
  const row = summary.days.find((d) => d.date === today)
  if (row) mergeBucketInto(bucket, row)
  return bucket
}

function localWeekStart(day: string): string {
  const d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))))
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${dd}`
}

export function computePeriodTotals(
  summary: UsageSummaryPayload,
  today = localDay(),
): { today: UsageBucket; week: UsageBucket; month: UsageBucket; all: UsageBucket } {
  const wk = localWeekStart(today)
  const mo = today.slice(0, 7)
  const buckets = {
    today: emptyBucket(),
    week: emptyBucket(),
    month: emptyBucket(),
    all: emptyBucket(),
  }
  if (summary.undated) mergeBucketInto(buckets.all, summary.undated)
  for (const row of summary.days) {
    mergeBucketInto(buckets.all, row)
    if (row.date > today) continue
    if (row.date === today) mergeBucketInto(buckets.today, row)
    if (row.date >= wk) mergeBucketInto(buckets.week, row)
    if (row.date.slice(0, 7) === mo) mergeBucketInto(buckets.month, row)
  }
  return buckets
}
