# Token Pulse for Orca (`token-pulse-orca`)

**English** | [简体中文](README.zh-CN.md)

> A local telemetry and token usage analytics plugin for **Orca**, built as a `trusted-worker` + HTML sidebar panel + customizable status bar items.
>
> Pure local read-only design: zero outbound network requests, no credential or account access, and no client injection.

## Features

- **Customizable Status Bar Items (`statusBarItems`)**
  - Three independently toggleable, reorderable status bar groups backed by **40 atomic base elements**, presets (`Minimal`, `Default`, `Speed+TTFT`, `Breakdown`, `Multi-period`, `Detailed`), **drag-and-drop reordering** (with `←/→` keyboard support), configurable delimiters (`·`, `|`, `/`, space), and cache color modes (`cache`, `none`), with live preview in the panel Settings tab.
  - **Context & Cache**: Defaults to `<latestCache%/sessionCache%> · C<compactions> · Tok <sessionTotal>` (e.g. `99%/95% · C1 · Tok 73.3M`), plus optional elements (`cacheState`, `idleAge`, `cacheMiss`, `readTokens`, `writeTokens`, `thinkTokens`, `rwRatio`, `newRwRatio`, `model`, `branch`). Inaccurate provider-limit context percentages are omitted so all displayed metrics reflect real API usage. Idle `>= 60m` stays neutral with stale state/age hidden; forked sessions count only post-fork usage.
  - **Speed & Latency**: Defaults to alerts + latest `tok/s` + `TTFT`, plus optional `decodeTps`, `avgTps`, `avgTtft`, `stream`, `duration`, `latestOut`, `latestReply`, `latestThink`, `turnDuration`, `turnReqs`.
  - **Usage Totals**: Defaults to `Today <total> · C:<hit%>`, plus optional `todayRequests`, `todayUncached`, `todayCacheRead`, `todayCacheWrite`, `todayOutput`, `todayRwRatio`, `todayAvgTps`, `todayAvgTtft`, `weekTotal`, `monthTotal`, `allTotal`.
- **Session Telemetry (`Statistics / 统计`)**
  - Auto-follows the focused Orca workspace and active chat tab, or manually pin any local session.
  - **Context Composition**: Compaction-aware 4-segment breakdown (`turn0`, `read`, `think`, `write`) of active context tokens (without inaccurate client-overridden limit percentages).
  - **Read / Write Ratios**: Total Input (`Read`) vs Output (`Write`), Uncached New Input vs Output, and Reply vs Thinking split.
  - **Cache Ratio & Freshness**: Latest & cumulative session cache hit rate, cache read / uncached / cache write / miss counters, and idle state (stale idle ages are hidden after long inactivity).
  - **Token Speed & TTFT**: Latest `tok/s` (plus stream-only decode speed), `TTFT`, stream duration, total duration, session averages (`±σ`, min/max TTFT), current turn metrics, and recent-request trend chart.
- **Daily Usage & Model Classification**
  - Converged to **Orca-launched sessions** by default (`All`, `Antigravity`, `Codex`; `Claude` tab appears when the Orca Claude Code source is enabled).
  - Summary cards (`Today`, `This Week`, `This Month`, `All Time`) with Cache Hit %.
  - 24-week Daily / Weekly Activity Heatmap with hover breakdowns.
  - Stacked Daily / Weekly / Monthly Bar Chart and Model Family Ranking (with effort-tier breakdown, Cache %, R:W ratio, avg `tok/s`, and avg `TTFT`).
  - Expandable Daily Ledger with CSV & JSON export.
- **Bilingual UI**: Supports `auto` (follow Orca), `zh-CN`, and `en`.

## Local Telemetry Sources (Read-Only)

- **Orca Antigravity** *(enabled by default)*: `%APPDATA%/orca/agy-sessions/*/conversations/*.db` (plus `agent-session-domain.db` / `conversation_summaries.db` / `profile-state.db`)
- **Orca Codex** *(enabled by default)*: Plain `.jsonl` logs under `%APPDATA%/orca/codex-runtime-home/home/sessions` and `~/.codex/sessions`, filtered strictly to Orca sessions (excludes standalone CLI logs, `.jsonl.zst` archives, `auth.json`, `config.toml`, and internal SQLite DBs)
- **Orca Claude Code** *(off by default)*: `~/.claude/projects/**/*.jsonl` (and `~/.config/claude/projects/**/*.jsonl`), filtered strictly to Orca sessions
- **Antigravity IDE / CLI History** *(off by default)*: `~/.gemini/antigravity/conversations/*.db` and `~/.gemini/antigravity-cli/conversations/*.db`

## Privacy & Security

- Performs **0** external HTTP/WebSocket/RPC requests and never probes or injects into host processes.
- Does **not** read OAuth tokens, API keys, emails, account IDs, or credentials (`auth.json`, `config.toml`, CSRF tokens, etc.).
- Strips conversation bodies and sensitive metadata during JSONL header/event parsing.
- Uses Orca's official plugin APIs (`workspace:read`, `agent:read`, `history:read`, `storage:own`, `settings:own`).

## Install from Git

Install directly in Orca:

```bash
orca plugin install bayunCC/token-pulse-orca
# Or pin a release tag:
orca plugin install bayunCC/token-pulse-orca@v0.2.0
```

Because this plugin runs a `trusted-worker`, Orca will display its requested capabilities and ask you to approve its fingerprint (`--approve ap1-...`) before enabling it.

## Development & Verification

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
orca plugin release-entry . --json
```

## Credits

- Telemetry layout and feature concepts were inspired by [Lumidarin/agy-capsule](https://github.com/Lumidarin/agy-capsule), independently reimplemented here as a pure local read-only Orca plugin.

## License

[MIT](./LICENSE)
