import {
  bucketTotals,
  buildHeatmapHtml,
  buildModelRankingAndChart,
  computeUsageSummaryCards,
  renderTooltipHtml,
} from './charts.js'
import { escapeHtml, fmtAge, fmtExact, fmtPct, fmtSec, fmtTokens, I18N } from './i18n.js'

const app = document.getElementById('app')
const tooltipEl = document.getElementById('usage-tooltip')

const tipRegistry = new Map()
let tipCounter = 0

function registerTip(spec) {
  const id = String(++tipCounter)
  tipRegistry.set(id, spec)
  return id
}

const ui = {
  tab: 'stats', // 'stats' | 'settings'
  sourceFilter: 'all',
  heatScale: 'day',
  chartPeriod: 'day',
  chartShift: 0,
  langOverride: null,
  state: null,
  activeTipTarget: null,
}

function getLang(state) {
  if (ui.langOverride) return ui.langOverride
  if (state?.settings?.language === 'zh-CN' || state?.settings?.language === 'en') {
    return state.settings.language
  }
  const hostLocale = String(orca?.locale || navigator.language || '').toLowerCase()
  return hostLocale.startsWith('zh') ? 'zh-CN' : 'en'
}

function positionTooltip(target) {
  if (!target || tooltipEl.hidden) return
  const pad = 8
  const rect = target.getBoundingClientRect()
  const tw = tooltipEl.offsetWidth
  const th = tooltipEl.offsetHeight
  let left = Math.max(pad, Math.min(window.innerWidth - tw - pad, rect.left + rect.width / 2 - tw / 2))
  let top = rect.top - th - 6
  if (top < pad) top = Math.min(window.innerHeight - th - pad, rect.bottom + 6)
  tooltipEl.style.left = `${Math.round(left)}px`
  tooltipEl.style.top = `${Math.round(top)}px`
}

function showTooltipFor(target) {
  const tipId = target?.getAttribute('data-tip')
  const spec = tipId ? tipRegistry.get(tipId) : null
  if (!spec) {
    hideTooltip()
    return
  }
  if (ui.activeTipTarget && ui.activeTipTarget !== target) {
    ui.activeTipTarget.removeAttribute('data-tip-active')
  }
  ui.activeTipTarget = target
  target.setAttribute('data-tip-active', '')
  tooltipEl.innerHTML = renderTooltipHtml(spec)
  tooltipEl.hidden = false
  positionTooltip(target)
}

function hideTooltip() {
  if (ui.activeTipTarget) {
    ui.activeTipTarget.removeAttribute('data-tip-active')
    ui.activeTipTarget = null
  }
  tooltipEl.hidden = true
}

function renderCacheStatusIcon(status, color) {
  if (status === 'cold') {
    return `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"><line x1="2.2" y1="2.2" x2="9.8" y2="9.8"/><line x1="9.8" y1="2.2" x2="2.2" y2="9.8"/></svg>`
  }
  if (status === 'warn') {
    return `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="4.8"/><polyline points="6 3.5 6 6 7.8 7.2"/></svg>`
  }
  return `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="2 6.5 4.8 9.2 10 3"/></svg>`
}

function renderContextAndPerfCard(state, t) {
  const s = state.activeSession
  const sessions = state.sessions || []
  const pickerOpts = [
    `<option value="" ${!state.pinnedSessionId ? 'selected' : ''}>${escapeHtml(t.autoFollow)}</option>`,
    ...sessions.map(item => {
      const tag = item.id === state.resolvedSessionId && !state.pinnedSessionId
        ? `[${t.activeTabTag}] `
        : item.isActiveWorkspace
          ? `[${t.activeWsTag}] `
          : ''
      const prov = item.provider === 'codex' ? 'Codex' : item.provider === 'claude' ? 'Claude' : 'AGY'
      return `<option value="${escapeHtml(item.id)}" ${state.pinnedSessionId === item.id ? 'selected' : ''}>${escapeHtml(`${tag}${item.title} (${prov} · ${fmtTokens(item.contextTokens)})`)}</option>`
    }),
  ].join('')

  if (!s) {
    return `
      <div class="session-bar">
        <select id="session-select" class="session-select">${pickerOpts}</select>
      </div>
      <div class="ag-card"><div class="empty-note">${escapeHtml(t.noSession)}</div></div>
    `
  }

  const ctx = s.context
  const ratios = s.ratios
  const gen = s.generation
  const settings = state.settings

  const ageSec = s.lastStepEpochMs > 0 ? Math.max(0, Math.floor((Date.now() - s.lastStepEpochMs) / 1000)) : 0
  const hideIdleAge = s.lastStepEpochMs <= 0 || ageSec >= Math.max(60, settings.cacheColdMin + 30) * 60
  const cacheStatus = ctx.contextTokens > 0 && ageSec >= settings.cacheColdMin * 60
    ? 'cold'
    : ctx.contextTokens > 0 && ageSec >= settings.cacheWarnMin * 60
      ? 'warn'
      : 'fresh'
  const cacheColor = cacheStatus === 'cold' ? '#e5534b' : cacheStatus === 'warn' ? '#d4940a' : '#4ea84e'
  const cacheLabelStatus = cacheStatus === 'cold' ? t.cacheCold : cacheStatus === 'warn' ? t.cacheWarn : t.cacheFresh

  const cacheTipId = registerTip({
    title: `${t.cache} ${fmtPct(ratios.latestCacheHitPct, 1)}`,
    meta: cacheLabelStatus,
    groups: [[
      { label: t.cacheRead, value: fmtExact(ctx.cachedIn) },
      { label: t.uncachedIn, value: fmtExact(ctx.uncachedIn) },
      { label: t.cachePct + ' (Session)', value: fmtPct(ratios.sessionCacheHitPct, 1) },
      { label: t.cacheMisses, value: String(s.cacheMissCount) },
      ...(!hideIdleAge ? [{ label: t.lastActive, value: fmtAge(s.lastStepEpochMs) }] : []),
    ]],
  })

  const usedPctNum = ctx.usedPct !== null ? Math.round(ctx.usedPct) : null
  const pctClass = usedPctNum !== null && usedPctNum >= settings.contextCriticalPct
    ? 'danger'
    : usedPctNum !== null && usedPctNum >= settings.contextWarnPct
      ? 'warn'
      : ''

  const scaleSeg = val => {
    if (ctx.maxContextTokens > 0) return Math.min(100, (val / ctx.maxContextTokens) * 100)
    return ctx.contextTokens > 0 ? (val / ctx.contextTokens) * 100 : 0
  }

  const ctxItems = [
    { key: 'turn0', label: t.turn0, val: ctx.turn0Tokens, color: '#d4940a', pLim: ctx.turn0PctOfLimit, pUsed: ctx.turn0PctOfUsed, note: t.turn0Tip },
    { key: 'read', label: t.read, val: ctx.readTokens, color: '#388bfd', pLim: ctx.readPctOfLimit, pUsed: ctx.readPctOfUsed, note: t.readTip },
    { key: 'think', label: t.think, val: ctx.totalThinkingTokens, color: '#00b386', pLim: ctx.thinkPctOfLimit, pUsed: ctx.thinkPctOfUsed, note: t.thinkTip },
    { key: 'write', label: t.write, val: ctx.totalOutputTokens, color: '#e86a24', pLim: ctx.writePctOfLimit, pUsed: ctx.writePctOfUsed, note: t.writeTip },
  ]

  const perfTipSpec = {
    title: s.model,
    meta: `${s.measuredSpeedRequests} ${t.speed}`,
    groups: [
      [
        { label: t.speed, value: gen.tps !== null ? `${gen.tps.toFixed(1)} tok/s` : '—' },
        { label: t.decodeSpeed, value: gen.decodeTps !== null ? `${gen.decodeTps.toFixed(1)} tok/s` : '—' },
        { label: t.avgSpeed, value: s.avgTps !== null ? `${s.avgTps.toFixed(1)}${s.tpsStdDev !== null ? ` ± ${s.tpsStdDev.toFixed(1)}` : ''} tok/s` : '—' },
      ],
      [
        { label: t.ttft, value: fmtSec(gen.ttft) },
        { label: t.avgTtft, value: fmtSec(s.avgTtft) },
        { label: t.minMaxTtft, value: s.minTtft !== null ? `${fmtSec(s.minTtft)} / ${fmtSec(s.maxTtft)}` : '—' },
      ],
      [
        { label: t.latestOut, value: fmtExact(gen.output) },
        { label: t.replyTok, value: fmtExact(gen.reply) },
        { label: t.thinkTok, value: fmtExact(gen.thinking) },
        ...(s.turnMetrics ? [
          { label: t.turnWall, value: fmtSec(s.turnMetrics.duration) },
          { label: t.turnReqs, value: String(s.turnMetrics.requestCount ?? '—') },
        ] : []),
      ],
    ],
  }
  const perfTipId = registerTip(perfTipSpec)

  const rwText = ratios.readToWriteRatio !== null ? `${ratios.readToWriteRatio.toFixed(1)}:1` : '—'
  const newRwText = ratios.uncachedToWriteRatio !== null ? `${ratios.uncachedToWriteRatio.toFixed(1)}:1` : '—'
  const rwTipId = registerTip({
    title: 'Read / Write',
    meta: `R:W ${rwText}`,
    groups: [
      [
        { label: t.totalRead, value: `${fmtExact(ratios.totalRead)} (${fmtPct(ratios.readSharePct, 1)})`, color: '#388bfd' },
        { label: t.totalWrite, value: `${fmtExact(ratios.totalWrite)} (${fmtPct(ratios.writeSharePct, 1)})`, color: '#e86a24' },
      ],
      [
        { label: t.cacheRead, value: fmtExact(ratios.cacheRead) },
        { label: t.uncachedIn, value: `${fmtExact(ratios.uncachedRead)} (${t.rwNewShort} ${newRwText})` },
        ...(ratios.cacheWrite > 0 ? [{ label: t.cacheWrite, value: fmtExact(ratios.cacheWrite) }] : []),
      ],
      [
        { label: t.replyTok, value: `${fmtExact(ratios.replyTokens)} (${fmtPct(ratios.replySharePct, 1)})`, color: '#e86a24' },
        { label: t.thinkTok, value: `${fmtExact(ratios.thinkingTokens)} (${fmtPct(ratios.thinkingSharePct, 1)})`, color: '#00b386' },
      ],
    ],
  })

  const compPrefix = ctx.compactionCount > 0 ? `${ctx.compactionCount} ${t.compSuffix} · ` : ''
  const err = s.requestError
  const errKind = err?.kind || 'none'
  const errVisible = ['network_error', 'request_timeout', 'rate_limited', 'quota_exhausted', 'service_unavailable', 'auth_error', 'unknown'].includes(errKind)
  const retryCount = err?.retryCount || 0
  const waitSec = s.turnMetrics?.state === 'running' && s.turnMetrics.waitingSinceMs
    ? Math.max(0, Math.floor((Date.now() - s.turnMetrics.waitingSinceMs) / 1000))
    : 0

  let alertMode = 'none'
  let alertHeading = ''
  let alertDetail = ''
  let alertDiag = ''
  if (errVisible) {
    alertMode = 'error'
    const baseHeading = t[`error_${errKind}`] || t.errTitle
    alertHeading = retryCount > 0 ? `${baseHeading} · ${t.retryPrefix.replace('{n}', String(retryCount))}` : baseHeading
    const baseDetail = t[`detail_${errKind}`] || ''
    alertDetail = err.retryAfter ? `${baseDetail} ${t.retryAfter} ${err.retryAfter}` : baseDetail
    alertDiag = err.raw || ''
  } else if (retryCount >= 2) {
    alertMode = 'retry'
    alertHeading = t.retryingHeading.replace('{n}', String(retryCount))
    alertDetail = t.retryingDetail
  } else if (waitSec >= 25) {
    alertMode = 'retry'
    alertHeading = t.waitingHeading.replace('{sec}', String(waitSec))
    alertDetail = t.waitingDetail.replace('{sec}', String(waitSec))
  }

  const errBanner = alertMode !== 'none'
    ? `
      <div class="sidebar-alert" data-alert-mode="${alertMode}" role="status">
        <span class="sidebar-alert-ico">${alertMode === 'error' ? '⚠' : '↻'}</span>
        <div class="sidebar-alert-body">
          <div class="sidebar-alert-title">${escapeHtml(alertHeading)}</div>
          ${alertDetail ? `<div class="sidebar-alert-detail">${escapeHtml(alertDetail)}</div>` : ''}
          ${alertDiag ? `<div class="sidebar-alert-diag mono">${escapeHtml(alertDiag)}</div>` : ''}
        </div>
      </div>
    `
    : ''

  return `
    <div class="session-bar">
      <select id="session-select" class="session-select">${pickerOpts}</select>
    </div>

    ${errBanner}

    <div class="ag-card">
      <div class="cache-bar">
        <span class="cache-left" data-tip="${cacheTipId}">
          <span>${escapeHtml(t.cache)} ${ratios.latestCacheHitPct !== null ? Math.round(ratios.latestCacheHitPct) + '%' : '—'}</span>
          ${renderCacheStatusIcon(cacheStatus, cacheColor)}
        </span>
        <span class="cache-model mono">${escapeHtml(s.model)}${s.branch ? ` · ${escapeHtml(s.branch)}` : ''}</span>
      </div>

      <div class="summary-row">
        <span class="used-pct ${pctClass}"><b>${usedPctNum !== null ? usedPctNum + '%' : '--'}</b> ${escapeHtml(t.used)}</span>
        <span class="used-fraction mono">${escapeHtml(compPrefix)}${fmtTokens(ctx.contextTokens)} / ${ctx.maxContextTokens > 0 ? fmtTokens(ctx.maxContextTokens) : '--'}</span>
      </div>

      <div class="progress-track">
        ${ctxItems.map(c => `<div class="seg seg-${c.key}" style="width:${scaleSeg(c.val).toFixed(2)}%"></div>`).join('')}
      </div>

      <div class="vbar-grid">
        ${ctxItems.map(c => {
          const id = registerTip({
            title: c.label,
            total: `${fmtExact(c.val)} tokens`,
            groups: [[
              { label: 'Context share', value: fmtPct(c.pUsed, 1) },
              ...(c.pLim !== null ? [{ label: 'Limit share', value: fmtPct(c.pLim, 1) }] : []),
            ]],
            notes: [c.note],
          })
          return `
            <div class="vbar-item" data-tip="${id}">
              <span class="vbar-line" style="background:${c.color}"></span>
              <span class="vbar-label">${escapeHtml(c.label)}</span>
              <span class="vbar-val mono">${fmtTokens(c.val)}</span>
            </div>
          `
        }).join('')}
      </div>

      <div class="card-divider"></div>

      <div class="vbar-grid">
        <div class="vbar-item" data-tip="${perfTipId}">
          <span class="vbar-line" style="background:#388bfd"></span>
          <span class="vbar-label">${escapeHtml(t.speed)}</span>
          <span class="vbar-val mono">${gen.tps !== null ? `${gen.tps.toFixed(0)}/s` : '—'}</span>
        </div>
        <div class="vbar-item" data-tip="${perfTipId}">
          <span class="vbar-line" style="background:#00b386"></span>
          <span class="vbar-label">${escapeHtml(t.ttft)}</span>
          <span class="vbar-val mono">${fmtSec(gen.ttft)}</span>
        </div>
        <div class="vbar-item" data-tip="${perfTipId}">
          <span class="vbar-line" style="background:#a371f7"></span>
          <span class="vbar-label">${escapeHtml(t.stream)}</span>
          <span class="vbar-val mono">${fmtSec(gen.streaming)}</span>
        </div>
        <div class="vbar-item" data-tip="${perfTipId}">
          <span class="vbar-line" style="background:#d4940a"></span>
          <span class="vbar-label">${escapeHtml(t.duration)}</span>
          <span class="vbar-val mono">${fmtSec(gen.duration)}</span>
        </div>
      </div>

      <div class="card-divider"></div>

      <div class="rw-strip" data-tip="${rwTipId}">
        <div class="rw-meta mono">
          <span>${escapeHtml(t.rwTotalShort)} <b>${rwText}</b> (${fmtPct(ratios.readSharePct, 0)}/${fmtPct(ratios.writeSharePct, 0)})</span>
          <span>${escapeHtml(t.rwNewShort)} <b>${newRwText}</b> · ${escapeHtml(t.rwOutShort)} <b>${ratios.replySharePct !== null ? `${Math.round(ratios.replySharePct)}/${Math.round(ratios.thinkingSharePct)}` : '—'}</b></span>
        </div>
        <div class="rw-bar">
          <div style="width:${(ratios.readSharePct ?? 0).toFixed(2)}%;background:#388bfd"></div>
          <div style="width:${(ratios.writeSharePct ?? 0).toFixed(2)}%;background:#e86a24"></div>
        </div>
      </div>
    </div>
  `
}

function renderStatisticsTab(state, t, lang) {
  const usage = state.usage || { days: [] }
  const cards = computeUsageSummaryCards(usage)
  const filters = [
    ['all', t.filterAll],
    ['antigravity', 'Antigravity'],
    ['codex', 'Codex'],
    ...(state.settings?.includeClaude ? [['claude', 'Claude']] : []),
  ]

  const scopeTipId = registerTip({ prose: t.scopeTip })

  const totalCell = (label, b) => {
    const id = registerTip(b.total > 0
      ? {
          title: `${fmtExact(b.total)} tokens`,
          meta: t.requests.replace('{n}', fmtExact(b.requests)),
          groups: [[
            { label: t.uncachedIn, value: fmtExact(b.uncached) },
            { label: t.cacheRead, value: fmtExact(b.cacheRead) },
            ...(b.cacheWrite > 0 ? [{ label: t.cacheWrite, value: fmtExact(b.cacheWrite) }] : []),
            { label: t.output, value: fmtExact(b.output) },
            ...(b.cachePct !== null ? [{ label: t.cachePct, value: fmtPct(b.cachePct, 1) }] : []),
          ]],
        }
      : { prose: '0 tokens' })
    return `<div class="usage-total" data-tip="${id}"><span>${escapeHtml(label)}</span><b class="mono">${fmtTokens(b.total)}</b></div>`
  }

  const heatHtml = buildHeatmapHtml(usage, { scale: ui.heatScale, weeks: 53, t, lang, registerTip })
  const sinceParts = [
    cards.since && t.since.replace('{date}', cards.since),
    t.requests.replace('{n}', fmtExact(cards.all.requests)),
  ].filter(Boolean).join(' · ')

  const modelData = usage.days?.length
    ? buildModelRankingAndChart(usage, { period: ui.chartPeriod, shift: ui.chartShift, t, registerTip })
    : null

  const pageTipId = modelData && modelData.pageTotals.total > 0
    ? registerTip({
        title: `${fmtExact(modelData.pageTotals.total)} tokens`,
        meta: t.requests.replace('{n}', fmtExact(modelData.pageTotals.requests)),
        groups: [[
          { label: t.uncachedIn, value: fmtExact(modelData.pageTotals.uncached) },
          { label: t.cacheRead, value: fmtExact(modelData.pageTotals.cacheRead) },
          ...(modelData.pageTotals.cacheWrite > 0 ? [{ label: t.cacheWrite, value: fmtExact(modelData.pageTotals.cacheWrite) }] : []),
          { label: t.output, value: fmtExact(modelData.pageTotals.output) },
          ...(modelData.pageTotals.cachePct !== null ? [{ label: t.cachePct, value: fmtPct(modelData.pageTotals.cachePct, 1) }] : []),
        ]],
      })
    : ''

  return `
    <div class="stats-layout">
      ${renderContextAndPerfCard(state, t)}

      <div class="ag-card usage-block">
        <div class="usage-head">
          <div class="usage-title-wrap">
            <span class="usage-title" data-tip="${scopeTipId}">${escapeHtml(t.tokenActivity)}</span>
          </div>
          <span class="usage-seg" role="group">
            <button type="button" data-heat="day" aria-pressed="${ui.heatScale === 'day'}">${escapeHtml(t.daily)}</button>
            <button type="button" data-heat="week" aria-pressed="${ui.heatScale === 'week'}">${escapeHtml(t.weekly)}</button>
          </span>
        </div>

        <div class="source-pills">
          ${filters.map(([id, lbl]) => `<button type="button" class="source-pill" data-filter="${id}" aria-pressed="${ui.sourceFilter === id}">${escapeHtml(lbl)}</button>`).join('')}
        </div>

        <div class="usage-totals">
          ${totalCell(t.today, cards.today)}
          ${totalCell(t.thisWeek, cards.week)}
          ${totalCell(t.thisMonth, cards.month)}
          ${totalCell(t.allTime, cards.all)}
        </div>

        ${usage.days?.length ? `
          ${heatHtml}
          <div class="usage-foot">
            <span>${escapeHtml(sinceParts)}</span>
            <span class="usage-legend">
              <span>${escapeHtml(t.less)}</span>
              ${[0, 1, 2, 3, 4].map(l => `<i class="usage-cell" data-level="${l}"></i>`).join('')}
              <span>${escapeHtml(t.more)}</span>
            </span>
          </div>
        ` : `<div class="empty-note">${escapeHtml(t.noUsage)}</div>`}
      </div>

      <div class="ag-card usage-block">
        <div class="usage-head">
          <span class="usage-title">${escapeHtml(t.usageByModel)}</span>
          <span class="usage-seg" role="group">
            <button type="button" data-period="day" aria-pressed="${ui.chartPeriod === 'day'}">${escapeHtml(t.day)}</button>
            <button type="button" data-period="week" aria-pressed="${ui.chartPeriod === 'week'}">${escapeHtml(t.week)}</button>
            <button type="button" data-period="month" aria-pressed="${ui.chartPeriod === 'month'}">${escapeHtml(t.month)}</button>
          </span>
        </div>

        ${modelData ? `
          <div class="usage-nav">
            <button type="button" data-shift="-1" ${modelData.canOlder ? '' : 'disabled'}>‹</button>
            <span class="usage-range mono">${escapeHtml(modelData.rangeLabel)}</span>
            <button type="button" data-shift="1" ${modelData.canNewer ? '' : 'disabled'}>›</button>
            <span class="usage-nav-total mono" ${pageTipId ? `data-tip="${pageTipId}"` : ''}>${fmtTokens(modelData.pageTotals.total)} · ${escapeHtml(t.requests.replace('{n}', fmtExact(modelData.pageTotals.requests)))}</span>
          </div>
          ${modelData.barsHtml}
          ${modelData.modelsHtml}
          <div class="export-row">
            <button type="button" class="ghost-link" data-export="csv">${escapeHtml(t.exportCsv)}</button>
            <button type="button" class="ghost-link" data-export="json">${escapeHtml(t.exportJson)}</button>
          </div>
        ` : `<div class="empty-note">${escapeHtml(t.noUsage)}</div>`}
      </div>
    </div>
  `
}

function renderSettingsTab(state, t) {
  const s = state.settings
  const toggleRow = (key, label, checked) => `
    <label class="setting-row">
      <span class="setting-label">${escapeHtml(label)}</span>
      <input type="checkbox" data-setting="${key}" ${checked ? 'checked' : ''} />
    </label>
  `
  const numRow = (key, label, val, min, max) => `
    <div class="setting-row">
      <span class="setting-label">${escapeHtml(label)}</span>
      <input type="number" class="num-input mono" data-setting="${key}" value="${val}" min="${min}" max="${max}" />
    </div>
  `

  return `
    <div class="ag-card">
      <div class="setting-section-title">${escapeHtml(t.settingDisplay)}</div>
      <div class="setting-row">
        <span class="setting-label">${escapeHtml(t.languageLabel)}</span>
        <select class="session-select" style="flex:0 0 auto;width:auto;" data-setting="language">
          <option value="auto" ${s.language === 'auto' ? 'selected' : ''}>${escapeHtml(t.langAuto)}</option>
          <option value="zh-CN" ${s.language === 'zh-CN' ? 'selected' : ''}>简体中文</option>
          <option value="en" ${s.language === 'en' ? 'selected' : ''}>English</option>
        </select>
      </div>
      ${toggleRow('showStatusContext', t.statusCtxLabel, s.showStatusContext)}
      ${toggleRow('showStatusPerf', t.statusPerfLabel, s.showStatusPerf)}
      ${toggleRow('showStatusDaily', t.statusDailyLabel, s.showStatusDaily)}
    </div>

    <div class="ag-card">
      <div class="setting-section-title">${escapeHtml(t.settingSources)}</div>
      ${toggleRow('includeAgyOrca', t.srcAgyOrca, s.includeAgyOrca)}
      ${toggleRow('includeAgyIde', t.srcAgyIde, s.includeAgyIde)}
      ${toggleRow('includeCodex', t.srcCodex, s.includeCodex)}
      ${toggleRow('includeClaude', t.srcClaude, s.includeClaude)}
      ${toggleRow('keepDeletedHistory', t.keepDeleted, s.keepDeletedHistory)}
    </div>

    <div class="ag-card">
      <div class="setting-section-title">${escapeHtml(t.settingThresholds)}</div>
      ${numRow('contextWarnPct', t.ctxWarnPct, s.contextWarnPct, 1, 98)}
      ${numRow('contextCriticalPct', t.ctxCritPct, s.contextCriticalPct, 2, 99)}
      ${numRow('cacheWarnMin', t.cacheWarnMin, s.cacheWarnMin, 1, 998)}
      ${numRow('cacheColdMin', t.cacheColdMin, s.cacheColdMin, 2, 999)}
      ${numRow('pollIntervalSec', t.pollSec, s.pollIntervalSec, 1, 60)}
      <div style="padding-top:8px;">
        <button type="button" id="btn-rescan" class="icon-btn">${escapeHtml(t.rescan)}</button>
      </div>
    </div>
  `
}

function render() {
  const state = ui.state
  const lang = getLang(state)
  const t = I18N[lang] || I18N['zh-CN']
  if (!state) {
    app.innerHTML = `<div class="loading-box">${escapeHtml('AI Chat Capsule…')}</div>`
    return
  }

  const activeEl = document.activeElement
  const editingControl = activeEl && app.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT')
  if (editingControl && ui.tab === 'settings') return

  const scrollY = window.scrollY
  hideTooltip()
  tipRegistry.clear()
  tipCounter = 0

  app.innerHTML = `
    <div class="top-nav">
      <div class="tab-bar" role="tablist">
        <button type="button" class="tab-btn" role="tab" data-tab="stats" aria-selected="${ui.tab === 'stats'}">${escapeHtml(t.tabStats)}</button>
        <button type="button" class="tab-btn" role="tab" data-tab="settings" aria-selected="${ui.tab === 'settings'}">${escapeHtml(t.tabSettings)}</button>
      </div>
      <button type="button" id="btn-lang" class="icon-btn">${lang === 'zh-CN' ? 'EN' : '中'}</button>
      <button type="button" id="btn-refresh" class="icon-btn">${escapeHtml(t.refresh)}</button>
    </div>

    ${ui.tab === 'stats' ? renderStatisticsTab(state, t, lang) : renderSettingsTab(state, t)}
  `
  window.scrollTo(0, scrollY)
}

async function fetchState(forceRescan = false) {
  try {
    const req = forceRescan ? 'telemetry.refresh' : 'telemetry.getState'
    ui.state = await orca.plugin.request(req, { forceRescan, sourceFilter: ui.sourceFilter })
    render()
  } catch (err) {
    app.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || String(err))}</div>`
  }
}

app.addEventListener('click', async (ev) => {
  const target = ev.target
  if (!(target instanceof Element)) return

  const tabBtn = target.closest('[data-tab]')
  if (tabBtn) {
    ui.tab = tabBtn.getAttribute('data-tab') || 'stats'
    render()
    return
  }

  if (target.closest('#btn-refresh')) {
    await fetchState(true)
    return
  }

  if (target.closest('#btn-rescan')) {
    ui.state = await orca.plugin.request('telemetry.refresh', { forceRescan: true, sourceFilter: ui.sourceFilter })
    render()
    return
  }

  if (target.closest('#btn-lang')) {
    const curr = getLang(ui.state)
    const next = curr === 'zh-CN' ? 'en' : 'zh-CN'
    ui.langOverride = next
    ui.state = await orca.plugin.request('telemetry.updateSetting', { key: 'language', value: next, sourceFilter: ui.sourceFilter })
    render()
    return
  }

  const filterBtn = target.closest('[data-filter]')
  if (filterBtn) {
    ui.sourceFilter = filterBtn.getAttribute('data-filter') || 'all'
    ui.state = await orca.plugin.request('telemetry.getState', { sourceFilter: ui.sourceFilter })
    render()
    return
  }

  const heatBtn = target.closest('[data-heat]')
  if (heatBtn) {
    ui.heatScale = heatBtn.getAttribute('data-heat') || 'day'
    render()
    return
  }

  const periodBtn = target.closest('[data-period]')
  if (periodBtn) {
    ui.chartPeriod = periodBtn.getAttribute('data-period') || 'day'
    ui.chartShift = 0
    render()
    return
  }

  const shiftBtn = target.closest('[data-shift]')
  if (shiftBtn) {
    const delta = Number(shiftBtn.getAttribute('data-shift')) || 0
    ui.chartShift = Math.min(0, ui.chartShift + delta)
    render()
    return
  }

  const exportBtn = target.closest('[data-export]')
  if (exportBtn) {
    const format = exportBtn.getAttribute('data-export') === 'csv' ? 'csv' : 'json'
    const payload = await orca.plugin.request('telemetry.exportUsage', { format, sourceFilter: ui.sourceFilter })
    if (orca.files?.saveAs) {
      await orca.files.saveAs({
        suggestedName: payload.filename,
        mimeType: payload.mimeType,
        data: payload.data,
      })
    }
  }
})

app.addEventListener('change', async (ev) => {
  const target = ev.target
  if (!(target instanceof Element)) return

  if (target.id === 'session-select' && target instanceof HTMLSelectElement) {
    ui.state = await orca.plugin.request('telemetry.selectSession', {
      sessionId: target.value || null,
      sourceFilter: ui.sourceFilter,
    })
    render()
    return
  }

  const settingKey = target.getAttribute('data-setting')
  if (settingKey) {
    let val
    if (target instanceof HTMLInputElement && target.type === 'checkbox') {
      val = target.checked
    } else if (target instanceof HTMLInputElement && target.type === 'number') {
      val = Number(target.value)
    } else if (target instanceof HTMLSelectElement) {
      val = target.value
      if (settingKey === 'language') ui.langOverride = null
    }
    ui.state = await orca.plugin.request('telemetry.updateSetting', {
      key: settingKey,
      value: val,
      sourceFilter: ui.sourceFilter,
    })
    render()
  }
})

app.addEventListener('mouseover', (ev) => {
  const target = ev.target instanceof Element ? ev.target.closest('[data-tip]') : null
  if (target) showTooltipFor(target)
})

app.addEventListener('mouseout', (ev) => {
  const target = ev.target instanceof Element ? ev.target.closest('[data-tip]') : null
  if (!target) return
  const related = ev.relatedTarget instanceof Element ? ev.relatedTarget.closest('[data-tip]') : null
  if (related !== target) hideTooltip()
})

window.addEventListener('scroll', hideTooltip, true)
window.addEventListener('blur', hideTooltip)

orca.plugin.on('telemetry.updated', (nextState) => {
  ui.state = nextState
  if (nextState?.usage?.sourceFilter) {
    ui.sourceFilter = nextState.usage.sourceFilter
  }
  const activeEl = document.activeElement
  if (activeEl && (activeEl.tagName === 'SELECT' || activeEl.tagName === 'INPUT')) {
    return
  }
  render()
})

orca.on('theme', () => {
  render()
})

void fetchState(false)
