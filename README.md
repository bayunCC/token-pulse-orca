# AI Chat Capsule (`ai-chat-capsule`)

**English** | [简体中文](README.zh-CN.md)

> A local telemetry and token usage analytics plugin for **Orca**, built as a `trusted-worker` + HTML sidebar panel + live status bar capsules.
>
> Pure local read-only design: zero outbound network requests, no credential or account access, and no client injection.

## Features

- **Status Bar Capsules (`statusBarItems`)**
  - **Cache & Session Token Capsule**: Displays `<latestCache%/sessionCache%> · C<compactions> · Tok <sessionTotal>` (e.g. `99%/95% · C1 · Tok 73.3M`). Color reflects cache freshness/alerts (green = fresh, yellow = expiring / retrying, red = recently cold / error, neutral = idle `>= 60m` without stale timer text). Forked sessions count only post-fork token usage.
  - **Speed, TTFT & Alert Capsule**: Latest request generation speed (`tok/s`) and `TTFT` latency, switching to highlighted warnings/errors on disconnect, timeout, `429` rate limit, retries, or slow waits.
  - **Today Usage Capsule**: Today's total token usage and cache hit rate across active models.
- **Session Telemetry (`Statistics / 统计`)**
  - Auto-follows the focused Orca workspace and active chat tab, or manually pin any local session.
  - **Context Window Breakdown**: Compaction-aware 4-segment breakdown (`Turn0`, `Read`, `Think`, `Write`) with token counts, `% of limit`, and `% of used`.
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
orca plugin install bayunCC/ai-chat-capsule
# Or pin a release tag:
orca plugin install bayunCC/ai-chat-capsule@v0.1.0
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
