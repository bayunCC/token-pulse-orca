import { readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { localDay, splitModelName } from './model_names.ts'
import { parseGenRow, readAgyConversationSnapshot, readAgyConversationUsage } from './pb.ts'
import type { ActiveSessionSnapshot, UsageSummaryPayload } from './protocol.ts'
import { discoverSourceFiles, readClaudeSnapshot, readClaudeUsage, readCodexSnapshot, readCodexUsage, resolveSourceRoots } from './sources.ts'
import {
  buildStatusBarItems,
  buildStatusBarPreviews,
  parseElementList,
  STATUS_ELEMENT_CATALOG,
  STATUS_ELEMENT_PRESETS,
} from './status_elements.ts'
import { UsageLedgerStore } from './usage_store.ts'
import * as workerMod from './worker.ts'
import { PulseWorkerService, DEFAULT_SETTINGS, normalizeSettings } from './worker.ts'

// Minimal protobuf wire encoder for deterministic SQLite fixture creation.
function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  bytes.push(Number(v))
  return Uint8Array.from(bytes)
}

function pbFieldVarint(fieldNum: number, value: number): Uint8Array {
  const tag = encodeVarint((fieldNum << 3) | 0)
  const val = encodeVarint(value)
  return Uint8Array.from([...tag, ...val])
}

function pbFieldBytes(fieldNum: number, payload: Uint8Array | string): Uint8Array {
  const raw = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
  const tag = encodeVarint((fieldNum << 3) | 2)
  const len = encodeVarint(raw.length)
  return Uint8Array.from([...tag, ...len, ...raw])
}

function pbConcat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function buildDurationPb(seconds: number, nanos = 0): Uint8Array {
  return pbConcat(pbFieldVarint(1, seconds), pbFieldVarint(2, nanos))
}

function buildGenRowPb(opts: {
  uncached: number
  cached: number
  cacheWrite?: number
  thinking: number
  reply: number
  maxCtx?: number
  ttftSec: number
  ttftNano?: number
  streamSec: number
  streamNano?: number
  model: string
  responseId: string
  startedAtSec: number
  lastStepIndex: number
  stepIndices: number[]
}): Uint8Array {
  const totalOut = opts.thinking + opts.reply
  const usage = pbConcat(
    pbFieldVarint(2, opts.uncached),
    pbFieldVarint(3, totalOut),
    pbFieldVarint(4, opts.cacheWrite || 0),
    pbFieldVarint(5, opts.cached),
    pbFieldVarint(6, 24),
    pbFieldVarint(9, opts.thinking),
    pbFieldVarint(10, opts.reply),
    pbFieldBytes(11, opts.responseId),
  )
  const ctxMeta = pbFieldBytes(10, pbFieldVarint(4, opts.maxCtx ?? 512_000))
  const startMeta = pbConcat(ctxMeta, pbFieldBytes(4, buildDurationPb(opts.startedAtSec, 0)))
  const kv = pbConcat(pbFieldBytes(1, 'last_step_index'), pbFieldBytes(2, String(opts.lastStepIndex)))
  const chatModel = pbConcat(
    pbFieldBytes(4, usage),
    pbFieldBytes(9, startMeta),
    pbFieldBytes(11, buildDurationPb(opts.ttftSec, opts.ttftNano || 0)),
    pbFieldBytes(12, buildDurationPb(opts.streamSec, opts.streamNano || 0)),
    pbFieldBytes(20, kv),
    pbFieldBytes(21, opts.model),
  )
  return pbConcat(
    pbFieldBytes(1, chatModel),
    ...opts.stepIndices.map((idx) => pbFieldVarint(2, idx)),
  )
}

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('parses Antigravity SQLite telemetry: context, TTFT, speed, cache & read/write ratios', () => {
  const dir = createTempDir('orca-cap-agy-')
  try {
    const dbPath = join(dir, 'conv-1.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    const nowSec = Math.floor(Date.now() / 1000) - 30
    const stepMeta = (sec: number) => pbFieldBytes(1, buildDurationPb(sec, 0))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, stepMeta(nowSec - 20))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, stepMeta(nowSec - 10))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 15, 3, stepMeta(nowSec))

    const r1 = buildGenRowPb({
      uncached: 10_000,
      cached: 0,
      thinking: 400,
      reply: 600,
      ttftSec: 2,
      streamSec: 8,
      model: 'Gemini 4 Hydrogen (XHigh)',
      responseId: 'resp-1',
      startedAtSec: nowSec - 15,
      lastStepIndex: 0,
      stepIndices: [1],
    })
    const r2 = buildGenRowPb({
      uncached: 2_000,
      cached: 18_000,
      thinking: 1_000,
      reply: 1_000,
      ttftSec: 1,
      streamSec: 9,
      model: 'Gemini 4 Hydrogen (XHigh)',
      responseId: 'resp-2',
      startedAtSec: nowSec - 5,
      lastStepIndex: 0,
      stepIndices: [2],
    })
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, r1)
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, r2)
    db.close()

    const parsed0 = parseGenRow(0, r1)
    assert.ok(parsed0)
    assert.equal(parsed0.uncachedIn, 10_000)
    assert.equal(parsed0.modelDisplayName, 'Gemini 4 Hydrogen (XHigh)')

    const snap = readAgyConversationSnapshot(dbPath, {
      id: 'agy:conv-1',
      nativeId: 'conv-1',
      provider: 'antigravity-orca',
      title: 'Test Chat',
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })

    assert.equal(snap.context.contextTokens, 20_000)
    assert.equal(snap.context.maxContextTokens, 512_000)
    assert.equal(snap.context.turn0Tokens, 10_000)
    assert.equal(snap.context.totalThinkingTokens, 400)
    assert.equal(snap.context.totalOutputTokens, 600)
    assert.equal(snap.context.readTokens, 9_000)
    assert.equal(snap.generation.ttft, 1)
    assert.equal(snap.generation.streaming, 9)
    assert.equal(snap.generation.duration, 10)
    assert.equal(snap.generation.tps, 200) // 2000 output / 10s
    assert.equal(snap.ratios.latestCacheHitPct, 90) // 18000 / 20000
    assert.equal(snap.ratios.totalRead, 30_000)
    assert.equal(snap.ratios.totalWrite, 3_000)
    assert.equal(snap.ratios.readToWriteRatio, 10)
    assert.equal(snap.ratios.uncachedToWriteRatio, 4) // 12000 / 3000

    const usageRows = readAgyConversationUsage(dbPath, 'antigravity-orca', { immutable: false })
    assert.equal(usageRows.length, 2)
    assert.equal(usageRows[1].ttft, 1)
    assert.equal(usageRows[1].duration, 10)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parses Codex and Claude JSONL sessions and deduplicates across files', async () => {
  const dir = createTempDir('orca-cap-jsonl-')
  try {
    const codexPath = join(dir, 'rollout-2026-12-18T10-00-00-11111111-1111-1111-1111-111111111111.jsonl')
    writeFileSync(
      codexPath,
      [
        JSON.stringify({ timestamp: '2026-12-18T02:00:00.000Z', type: 'session_meta', payload: { session_id: '11111111-1111-1111-1111-111111111111', originator: 'orca_desktop', cwd: 'E:/repo', git: { branch: 'feat/codex' } } }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'medium' } }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:01.500Z', type: 'event_msg', payload: { type: 'task_started', started_at: 1797559201 } }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:02.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Build plugin' } }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:05.500Z', type: 'event_msg', payload: { type: 'item_completed', content_token_count: 100, started_at_ms: 1797559203500, completed_at_ms: 1797559205500 } }),
        JSON.stringify({
          timestamp: '2026-12-18T02:00:10.000Z',
          ordinal: 4,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10_500 },
              last_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10_500 },
              model_context_window: 258_400,
            },
          },
        }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:10.500Z', type: 'event_msg', payload: { type: 'task_complete', time_to_first_token_ms: 1500, duration_ms: 9000, completed_at: 1797559210 } }),
        // Duplicate cumulative snapshot should be skipped.
        JSON.stringify({
          timestamp: '2026-12-18T02:00:11.000Z',
          ordinal: 5,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10_500 },
              last_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10_500 },
              model_context_window: 258_400,
            },
          },
        }),
      ].join('\n'),
    )

    const codexUsage = readCodexUsage(codexPath)
    assert.equal(codexUsage.length, 1)
    assert.equal(codexUsage[0].uncached, 4_000)
    assert.equal(codexUsage[0].cacheRead, 6_000)
    assert.equal(codexUsage[0].thinking, 100)
    assert.equal(codexUsage[0].reply, 400)
    assert.equal(codexUsage[0].model, 'gpt-6-luna (Medium)')

    const codexSnap = readCodexSnapshot(codexPath, {
      id: 'codex:111',
      nativeId: '111',
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(codexSnap.context.contextTokens, 10_000)
    assert.equal(codexSnap.context.maxContextTokens, 258_400)
    assert.equal(codexSnap.ratios.latestCacheHitPct, 60)
    assert.equal(codexSnap.ratios.readToWriteRatio, 20) // 10000 / 500
    assert.equal(codexSnap.branch, 'feat/codex')
    assert.equal(codexSnap.generation.ttft, 1.5)
    assert.equal(codexSnap.generation.streaming, 2)
    assert.equal(codexSnap.generation.duration, 3.5)
    assert.equal(codexSnap.generation.tps, 50)
    assert.equal(codexSnap.avgTps, 50)
    assert.equal(codexSnap.turnMetrics?.state, 'completed')
    assert.equal(codexSnap.turnMetrics?.duration, 9)

    const claudePath = join(dir, 'claude-sess.jsonl')
    writeFileSync(
      claudePath,
      [
        JSON.stringify({ timestamp: '2026-12-18T03:00:00.000Z', type: 'user', message: { content: 'Explain cache' } }),
        JSON.stringify({
          timestamp: '2026-12-18T03:00:05.000Z',
          type: 'assistant',
          gitBranch: 'main',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 250 },
          },
        }),
      ].join('\n'),
    )

    const claudeUsage = readClaudeUsage(claudePath)
    assert.equal(claudeUsage.length, 1)
    assert.equal(claudeUsage[0].uncached, 1_000)
    assert.equal(claudeUsage[0].cacheRead, 9_000)
    assert.equal(claudeUsage[0].cacheWrite, 500)
    const claudeSnap = readClaudeSnapshot(claudePath, {
      id: 'claude:1',
      nativeId: '1',
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(claudeSnap.branch, 'main')
    assert.equal(claudeSnap.context.contextTokens, 10_500)

    const ledger = new UsageLedgerStore()
    await ledger.scanFiles(
      [
        { sourceKey: 'codex:1', nativeId: '1', provider: 'codex', path: codexPath },
        { sourceKey: 'claude:1', nativeId: '1', provider: 'claude', path: claudePath },
      ],
      { keepDeletedHistory: true },
    )
    const summary = ledger.summarize('all')
    assert.equal(summary.days.length, 1)
    assert.equal(summary.days[0].models.length, 2)
    assert.equal(splitModelName('Gemini 4 Hydrogen (XHigh)').family, 'Gemini 4 Hydrogen')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker activates, handles telemetry requests, and stops cleanly with mountWorker', async () => {
  const dir = createTempDir('orca-cap-worker-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const convDir = join(orcaDataDir, 'agy-sessions', 'prof1', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const dbPath = join(convDir, 'conv-live.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    const nowSec = Math.floor(Date.now() / 1000)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, pbFieldBytes(1, buildDurationPb(nowSec, 0)))
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenRowPb({
        uncached: 5_000,
        cached: 15_000,
        thinking: 200,
        reply: 800,
        ttftSec: 2,
        streamSec: 8,
        model: 'Gemini 4 Hydrogen (High)',
        responseId: 'resp-live',
        startedAtSec: nowSec,
        lastStepIndex: 0,
        stepIndices: [0],
      }),
    )
    db.close()

    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'master', displayName: 'ai-chat', terminals: [] },
        'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'ai-chat', path: 'E:/orca/workspace/ai-chat', branch: 'master', hostId: 'local' }], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false },
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true },
      },
    })

    // First verify mountWorker works cleanly with default worker lifecycle.
    const mounted = await mountWorker(workerMod, { host })
    const emptyState = await mounted.request('telemetry.getState')
    assert.ok(emptyState.settings)
    assert.equal(mounted.refusals.length, 0)
    await mounted.deactivate()

    // Now test PulseWorkerService against the isolated fixture roots.
    const fakeOrca = {
      api: { major: 1, minor: 10 },
      host: {
        call: (method: string, params?: unknown) => Promise.resolve(host.respond ? undefined : undefined),
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      panels: { handle: () => ({ dispose() {} }), post: () => {} },
      storage: {
        async get() { return null },
        async set() {},
        async delete() {},
        async keys() { return [] },
        onDidChange() { return { dispose() {} } },
      },
      settings: {
        async get() { return {} },
        async set() {},
        onDidChange() { return { dispose() {} } },
      },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      grantedCapabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own', 'settings:own'],
      log() {},
    }

    const statusUpdates: unknown[] = []
    fakeOrca.host.call = async (method: string, params?: unknown) => {
      if (method === 'statusBar.update') {
        statusUpdates.push(params)
        return { ok: true }
      }
      if (method === 'workspace.readContext') return { workspaceId: 'ws-1', branch: 'master', displayName: 'ai-chat', terminals: [] }
      if (method === 'workspace.list') return { workspaces: [], truncated: false }
      if (method === 'agent.listSessions') return { sessions: [], truncated: false }
      if (method === 'agents.list') return { agents: [] }
      return {}
    }

    const svc = new PulseWorkerService(fakeOrca as never, {
      roots: {
        orcaDataDir,
        agyOrcaDir: join(orcaDataDir, 'agy-sessions'),
        agyIdeDirs: [],
        codexDirs: [],
        claudeDirs: [],
      },
      enableTimer: false,
    })
    await svc.start()
    const state = await svc.refresh({ forceRescan: false, pushToPanels: false })
    assert.ok(state.activeSession)
    assert.equal(state.activeSession.context.contextTokens, 20_000)
    assert.equal(state.activeSession.generation.ttft, 2)
    assert.equal(state.activeSession.generation.tps, 100)
    assert.equal(state.activeSession.ratios.latestCacheHitPct, 75)
    assert.equal(statusUpdates.length, 3)
    const statusById = new Map(
      (statusUpdates as { id: string; text?: string; tone?: string; tooltip?: string }[]).map((item) => [item.id, item]),
    )
    const ctxItem = statusById.get('pulse-context')
    const perfItem = statusById.get('pulse-perf')
    const dailyItem = statusById.get('pulse-daily')
    assert.equal(ctxItem?.text, '75%/75% · C0 · Tok 21.0K')
    assert.equal(/Cache|Fresh|Expiring|Cold|\d+m\b/.test(ctxItem.text), false)
    assert.equal(ctxItem.tone, 'success')
    assert.ok(ctxItem?.tooltip && !ctxItem.tooltip.includes('\n'))
    assert.equal(ctxItem.tooltip, 'Cache 75% / Sess 75% (Fresh) | Compact 0 | Tok 21.0K')
    assert.ok(perfItem?.text && !perfItem.text.includes('C:'))
    assert.ok(perfItem?.tooltip && !/cache/i.test(perfItem.tooltip) && !perfItem.tooltip.includes('\n'))
    assert.equal(perfItem.tone, 'neutral')
    assert.ok(dailyItem?.tooltip && !dailyItem.tooltip.includes('\n'))
    assert.equal(dailyItem.tooltip.includes('req(s)'), true)
    assert.equal(dailyItem.tooltip.includes('Uncached'), true)
    await svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker detects active chat tab switches within the same workspace', async () => {
  const dir = createTempDir('orca-cap-tab-switch-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const convDir = join(orcaDataDir, 'agy-sessions', 'prof1', 'conversations')
    const profileDir = join(orcaDataDir, 'profiles', 'local-default')
    mkdirSync(convDir, { recursive: true })
    mkdirSync(profileDir, { recursive: true })

    writeFileSync(join(orcaDataDir, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'local-default' }))

    const nowSec = Math.floor(Date.now() / 1000)
    const writeConvDb = (name: string, startedAtSec: number, uncached: number, cached: number, responseId: string) => {
      const db = new DatabaseSync(join(convDir, `${name}.db`))
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, pbFieldBytes(1, buildDurationPb(startedAtSec, 0)))
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        buildGenRowPb({
          uncached,
          cached,
          thinking: 100,
          reply: 400,
          ttftSec: 1,
          streamSec: 4,
          model: 'Gemini 4 Neon',
          responseId,
          startedAtSec,
          lastStepIndex: 0,
          stepIndices: [0],
        }),
      )
      db.close()
    }

    // conv-1 is newer than conv-2, so without active tab tracking conv-1 would always win.
    writeConvDb('conv-1', nowSec, 2_000, 8_000, 'resp-1')
    writeConvDb('conv-2', nowSec - 120, 4_000, 12_000, 'resp-2')

    const domainDb = new DatabaseSync(join(orcaDataDir, 'agent-session-domain.db'))
    domainDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        adopted_native_id TEXT GENERATED ALWAYS AS (
          CASE
            WHEN json_valid(record_json) THEN COALESCE(
              json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId'),
              json_extract(record_json, '$.providerHandleChain[#-1].handle.sessionId'),
              json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId')
            )
          END
        ) VIRTUAL
      );
    `)
    const insertDomain = domainDb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
    insertDomain.run(
      's1',
      JSON.stringify({
        location: { workspaceId: 'repo::E:/ws' },
        provider: 'antigravity',
        createdAt: (nowSec - 10) * 1000,
        updatedAt: nowSec * 1000,
        providerHandleChain: [{ handle: { nativeId: 'conv-1' } }],
      }),
    )
    insertDomain.run(
      's2',
      JSON.stringify({
        location: { workspaceId: 'repo::E:/ws' },
        provider: 'antigravity',
        createdAt: (nowSec - 150) * 1000,
        updatedAt: (nowSec - 120) * 1000,
        providerHandleChain: [{ handle: { nativeId: 'conv-2' } }],
      }),
    )
    domainDb.close()

    const profileDbPath = join(profileDir, 'profile-state.db')
    const profileDb = new DatabaseSync(profileDbPath)
    profileDb.exec('CREATE TABLE profile_state_document_parts (domain TEXT NOT NULL, part_key TEXT NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY (domain, part_key));')
    const insertPart = profileDb.prepare('INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, ?, ?, ?)')
    insertPart.run('workspaceSession', '["activeWorktreeId"]', 0, JSON.stringify('repo::E:/ws'), 'h1')
    insertPart.run('workspaceSession', '["activeGroupIdByWorktree","repo::E:/ws"]', 1, JSON.stringify('g1'), 'h2')
    insertPart.run('workspaceSession', '["tabGroups","repo::E:/ws"]', 2, JSON.stringify([{ id: 'g1', activeTabId: 'structured-agent-session-s1' }]), 'h3')
    insertPart.run(
      'workspaceSession',
      '["unifiedTabs","repo::E:/ws"]',
      3,
      JSON.stringify([
        { id: 'structured-agent-session-s1', entityId: 's1', contentType: 'agent-session' },
        { id: 'structured-agent-session-s2-tab', entityId: 's2', contentType: 'agent-session' },
      ]),
      'h4',
    )
    profileDb.close()

    const panelEvents: { event: string; payload: unknown }[] = []
    const fakeOrca = {
      api: { major: 1, minor: 10 },
      host: {
        call: async (method: string) => {
          if (method === 'statusBar.update') return { ok: true }
          if (method === 'workspace.readContext') return { workspaceId: 'identity:wt2:local:1234', branch: 'main', displayName: 'ws', terminals: [] }
          if (method === 'workspace.list') {
            return {
              workspaces: [{ id: 'identity:wt2:local:1234', kind: 'worktree', name: 'ws', path: 'E:/ws', branch: 'main', hostId: 'local' }],
              truncated: false,
            }
          }
          if (method === 'agent.listSessions') return { sessions: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          return {}
        },
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      panels: {
        handle: () => ({ dispose() {} }),
        post: (event: string, payload: unknown) => {
          panelEvents.push({ event, payload })
        },
      },
      storage: {
        async get() { return null },
        async set() {},
        async delete() {},
        async keys() { return [] },
        onDidChange() { return { dispose() {} } },
      },
      settings: {
        async get() { return {} },
        async set() {},
        onDidChange() { return { dispose() {} } },
      },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      grantedCapabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own', 'settings:own'],
      log() {},
    }

    const svc = new PulseWorkerService(fakeOrca as never, {
      roots: {
        orcaDataDir,
        agyOrcaDir: join(orcaDataDir, 'agy-sessions'),
        agyIdeDirs: [],
        codexDirs: [],
        claudeDirs: [],
      },
      enableTimer: false,
    })

    await svc.start()
    const initialState = await svc.refresh({ forceRescan: false, pushToPanels: false })
    assert.equal(initialState.activeSession?.nativeId, 'conv-1')
    assert.equal(initialState.activeSession?.workspaceName, 'ws')
    assert.equal(initialState.activeSession?.branch, 'main')

    // Switch active tab in the same workspace to s2 (conv-2).
    const profileDb2 = new DatabaseSync(profileDbPath)
    profileDb2
      .prepare('UPDATE profile_state_document_parts SET payload = ? WHERE domain = ? AND part_key = ?')
      .run(JSON.stringify([{ id: 'g1', activeTabId: 'structured-agent-session-s2-tab' }]), 'workspaceSession', '["tabGroups","repo::E:/ws"]')
    profileDb2.close()
    const future = new Date(Date.now() + 5_000)
    utimesSync(profileDbPath, future, future)

    panelEvents.length = 0
    ;(svc as unknown as { checkActiveTabChange(): void }).checkActiveTabChange()
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(panelEvents.length >= 1, true)
    const lastPush = panelEvents[panelEvents.length - 1]
    assert.equal(lastPush.event, 'telemetry.updated')
    assert.equal((lastPush.payload as { activeSession?: { nativeId?: string } }).activeSession?.nativeId, 'conv-2')

    const switchedState = await svc.refresh({ forceRescan: false, pushToPanels: false })
    assert.equal(switchedState.activeSession?.nativeId, 'conv-2')

    await svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detects network disconnect and retry counts across Antigravity steps and clears on resume', async () => {
  const dir = createTempDir('orca-cap-neterr-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const convDir = join(orcaDataDir, 'agy-sessions', 'prof1', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const dbPath = join(convDir, 'conv-err.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    const nowSec = Math.floor(Date.now() / 1000)

    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, pbFieldBytes(1, buildDurationPb(nowSec - 10, 0)))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 7, pbFieldBytes(1, buildDurationPb(nowSec - 2, 0)))

    const retryInfo1 = pbFieldBytes(3, 'EOF: connection reset by peer')
    const retryInfo2 = pbFieldBytes(3, 'ECONNRESET: socket hang up')
    const chatMeta = pbConcat(
      pbFieldBytes(9, pbFieldBytes(4, buildDurationPb(nowSec - 5, 0))),
      pbFieldVarint(14, 3),
      pbFieldBytes(17, retryInfo1),
      pbFieldBytes(17, retryInfo2),
      pbFieldBytes(21, 'Gemini 4 Neon'),
    )
    const errGenRow = pbConcat(pbFieldBytes(1, chatMeta), pbFieldVarint(2, 1))
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, errGenRow)
    db.close()

    const snapBefore = readAgyConversationSnapshot(dbPath, {
      id: 'agy-orca:conv-err:prof1',
      nativeId: 'conv-err',
      provider: 'antigravity-orca',
      title: 'Disconnect Test',
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(snapBefore.requestError.kind, 'network_error')
    assert.equal(snapBefore.requestError.retryCount, 3)

    const statusUpdates: { id: string; text?: string; icon?: string; tone?: string; tooltip?: string }[] = []
    const fakeOrca = {
      api: { major: 1, minor: 10 },
      host: {
        call: async (method: string, params?: unknown) => {
          if (method === 'statusBar.update') {
            statusUpdates.push(params as { id: string; text?: string; icon?: string; tone?: string; tooltip?: string })
            return { ok: true }
          }
          if (method === 'workspace.readContext') return null
          if (method === 'workspace.list') return { workspaces: [], truncated: false }
          if (method === 'agent.listSessions') return { sessions: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          return {}
        },
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      panels: { handle: () => ({ dispose() {} }), post: () => {} },
      storage: {
        async get() { return null },
        async set() {},
        async delete() {},
        async keys() { return [] },
        onDidChange() { return { dispose() {} } },
      },
      settings: {
        async get() { return {} },
        async set() {},
        onDidChange() { return { dispose() {} } },
      },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      grantedCapabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own', 'settings:own'],
      log() {},
    }

    const svc = new PulseWorkerService(fakeOrca as never, {
      roots: {
        orcaDataDir,
        agyOrcaDir: join(orcaDataDir, 'agy-sessions'),
        agyIdeDirs: [],
        codexDirs: [],
        claudeDirs: [],
      },
      enableTimer: false,
    })
    await svc.start()
    const perfItem = statusUpdates.find((item) => item.id === 'pulse-perf')
    assert.ok(perfItem?.text?.includes('Disconnected ×3'))
    assert.equal(perfItem.tone, 'danger')
    assert.equal(perfItem.icon, 'warning')
    await svc.stop()

    // Resume streaming on a later step clears the stale error & retry indicator.
    const db2 = new DatabaseSync(dbPath)
    db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 15, 8, pbFieldBytes(1, buildDurationPb(nowSec, 0)))
    db2.close()
    const snapAfter = readAgyConversationSnapshot(dbPath, {
      id: 'agy-orca:conv-err:prof1',
      nativeId: 'conv-err',
      provider: 'antigravity-orca',
      title: 'Disconnect Test',
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(snapAfter.requestError.kind, 'none')
    assert.equal(snapAfter.requestError.retryCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('converges usage scanning to Orca sessions only and resolves Codex speed + cwd workspace', async () => {
  const dir = createTempDir('orca-cap-orcaonly-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const agyIdeDir = join(dir, 'agy-ide', 'conversations')
    const codexDir = join(dir, 'codex-sessions')
    mkdirSync(orcaDataDir, { recursive: true })
    mkdirSync(agyIdeDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })

    // External Antigravity IDE conversation (must be excluded by default Orca-only settings).
    const extDb = new DatabaseSync(join(agyIdeDir, 'ext-ide-conv.db'))
    extDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    const nowSec = Math.floor(Date.now() / 1000)
    extDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, pbFieldBytes(1, buildDurationPb(nowSec, 0)))
    extDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenRowPb({
        uncached: 9_000,
        cached: 1_000,
        thinking: 100,
        reply: 200,
        ttftSec: 1,
        streamSec: 2,
        model: 'Gemini 4 Neon',
        responseId: 'ext-resp',
        startedAtSec: nowSec,
        lastStepIndex: 0,
        stepIndices: [0],
      }),
    )
    extDb.close()

    // External non-Orca Codex CLI session (must be excluded).
    writeFileSync(
      join(codexDir, 'rollout-2026-12-18T10-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl'),
      [
        JSON.stringify({ timestamp: '2026-12-18T02:00:00.000Z', type: 'session_meta', payload: { session_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', originator: 'codex_cli_rs', cwd: 'E:/external-cli' } }),
        JSON.stringify({ timestamp: '2026-12-18T02:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'high' } }),
        JSON.stringify({
          timestamp: '2026-12-18T02:00:05.000Z',
          ordinal: 2,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 0, output_tokens: 1_000, reasoning_output_tokens: 200, total_tokens: 51_000 },
              last_token_usage: { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 0, output_tokens: 1_000, reasoning_output_tokens: 200, total_tokens: 51_000 },
              model_context_window: 258_400,
            },
          },
        }),
      ].join('\n'),
    )

    // Orca-launched Codex session (must be included and matched to workspace by cwd).
    writeFileSync(
      join(codexDir, 'rollout-2026-12-18T10-05-00-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl'),
      [
        JSON.stringify({ timestamp: '2026-12-18T02:05:00.000Z', type: 'session_meta', payload: { session_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', originator: 'orca_desktop', cwd: 'E:/ws-codex/subpkg', git: { branch: 'feat/codex-speed' } } }),
        JSON.stringify({ timestamp: '2026-12-18T02:05:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'high' } }),
        JSON.stringify({ timestamp: '2026-12-18T02:05:02.000Z', type: 'event_msg', payload: { type: 'task_started', started_at: 1797559502 } }),
        JSON.stringify({ timestamp: '2026-12-18T02:05:04.000Z', type: 'event_msg', payload: { type: 'item_completed', content_token_count: 80, started_at_ms: 1797559503000, completed_at_ms: 1797559504000 } }),
        JSON.stringify({
          timestamp: '2026-12-18T02:05:05.000Z',
          ordinal: 4,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 12_000, cached_input_tokens: 9_000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 60, total_tokens: 12_300 },
              last_token_usage: { input_tokens: 12_000, cached_input_tokens: 9_000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 60, total_tokens: 12_300 },
              model_context_window: 258_400,
            },
          },
        }),
        JSON.stringify({ timestamp: '2026-12-18T02:05:06.000Z', type: 'event_msg', payload: { type: 'task_complete', time_to_first_token_ms: 1200, duration_ms: 4000, completed_at: 1797559506 } }),
      ].join('\n'),
    )

    const fakeOrca = {
      api: { major: 1, minor: 10 },
      host: {
        call: async (method: string) => {
          if (method === 'statusBar.update') return { ok: true }
          if (method === 'workspace.readContext') return { workspaceId: 'identity:wt2:local:codex-ws', branch: 'feat/codex-speed', displayName: 'ws-codex', terminals: [] }
          if (method === 'workspace.list') {
            return {
              workspaces: [{ id: 'identity:wt2:local:codex-ws', kind: 'worktree', name: 'ws-codex', path: 'E:/ws-codex', branch: 'feat/codex-speed', hostId: 'local' }],
              truncated: false,
            }
          }
          if (method === 'agent.listSessions') return { sessions: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          return {}
        },
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      panels: { handle: () => ({ dispose() {} }), post: () => {} },
      storage: {
        async get() { return null },
        async set() {},
        async delete() {},
        async keys() { return [] },
        onDidChange() { return { dispose() {} } },
      },
      settings: {
        async get() { return {} },
        async set() {},
        onDidChange() { return { dispose() {} } },
      },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      grantedCapabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own', 'settings:own'],
      log() {},
    }

    const svc = new PulseWorkerService(fakeOrca as never, {
      roots: {
        orcaDataDir,
        agyOrcaDir: join(orcaDataDir, 'agy-sessions'),
        agyIdeDirs: [agyIdeDir],
        codexDirs: [codexDir],
        claudeDirs: [],
      },
      enableTimer: false,
    })

    await svc.start()
    const state = await svc.refresh({ forceRescan: false, pushToPanels: false })
    assert.equal(state.sessions.length, 1)
    assert.equal(state.activeSession?.nativeId, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')
    assert.equal(state.activeSession?.workspaceName, 'ws-codex')
    assert.equal(state.activeSession?.branch, 'feat/codex-speed')
    assert.equal(state.activeSession?.generation.tps, 80)
    assert.equal(state.activeSession?.generation.ttft, 1.2)
    assert.equal(state.sessions[0].isActiveWorkspace, true)
    assert.equal(state.usage.days[0].requests, 1)
    assert.equal(state.usage.days[0].models.length, 1)
    await svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hides cache cooling state and concrete duration on stale multi-day idle sessions', async () => {
  const dir = createTempDir('orca-cap-stale-cache-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const convDir = join(orcaDataDir, 'agy-sessions', 'prof1', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const dbPath = join(convDir, 'conv-old.db')
    const oldSec = Math.floor(Date.now() / 1000) - 3 * 86_400
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, pbFieldBytes(1, buildDurationPb(oldSec, 0)))
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenRowPb({
        uncached: 2_000,
        cached: 8_000,
        thinking: 100,
        reply: 400,
        ttftSec: 1,
        streamSec: 4,
        model: 'Gemini 4 Neon',
        responseId: 'resp-old',
        startedAtSec: oldSec,
        lastStepIndex: 0,
        stepIndices: [0],
      }),
    )
    db.close()

    const statusUpdates: { id: string; text?: string; tone?: string; tooltip?: string }[] = []
    const fakeOrca = {
      api: { major: 1, minor: 10 },
      host: {
        call: async (method: string, params?: unknown) => {
          if (method === 'statusBar.update') {
            statusUpdates.push(params as { id: string; text?: string; tone?: string; tooltip?: string })
            return { ok: true }
          }
          if (method === 'workspace.readContext') return null
          if (method === 'workspace.list') return { workspaces: [], truncated: false }
          if (method === 'agent.listSessions') return { sessions: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          return {}
        },
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      panels: { handle: () => ({ dispose() {} }), post: () => {} },
      storage: {
        async get() { return null },
        async set() {},
        async delete() {},
        async keys() { return [] },
        onDidChange() { return { dispose() {} } },
      },
      settings: {
        async get() { return {} },
        async set() {},
        onDidChange() { return { dispose() {} } },
      },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      grantedCapabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own', 'settings:own'],
      log() {},
    }

    const svc = new PulseWorkerService(fakeOrca as never, {
      roots: {
        orcaDataDir,
        agyOrcaDir: join(orcaDataDir, 'agy-sessions'),
        agyIdeDirs: [],
        codexDirs: [],
        claudeDirs: [],
      },
      enableTimer: false,
    })
    await svc.start()
    const cacheItem = statusUpdates.find((item) => item.id === 'pulse-context')
    assert.equal(cacheItem?.text, '80%/80% · C0 · Tok 10.5K')
    assert.equal(cacheItem?.tone, 'neutral')
    assert.equal(cacheItem?.tooltip, 'Cache 80% / Sess 80% | Compact 0 | Tok 10.5K')
    await svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parses Orca Claude Code cwd, turn duration, explicit thinking, and disconnect errors', () => {
  const dir = createTempDir('orca-cap-claude-')
  try {
    const orcaDataDir = join(dir, 'orca')
    const claudeDir = join(dir, 'claude-projects', 'proj-a')
    mkdirSync(orcaDataDir, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })

    const orcaId = 'claude-orca-1'
    const extId = 'claude-ext-1'
    const orcaPath = join(claudeDir, `${orcaId}.jsonl`)
    const extPath = join(claudeDir, `${extId}.jsonl`)

    writeFileSync(
      extPath,
      JSON.stringify({ timestamp: '2026-12-19T01:00:00.000Z', type: 'user', cwd: 'E:/ext', message: { content: 'External' } }) + '\n',
    )

    writeFileSync(
      orcaPath,
      [
        JSON.stringify({
          timestamp: '2026-12-19T01:00:00.000Z',
          type: 'user',
          cwd: 'E:/ws-claude/app',
          gitBranch: 'feat/claude',
          message: { content: [{ type: 'text', text: '<system-reminder>skip</system-reminder>' }, { type: 'text', text: 'Audit cache' }] },
        }),
        JSON.stringify({
          timestamp: '2026-12-19T01:00:04.000Z',
          type: 'system',
          subtype: 'api_error',
          error: { message: 'ECONNRESET: socket hang up' },
          retryAttempt: 2,
        }),
        JSON.stringify({
          timestamp: '2026-12-19T01:00:08.000Z',
          type: 'system',
          subtype: 'turn_duration',
          durationMs: 8000,
        }),
      ].join('\n'),
    )

    const discovered = discoverSourceFiles(
      resolveSourceRoots({ orcaDataDir, agyOrcaDir: join(orcaDataDir, 'agy'), agyIdeDirs: [], codexDirs: [], claudeDirs: [claudeDir] }),
      { includeAgyOrca: false, includeAgyIde: false, includeCodex: false, includeClaude: true, orcaOnly: true, orcaSessionIds: new Set([orcaId]) },
    )
    assert.equal(discovered.files.length, 1)
    assert.equal(discovered.files[0].nativeId, orcaId)
    assert.equal(discovered.files[0].cwd, 'E:/ws-claude/app')
    assert.equal(discovered.files[0].gitBranch, 'feat/claude')

    const snapErr = readClaudeSnapshot(orcaPath, {
      id: `claude:${orcaId}`,
      nativeId: orcaId,
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(snapErr.title, 'Audit cache')
    assert.equal(snapErr.branch, 'feat/claude')
    assert.equal(snapErr.requestError.kind, 'network_error')
    assert.equal(snapErr.requestError.retryCount, 2)
    assert.equal(snapErr.turnMetrics?.duration, 8)
    assert.equal(snapErr.turnMetrics?.state, 'failed')

    // Valid assistant reply with explicit thinking_tokens clears the error and updates split.
    writeFileSync(
      orcaPath,
      [
        JSON.stringify({
          timestamp: '2026-12-19T01:00:00.000Z',
          type: 'user',
          cwd: 'E:/ws-claude/app',
          gitBranch: 'feat/claude',
          message: { content: 'Audit cache' },
        }),
        JSON.stringify({
          timestamp: '2026-12-19T01:00:04.000Z',
          type: 'system',
          subtype: 'api_error',
          error: 'ECONNRESET: socket hang up',
          retryAttempt: 2,
        }),
        JSON.stringify({
          timestamp: '2026-12-19T01:00:10.000Z',
          type: 'assistant',
          message: {
            id: 'msg_ok',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 0, output_tokens: 500, thinking_tokens: 120 },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-19T01:00:11.000Z',
          type: 'system',
          subtype: 'turn_duration',
          durationMs: 11_000,
        }),
      ].join('\n'),
    )
    const snapOk = readClaudeSnapshot(orcaPath, {
      id: `claude:${orcaId}`,
      nativeId: orcaId,
      workspaceId: null,
      workspaceName: null,
      branch: null,
    })
    assert.equal(snapOk.requestError.kind, 'none')
    assert.equal(snapOk.requestError.retryCount, 0)
    assert.equal(snapOk.generation.thinking, 120)
    assert.equal(snapOk.generation.reply, 380)
    assert.equal(snapOk.turnMetrics?.state, 'completed')
    assert.equal(snapOk.turnMetrics?.duration, 11)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status bar atomic elements support fine-grained selection, ordering, separators, tone modes, and stale safety', () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0)
  const today = localDay(nowMs)
  const active: ActiveSessionSnapshot = {
    id: 'agy-orca:s1:prof1',
    nativeId: 's1',
    provider: 'antigravity-orca',
    title: 'Customize bar',
    workspaceId: 'ws-1',
    workspaceName: 'ai-chat-capsule',
    branch: 'feat/custom-bar',
    model: 'Gemini 4 Hydrogen (High)',
    updatedAt: nowMs - 30_000,
    lastStepEpochMs: nowMs - 30_000,
    cacheMissCount: 2,
    context: {
      contextTokens: 160_000,
      maxContextTokens: 200_000,
      usedPct: 80,
      remainingTokens: 40_000,
      cachedIn: 144_000,
      uncachedIn: 16_000,
      turn0Tokens: 20_000,
      readTokens: 120_000,
      totalOutputTokens: 15_000,
      totalThinkingTokens: 5_000,
      compactionCount: 1,
      turn0PctOfLimit: 10,
      readPctOfLimit: 60,
      thinkPctOfLimit: 2.5,
      writePctOfLimit: 7.5,
      turn0PctOfUsed: 12.5,
      readPctOfUsed: 75,
      thinkPctOfUsed: 3.1,
      writePctOfUsed: 9.4,
    },
    ratios: {
      totalRead: 200_000,
      totalWrite: 20_000,
      uncachedRead: 40_000,
      cacheRead: 160_000,
      cacheWrite: 0,
      replyTokens: 14_000,
      thinkingTokens: 6_000,
      readSharePct: 90.9,
      writeSharePct: 9.1,
      readToWriteRatio: 10,
      uncachedReadSharePct: 66.7,
      uncachedWriteSharePct: 33.3,
      uncachedToWriteRatio: 2,
      replySharePct: 70,
      thinkingSharePct: 30,
      sessionCacheHitPct: 80,
      latestCacheHitPct: 90,
    },
    generation: {
      requestIndex: 4,
      ttft: 1.5,
      streaming: 4.5,
      duration: 6,
      output: 600,
      reply: 450,
      thinking: 150,
      tps: 100,
      decodeTps: 133.3,
    },
    avgTps: 92,
    tpsStdDev: 8,
    avgTtft: 1.8,
    minTtft: 1.1,
    maxTtft: 2.4,
    measuredSpeedRequests: 5,
    measuredTtftRequests: 5,
    turnMetrics: {
      state: 'completed',
      startedAtMs: nowMs - 45_000,
      endedAtMs: nowMs - 30_000,
      duration: 15,
      requestCount: 3,
      read: null,
      cachedRead: null,
      uncachedRead: null,
      write: null,
      thinking: null,
      waits: [1.5],
      waitingSinceMs: null,
    },
    requestError: { kind: 'none', retryAfter: '', retryCount: 0, raw: '' },
    recentRequests: [],
  }

  const usage: UsageSummaryPayload = {
    sourceFilter: 'all',
    generatedAt: nowMs,
    unreadFiles: 0,
    scannedFiles: 1,
    days: [
      {
        date: today,
        requests: 4,
        uncached: 20_000,
        cacheRead: 80_000,
        cacheWrite: 1_000,
        output: 5_000,
        thinking: 1_000,
        reply: 4_000,
        ttftSum: 6,
        ttftCount: 4,
        speedOutputSum: 1_000,
        speedDurationSum: 10,
        models: [],
      },
      {
        date: '2026-12-01',
        requests: 2,
        uncached: 10_000,
        cacheRead: 30_000,
        cacheWrite: 0,
        output: 2_000,
        thinking: 0,
        reply: 2_000,
        ttftSum: 0,
        ttftCount: 0,
        speedOutputSum: 0,
        speedDurationSum: 0,
        models: [],
      },
    ],
    undated: {
      requests: 1,
      uncached: 5_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1_000,
      thinking: 0,
      reply: 1_000,
      ttftSum: 0,
      ttftCount: 0,
      speedOutputSum: 0,
      speedDurationSum: 0,
    },
  }

  // Drop compaction and TTFT; add extra elements & pipe separator; removed context-limit IDs are ignored.
  const customSettings = normalizeSettings({
    statusContextElements: 'latestCache,sessionCache,cacheState,idleAge,usedPct,usedTokens,remainingTokens,rwRatio',
    statusPerfElements: 'alerts,tps,decodeTps,avgTps,stream,duration,latestOut,turnDuration,turnReqs',
    statusDailyElements: 'todayTotal,todayCachePct,todayRequests,todayCacheWrite,todayRwRatio,todayAvgTps,todayAvgTtft,monthTotal,allTotal',
    statusSeparator: 'pipe',
    contextToneMode: 'none',
  })
  assert.equal(normalizeSettings({ contextToneMode: 'context' }).contextToneMode, 'cache')
  assert.deepEqual(parseElementList('usedPct,usedTokens,remainingTokens', 'context'), ['latestCache', 'sessionCache', 'compaction', 'sessionTokens'])
  const items = buildStatusBarItems({ activeSession: active, usage, settings: customSettings }, nowMs)
  const [ctxItem, perfItem, dailyItem] = items
  assert.equal(ctxItem.text, '90%/80% | Fresh | 30s | R:W 10.0:1')
  assert.equal(ctxItem.tone, 'neutral')
  assert.equal(perfItem.text, '100 tok/s | Dec 133/s | Avg 92/s | Str 4.5s | Dur 6.0s | Out 600 | Turn 15.0s | 3 req')
  assert.equal(dailyItem.text, 'Today 106K | C:79% | 4r | CW 1.0K | R:W 20.2:1 | Avg 100/s | TTFT 1.5s | Mo 148K | All 154K')

  // Adjacent order matters: separated or reversed cache percentages render individually.
  const reversed = normalizeSettings({
    statusContextElements: 'sessionCache,latestCache,cacheMiss,readTokens,writeTokens,thinkTokens,newRwRatio,model,branch',
  })
  const revCtx = buildStatusBarItems({ activeSession: active, usage, settings: reversed }, nowMs)[0]
  assert.equal(revCtx.text, 'Sess 80% · Cache 90% · Miss 2 · In 200K · Out 20.0K · Thk 6.0K · New 2.0:1 · Gemini 4 Hydrogen (High) · feat/custom-bar')

  // Stale (>=60m) strictly hides both cacheState and idleAge even when explicitly enabled.
  const staleActive = { ...active, lastStepEpochMs: nowMs - 2 * 3_600_000 }
  const staleSettings = normalizeSettings({
    statusContextElements: 'latestCache,cacheState,idleAge,sessionTokens',
  })
  const staleCtx = buildStatusBarItems({ activeSession: staleActive, usage, settings: staleSettings }, nowMs)[0]
  assert.equal(staleCtx.text, 'Cache 90% · Tok 220K')
  assert.equal(staleCtx.tone, 'neutral')

  // Empty string disables all elements -> hidden, while undefined falls back to defaults.
  assert.deepEqual(parseElementList('', 'context'), [])
  assert.deepEqual(parseElementList(undefined, 'perf'), ['alerts', 'tps', 'ttft'])
  const emptySettings = normalizeSettings({
    statusContextElements: '',
    statusPerfElements: 'tps',
    showStatusContext: false,
  })
  assert.equal(emptySettings.statusContextElements, '')
  const hiddenItems = buildStatusBarItems({ activeSession: active, usage, settings: emptySettings }, nowMs)
  assert.equal(hiddenItems[0].visible, false)
  assert.equal(hiddenItems[1].text, '100 tok/s')

  // Previews still compute text when master switch is off (for live preview while configuring).
  const offCtxSettings = normalizeSettings({ showStatusContext: false })
  const previews = buildStatusBarPreviews({ activeSession: active, usage, settings: offCtxSettings }, nowMs)
  assert.equal(previews[0].visible, false)
  assert.equal(previews[0].text, '90%/80% · C1 · Tok 220K')

  // Disabling alerts hides disconnect label and resets tone to neutral.
  const errActive = {
    ...active,
    requestError: { kind: 'network_error' as const, retryAfter: '', retryCount: 3, raw: 'ECONNRESET' },
  }
  const noAlerts = normalizeSettings({ statusPerfElements: 'tps,ttft' })
  const noAlertPerf = buildStatusBarItems({ activeSession: errActive, usage, settings: noAlerts }, nowMs)[1]
  assert.equal(noAlertPerf.text, '100 tok/s · TTFT 1.5s')
  assert.equal(noAlertPerf.tone, 'neutral')

  // No active session only displays placeholders for selected perf elements.
  const tpsOnly = normalizeSettings({ ...DEFAULT_SETTINGS, statusPerfElements: 'alerts,tps' })
  const emptyPerf = buildStatusBarItems({ activeSession: null, usage, settings: tpsOnly }, nowMs)[1]
  assert.equal(emptyPerf.text, '-- tok/s')

  // Guardrail: every catalog element ID and preset ID has both zh-CN and en i18n keys.
  const i18nSrc = readFileSync(join(process.cwd(), 'panel', 'i18n.js'), 'utf8')
  for (const group of ['context', 'perf', 'daily'] as const) {
    for (const meta of STATUS_ELEMENT_CATALOG[group]) {
      const elMatches = i18nSrc.match(new RegExp(`\\bel_${meta.id}\\s*:`, 'g')) || []
      const tipMatches = i18nSrc.match(new RegExp(`\\belTip_${meta.id}\\s*:`, 'g')) || []
      assert.equal(elMatches.length, 2, `Missing i18n label for el_${meta.id}`)
      assert.equal(tipMatches.length, 2, `Missing i18n tooltip for elTip_${meta.id}`)
    }
    for (const preset of STATUS_ELEMENT_PRESETS[group]) {
      const matches = i18nSrc.match(new RegExp(`\\bpreset_${preset.id}\\s*:`, 'g')) || []
      assert.equal(matches.length >= 2, true, `Missing i18n label for preset_${preset.id}`)
    }
  }
})
