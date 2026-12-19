import type { ContextBreakdown, ReadWriteRatios } from './protocol.ts'

export function buildContextBreakdown(params: {
  contextTokens: number
  maxContextTokens: number
  cachedIn: number
  uncachedIn: number
  turn0Tokens: number
  totalOutputTokens: number
  totalThinkingTokens: number
  compactionCount: number
}): ContextBreakdown {
  const ctx = Math.max(0, params.contextTokens)
  const max = Math.max(0, params.maxContextTokens)
  const hasMax = max > 0
  const turn0 = Math.max(0, params.turn0Tokens)
  const out = Math.max(0, params.totalOutputTokens)
  const think = Math.max(0, params.totalThinkingTokens)
  const read = Math.max(0, ctx - turn0 - out - think)

  return {
    contextTokens: ctx,
    maxContextTokens: max,
    usedPct: hasMax ? (ctx / max) * 100 : null,
    remainingTokens: hasMax ? Math.max(0, max - ctx) : null,
    cachedIn: Math.max(0, params.cachedIn),
    uncachedIn: Math.max(0, params.uncachedIn),
    turn0Tokens: turn0,
    readTokens: read,
    totalOutputTokens: out,
    totalThinkingTokens: think,
    compactionCount: Math.max(0, params.compactionCount),
    turn0PctOfLimit: hasMax ? (turn0 / max) * 100 : null,
    readPctOfLimit: hasMax ? (read / max) * 100 : null,
    thinkPctOfLimit: hasMax ? (think / max) * 100 : null,
    writePctOfLimit: hasMax ? (out / max) * 100 : null,
    turn0PctOfUsed: ctx > 0 ? (turn0 / ctx) * 100 : null,
    readPctOfUsed: ctx > 0 ? (read / ctx) * 100 : null,
    thinkPctOfUsed: ctx > 0 ? (think / ctx) * 100 : null,
    writePctOfUsed: ctx > 0 ? (out / ctx) * 100 : null,
  }
}

export function buildReadWriteRatios(params: {
  uncachedRead: number
  cacheRead: number
  cacheWrite: number
  totalWrite: number
  replyTokens: number
  thinkingTokens: number
  latestContextTokens: number
  latestCachedIn: number
}): ReadWriteRatios {
  const uncachedRead = Math.max(0, params.uncachedRead)
  const cacheRead = Math.max(0, params.cacheRead)
  const cacheWrite = Math.max(0, params.cacheWrite)
  const totalWrite = Math.max(0, params.totalWrite)
  const replyTokens = Math.max(0, params.replyTokens)
  const thinkingTokens = Math.max(0, params.thinkingTokens)

  const totalRead = uncachedRead + cacheRead + cacheWrite
  const readPlusWrite = totalRead + totalWrite
  const uncachedPlusWrite = uncachedRead + totalWrite
  const replyPlusThink = replyTokens + thinkingTokens

  return {
    totalRead,
    totalWrite,
    uncachedRead,
    cacheRead,
    cacheWrite,
    replyTokens,
    thinkingTokens,
    readSharePct: readPlusWrite > 0 ? (totalRead / readPlusWrite) * 100 : null,
    writeSharePct: readPlusWrite > 0 ? (totalWrite / readPlusWrite) * 100 : null,
    readToWriteRatio: totalWrite > 0 ? totalRead / totalWrite : null,
    uncachedReadSharePct: uncachedPlusWrite > 0 ? (uncachedRead / uncachedPlusWrite) * 100 : null,
    uncachedWriteSharePct: uncachedPlusWrite > 0 ? (totalWrite / uncachedPlusWrite) * 100 : null,
    uncachedToWriteRatio: totalWrite > 0 ? uncachedRead / totalWrite : null,
    replySharePct: replyPlusThink > 0 ? (replyTokens / replyPlusThink) * 100 : null,
    thinkingSharePct: replyPlusThink > 0 ? (thinkingTokens / replyPlusThink) * 100 : null,
    sessionCacheHitPct: totalRead > 0 ? (cacheRead / totalRead) * 100 : null,
    latestCacheHitPct: params.latestContextTokens > 0 ? (params.latestCachedIn / params.latestContextTokens) * 100 : null,
  }
}
