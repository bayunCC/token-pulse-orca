import { escapeHtml, fmtExact, fmtPct, fmtSec, fmtTokens } from './i18n.js'

// Matches agy-capsule's palette exactly: blue, orange, green, amber, purple, coral
export const PALETTE = ['#388bfd', '#e86a24', '#00b386', '#d4940a', '#a371f7', '#e06c75']

const TIER_LABEL = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max', thinking: 'Thinking',
}
const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i
const PAREN_THINK_RE = /^(.*?)\s*\((thinking)\)$/i
const SLUG_TIER_RE = /^([^\s()]+?)(?:-thinking)?-(off|minimal|low|medium|high|xhigh|extra|max)(?:-thinking)?$/i
const SLUG_THINK_RE = /^([^\s()]+)-(thinking)$/i

export function splitModelName(raw) {
  const trimmed = String(raw || '').trim().replace(/^models\//i, '').trim()
  if (!trimmed) return { key: 'unknown', family: 'Unknown model', tier: '', isDisplay: false }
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
  return {
    key: family.toLowerCase().replace(/[\s._-]+/g, '-'),
    family,
    tier,
    isDisplay: /\s|[A-Z]/.test(family),
  }
}

export const pad2 = n => String(n).padStart(2, '0')
export const toDate = day => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))))
export const toDay = date => `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
export const addDays = (day, count) => {
  const d = toDate(day)
  d.setUTCDate(d.getUTCDate() + count)
  return toDay(d)
}
export const weekStart = day => addDays(day, -((toDate(day).getUTCDay() + 6) % 7))
export const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

const addMonths = (month, count) => {
  const d = toDate(month + '-01')
  d.setUTCMonth(d.getUTCMonth() + count)
  return toDay(d).slice(0, 7)
}
const monthEnd = month => addDays(addMonths(month, 1) + '-01', -1)

export function bucketTotals(b = {}) {
  const uncached = b.uncached || 0
  const cacheRead = b.cacheRead || 0
  const cacheWrite = b.cacheWrite || 0
  const output = b.output || 0
  const totalIn = uncached + cacheRead + cacheWrite
  const total = totalIn + output
  return {
    requests: b.requests || 0,
    uncached,
    cacheRead,
    cacheWrite,
    output,
    thinking: b.thinking || 0,
    reply: b.reply || 0,
    totalIn,
    total,
    cachePct: totalIn > 0 ? (cacheRead / totalIn) * 100 : null,
    rwRatio: output > 0 ? totalIn / output : null,
    avgTtft: (b.ttftCount || 0) > 0 ? b.ttftSum / b.ttftCount : null,
    avgTps: (b.speedDurationSum || 0) > 0 ? b.speedOutputSum / b.speedDurationSum : null,
  }
}

export function computeUsageSummaryCards(usage = {}, today = localToday()) {
  const wk = weekStart(today)
  const mo = today.slice(0, 7)
  const empty = () => ({
    requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0,
    thinking: 0, reply: 0, ttftSum: 0, ttftCount: 0, speedOutputSum: 0, speedDurationSum: 0,
  })
  const acc = { today: empty(), week: empty(), month: empty(), all: empty() }
  const merge = (t, s) => {
    for (const k of Object.keys(t)) t[k] += s[k] || 0
  }
  let since = ''
  if (usage.undated) merge(acc.all, usage.undated)
  for (const day of usage.days || []) {
    merge(acc.all, day)
    since ||= day.date
    if (day.date > today) continue
    if (day.date === today) merge(acc.today, day)
    if (day.date >= wk) merge(acc.week, day)
    if (day.date.slice(0, 7) === mo) merge(acc.month, day)
  }
  return {
    today: bucketTotals(acc.today),
    week: bucketTotals(acc.week),
    month: bucketTotals(acc.month),
    all: bucketTotals(acc.all),
    since,
  }
}

function breakdownGroup(bucket, t) {
  const rows = [
    { label: t.uncachedIn, value: fmtExact(bucket.uncached) },
    { label: t.cacheRead, value: fmtExact(bucket.cacheRead) },
  ]
  if (bucket.cacheWrite > 0) rows.push({ label: t.cacheWrite, value: fmtExact(bucket.cacheWrite) })
  rows.push({ label: t.output, value: fmtExact(bucket.output) })
  if (bucket.cachePct !== null) rows.push({ label: t.cachePct, value: fmtPct(bucket.cachePct, 1) })
  return rows
}

export function renderTooltipHtml(spec) {
  if (!spec) return ''
  const chunks = []
  if (spec.prose && !spec.title && !spec.meta && !spec.total && !spec.groups?.length && !spec.notes?.length) {
    return `<div class="usage-tip-prose">${escapeHtml(spec.prose)}</div>`
  }
  if (spec.title || spec.meta) {
    chunks.push(
      `<div class="usage-tip-head">`
      + (spec.title ? `<span class="usage-tip-title">${escapeHtml(spec.title)}</span>` : '')
      + (spec.meta ? `<span class="usage-tip-meta">${escapeHtml(spec.meta)}</span>` : '')
      + `</div>`,
    )
  }
  if (spec.total) chunks.push(`<div class="usage-tip-total">${escapeHtml(spec.total)}</div>`)
  if (spec.prose) chunks.push(`<div class="usage-tip-prose">${escapeHtml(spec.prose)}</div>`)
  for (const group of spec.groups || []) {
    if (!group?.length) continue
    chunks.push(
      `<div class="usage-tip-rows">${group.map(row => `
        <div class="usage-tip-row">
          <span class="usage-tip-k">${row.color ? `<i class="usage-tip-dot" style="background:${escapeHtml(row.color)}"></i>` : ''}${escapeHtml(row.label)}</span>
          <span class="usage-tip-v">${escapeHtml(row.value)}</span>
        </div>
      `).join('')}</div>`,
    )
  }
  for (const note of spec.notes || []) {
    chunks.push(`<div class="usage-tip-foot">${escapeHtml(note)}</div>`)
  }
  return chunks.join('')
}

export function buildHeatmapHtml(usage, { scale = 'day', weeks = 53, t, lang, registerTip }) {
  const today = localToday()
  const byDate = new Map((usage.days || []).map(d => [d.date, d]))
  const first = addDays(weekStart(today), -7 * (weeks - 1))
  const cols = []
  let maxTok = 0
  let lastLabeledCol = -10

  for (let w = 0; w < weeks; w++) {
    const from = addDays(first, w * 7)
    const days = Array.from({ length: 7 }, (_, i) => {
      const date = addDays(from, i)
      const b = byDate.get(date)
      return { from: date, to: date, future: date > today, ...bucketTotals(b) }
    })
    const cells = scale === 'week'
      ? [days.reduce((acc, d) => {
          acc.requests += d.requests
          acc.uncached += d.uncached
          acc.cacheRead += d.cacheRead
          acc.cacheWrite += d.cacheWrite
          acc.output += d.output
          acc.totalIn += d.totalIn
          acc.total += d.total
          acc.cachePct = acc.totalIn > 0 ? (acc.cacheRead / acc.totalIn) * 100 : null
          return acc
        }, { from, to: addDays(from, 6), future: false, requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalIn: 0, total: 0, cachePct: null })]
      : days
    for (const c of cells) maxTok = Math.max(maxTok, c.total)

    let month = ''
    if (w > 0 && from.slice(0, 7) !== addDays(from, -7).slice(0, 7)) {
      if (w - lastLabeledCol >= 3) {
        month = from.slice(0, 7)
        lastLabeledCol = w
      }
    }
    cols.push({ month, cells })
  }

  const heatLevel = val => (val > 0 && maxTok > 0 ? Math.max(1, Math.ceil(Math.sqrt(val / maxTok) * 4)) : 0)
  const monthFmt = new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' })

  return `
    <div class="usage-heat" data-scale="${scale}">
      ${cols.map(col => `
        <div class="usage-heat-col">
          ${col.month ? `<span class="usage-heat-month">${escapeHtml(monthFmt.format(toDate(col.month + '-01')))}</span>` : ''}
          ${col.cells.map(c => {
            if (c.future) return '<i class="usage-cell" data-future></i>'
            const span = c.from === c.to ? c.from : `${c.from} – ${c.to}`
            const tipId = registerTip(c.total > 0
              ? {
                  title: span,
                  meta: t.requests.replace('{n}', fmtExact(c.requests)),
                  total: `${fmtExact(c.total)} tokens`,
                  groups: [breakdownGroup(c, t)],
                }
              : { prose: `${span} · 0 tokens` })
            return `<i class="usage-cell" data-level="${heatLevel(c.total)}" data-tip="${tipId}"></i>`
          }).join('')}
        </div>
      `).join('')}
    </div>
  `
}

export function buildModelRankingAndChart(usage, { period = 'day', shift = 0, t, registerTip }) {
  const today = localToday()
  const count = period === 'day' ? 14 : 12
  const days = (usage.days || []).filter(d => d.date <= today)

  const famAll = new Map()
  const famDisplay = new Map()
  for (const day of days) {
    for (const m of day.models || []) {
      const parsed = splitModelName(m.name)
      const tok = m.uncached + m.cacheRead + m.cacheWrite + m.output
      famAll.set(parsed.key, (famAll.get(parsed.key) || 0) + tok)
      const prev = famDisplay.get(parsed.key)
      if (!prev || (parsed.isDisplay && !prev.isDisplay)) {
        famDisplay.set(parsed.key, { name: parsed.family, isDisplay: parsed.isDisplay })
      }
    }
  }

  const rankedKeys = [...famAll.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const slotOf = new Map(rankedKeys.map((k, idx) => [k, Math.min(idx, PALETTE.length)]))
  const series = [...PALETTE, 'rgba(142, 142, 147, 0.55)'].map((color, idx) => {
    const key = idx < PALETTE.length ? rankedKeys[idx] : null
    return {
      key,
      name: key === null ? t.otherModels : key === undefined ? undefined : famDisplay.get(key)?.name || t.unknownModel,
      color,
      requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0,
      thinking: 0, reply: 0, ttftSum: 0, ttftCount: 0, speedOutputSum: 0, speedDurationSum: 0,
      tiers: new Map(),
      families: new Map(),
    }
  })

  const spans = []
  if (period === 'month') {
    const last = addMonths(today.slice(0, 7), count * Math.min(0, shift))
    for (let i = 0; i < count; i++) {
      const mo = addMonths(last, i - count + 1)
      spans.push({ from: mo + '-01', to: monthEnd(mo), name: mo, label: String(Number(mo.slice(5))) })
    }
  } else {
    const step = period === 'week' ? 7 : 1
    const base = period === 'week' ? weekStart(today) : today
    const last = addDays(base, step * count * Math.min(0, shift))
    for (let i = 0; i < count; i++) {
      const from = addDays(last, step * (i - count + 1))
      const to = addDays(from, step - 1)
      const label = period === 'week' ? `${Number(from.slice(5, 7))}/${Number(from.slice(8))}` : String(Number(from.slice(8)))
      spans.push({ from, to, name: from === to ? from : `${from} – ${to}`, label })
    }
  }

  const bars = spans.map(s => ({ ...s, total: 0, requests: 0, parts: series.map(() => 0) }))
  const pageBucket = { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, reply: 0, ttftSum: 0, ttftCount: 0, speedOutputSum: 0, speedDurationSum: 0 }

  for (const day of days) {
    const bar = bars.find(s => s.from <= day.date && day.date <= s.to)
    if (!bar) continue
    for (const m of day.models || []) {
      const parsed = splitModelName(m.name)
      const slot = slotOf.get(parsed.key)
      const tok = m.uncached + m.cacheRead + m.cacheWrite + m.output
      bar.parts[slot] += tok
      bar.total += tok
      bar.requests += m.requests || 0

      pageBucket.requests += m.requests || 0
      pageBucket.uncached += m.uncached || 0
      pageBucket.cacheRead += m.cacheRead || 0
      pageBucket.cacheWrite += m.cacheWrite || 0
      pageBucket.output += m.output || 0
      pageBucket.ttftSum += m.ttftSum || 0
      pageBucket.ttftCount += m.ttftCount || 0
      pageBucket.speedOutputSum += m.speedOutputSum || 0
      pageBucket.speedDurationSum += m.speedDurationSum || 0

      const entry = series[slot]
      entry.requests += m.requests || 0
      entry.uncached += m.uncached || 0
      entry.cacheRead += m.cacheRead || 0
      entry.cacheWrite += m.cacheWrite || 0
      entry.output += m.output || 0
      entry.thinking += m.thinking || 0
      entry.reply += m.reply || 0
      entry.ttftSum += m.ttftSum || 0
      entry.ttftCount += m.ttftCount || 0
      entry.speedOutputSum += m.speedOutputSum || 0
      entry.speedDurationSum += m.speedDurationSum || 0

      if (slot < PALETTE.length) {
        const tierKey = parsed.tier || ''
        const tb = entry.tiers.get(tierKey) || { label: tierKey || t.defaultTier, total: 0, requests: 0 }
        tb.total += tok
        tb.requests += m.requests || 0
        entry.tiers.set(tierKey, tb)
      } else {
        const famName = famDisplay.get(parsed.key)?.name || t.unknownModel
        const fb = entry.families.get(parsed.key) || { label: famName, total: 0, requests: 0 }
        fb.total += tok
        fb.requests += m.requests || 0
        entry.families.set(parsed.key, fb)
      }
    }
  }

  const maxBar = Math.max(0, ...bars.map(b => b.total))
  const stride = period === 'week' ? 2 : 1
  const barsHtml = `
    <div class="usage-bars">
      ${bars.map((item, idx) => {
        const weight = maxBar > 0 ? Math.round((item.total / maxBar) * 1000) : 0
        const tipId = registerTip(item.total > 0
          ? {
              title: item.name,
              meta: t.requests.replace('{n}', fmtExact(item.requests)),
              total: `${fmtExact(item.total)} tokens`,
              groups: [
                item.parts
                  .map((tokens, slot) => (tokens > 0
                    ? { label: series[slot].name || t.unknownModel, value: fmtExact(tokens), color: series[slot].color }
                    : null))
                  .filter(Boolean),
              ],
            }
          : { prose: `${item.name} · 0 tokens` })
        const segs = item.total > 0
          ? `<span class="usage-bar-stack" style="flex:${weight} 0 0">${item.parts.map((tok, slot) => (tok > 0 ? `<i style="flex:${Math.max(1, Math.round((tok / item.total) * 1000))} 0 0;background:${series[slot].color}"></i>` : '')).join('')}</span>`
          : ''
        const showLabel = (bars.length - 1 - idx) % stride === 0
        return `<div class="usage-bar" data-tip="${tipId}"><span style="flex:${1000 - weight} 0 0"></span>${segs}${showLabel ? `<span class="usage-bar-x">${escapeHtml(item.label)}</span>` : ''}</div>`
      }).join('')}
    </div>
  `

  const pageTotals = bucketTotals(pageBucket)
  const models = series
    .map(s => ({ ...s, ...bucketTotals(s) }))
    .filter(s => s.total > 0)
    .sort((a, b) => (a.key === null) - (b.key === null) || b.total - a.total)

  const modelsHtml = models.length
    ? `<div class="usage-models">${models.map(entry => {
        const sharePct = pageTotals.total > 0 ? Math.round((entry.total / pageTotals.total) * 100) : 0
        const groups = [breakdownGroup(entry, t)]
        const extraRows = []
        if (entry.rwRatio !== null) extraRows.push({ label: 'R : W', value: `${entry.rwRatio.toFixed(1)} : 1` })
        if (entry.avgTps !== null) extraRows.push({ label: t.avgSpeed, value: `${entry.avgTps.toFixed(1)} tok/s` })
        if (entry.avgTtft !== null) extraRows.push({ label: t.avgTtft, value: fmtSec(entry.avgTtft) })
        if (extraRows.length) groups.push(extraRows)

        const subList = entry.key === null ? [...entry.families.values()] : [...entry.tiers.values()].filter(x => x.label !== t.defaultTier || entry.tiers.size > 1)
        if (subList.length) {
          groups.push(subList.sort((a, b) => b.total - a.total).map(sub => ({
            label: sub.label,
            value: `${fmtTokens(sub.total)} (${Math.round((sub.total / entry.total) * 100)}%) · ${sub.requests}r`,
          })))
        }

        const tipId = registerTip({
          title: entry.name,
          meta: t.requests.replace('{n}', fmtExact(entry.requests)),
          total: `${fmtExact(entry.total)} tokens (${sharePct}%)`,
          groups,
        })
        return `
          <div class="usage-model" data-tip="${tipId}">
            <span class="usage-dot" style="background:${entry.color}"></span>
            <span class="usage-model-name">${escapeHtml(entry.name)}</span>
            <span class="usage-model-share mono">${sharePct}%</span>
            <span class="usage-model-tokens mono">${fmtTokens(entry.total)}</span>
          </div>
        `
      }).join('')}</div>`
    : `<div class="empty-note">${escapeHtml(t.noUsage)}</div>`

  const [first, last] = [spans[0], spans[spans.length - 1]]
  const [start, end] = period === 'month' ? [first.name, last.name] : [first.from, last.to]
  const rangeLabel = period === 'month' && start.slice(0, 4) === end.slice(0, 4) && start.endsWith('-01') && end.endsWith('-12')
    ? start.slice(0, 4)
    : `${start} – ${end.slice(0, 4) === start.slice(0, 4) ? end.slice(5) : end}`

  const canOlder = days.length > 0 && first.from > days[0].date
  const canNewer = period === 'month' ? last.name < today.slice(0, 7) : period === 'week' ? last.from < weekStart(today) : last.to < today

  return {
    barsHtml,
    modelsHtml,
    rangeLabel,
    pageTotals,
    canOlder,
    canNewer,
  }
}
