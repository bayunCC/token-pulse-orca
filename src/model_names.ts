export const MODEL_PALETTE = [
  '#3b82f6',
  '#f97316',
  '#10b981',
  '#eab308',
  '#a855f7',
  '#ef4444',
  '#06b6d4',
  '#ec4899',
] as const

const TIER_LABEL: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  extra: 'Extra',
  max: 'Max',
  thinking: 'Thinking',
}

const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i
const PAREN_THINK_RE = /^(.*?)\s*\((thinking)\)$/i
const SLUG_TIER_RE = /^([^\s()]+?)(?:-thinking)?-(off|minimal|low|medium|high|xhigh|extra|max)(?:-thinking)?$/i
const SLUG_THINK_RE = /^([^\s()]+)-(thinking)$/i

export type SplitModelName = {
  key: string
  family: string
  tier: string
  isDisplay: boolean
}

export function splitModelName(raw: string | null | undefined): SplitModelName {
  const trimmed = String(raw || '').trim().replace(/^models\//i, '').trim()
  if (!trimmed) {
    return { key: 'unknown', family: 'Unknown model', tier: '', isDisplay: false }
  }
  let family = trimmed
  let tier = ''
  let match = PAREN_TIER_RE.exec(trimmed) || PAREN_THINK_RE.exec(trimmed)
  if (match && match[1].trim()) {
    family = match[1].trim()
    tier = TIER_LABEL[match[2].toLowerCase()] || match[2]
  } else if (!/\s/.test(trimmed)) {
    match = SLUG_TIER_RE.exec(trimmed) || SLUG_THINK_RE.exec(trimmed)
    if (match && match[1].length >= 2) {
      family = match[1]
      tier = TIER_LABEL[match[2].toLowerCase()] || match[2]
    }
  }
  const key = family.toLowerCase().replace(/[\s._-]+/g, '-')
  const isDisplay = /\s|[A-Z]/.test(family)
  return { key, family, tier, isDisplay }
}

export function formatCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  const n = Math.max(0, Number(value))
  if (n < 1000) return String(Math.round(n))
  const k = Math.round(n / 100) / 10
  if (k < 100) return k.toFixed(1) + 'K'
  const kInt = Math.round(n / 1000)
  if (kInt < 1000) return kInt + 'K'
  const m = Math.round(n / 100000) / 10
  if (m < 1000) return (m >= 100 ? Math.round(n / 1000000) : m.toFixed(1)) + 'M'
  const b = Math.round(n / 100000000) / 10
  return b.toFixed(1) + 'B'
}

export function localDay(epochMs = Date.now()): string {
  const date = new Date(epochMs)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
