# Token Pulse for Orca (`token-pulse-orca`)

[English](README.md) | **简体中文**

> 为 **Orca** 打造的本地遥测与 Token 用量统计插件，采用 `trusted-worker` + HTML 侧边栏面板 + 可自定义实时状态栏项架构。
>
> 纯本地只读设计：零外网请求、不接触任何凭证与账号信息、不注入或篡改宿主进程。

## 功能特性

- **可自定义状态栏项（`statusBarItems`）**
  - 三组独立可开关、可排序的状态栏区域，内置 **40 个原子基础元素**、快捷预设（精简 / 默认 / 速度+延迟 / 今日明细 / 多周期 / 详细）、**拖拽排序**（支持聚焦后按 `←/→` 微调）、分隔符切换（`·` / `|` / `/` / 空格）与配色模式（缓存新鲜度 / 仅告警），并在设置面板提供实时预览。
  - **上下文与缓存**：默认显示 `<末次命中%/会话累计命中%> · C<压缩轮数> · Tok <当前对话总消耗>`，可扩展显示 `cacheState`、`idleAge`、`cacheMiss`、`readTokens`、`writeTokens`、`thinkTokens`、`rwRatio`、`newRwRatio`、`model`、`branch`（已移除无法反映 Orca 实际设置的上下文上限/百分比项）。闲置 `>= 60m` 保持灰态并强制隐藏状态文字与闲置时长；分叉对话仅计分支后消耗。
  - **速度与延迟**：默认显示异常告警 + 最近一次 `tok/s` + `TTFT`，可扩展显示 `decodeTps`、`avgTps`、`avgTtft`、`stream`、`duration`、`latestOut`、`latestReply`、`latestThink`、`turnDuration`、`turnReqs`。
  - **用量统计**：默认显示 `Today <总量> · C:<命中率%>`，可扩展显示今日请求次数、新输入、缓存读取/写入、输出、读写比、均速/均 TTFT 及本周/本月/历史总量。
- **当前对话遥测（`统计 / Statistics`）**
  - 自动跟随当前激活的 Orca 工作区与对话标签页，也支持手动固定任意本地会话。
  - **上下文构成**：支持压缩周期感知的四段拆分（基线 / 读取 / 思考 / 回复），展示真实上下文 Token 组成（不展示与 Orca 实际设置可能不符的上限占比）。
  - **读写比例**：总输入（`Read`）与输出（`Write`）比、新增未缓存输入与输出比、回复与思考占比。
  - **缓存命中率与冷却状态**：末次与累计命中率、缓存读取 / 未缓存 / 缓存写入 / 未命中统计；长期闲置后自动隐藏陈旧的闲置时长。
  - **Token 速度与 TTFT**：最近一次 `tok/s`（含纯流式 decode 速度）、`TTFT`、流式耗时、总耗时、会话均值（`±σ`、最小/最大 TTFT）、当前 Turn 指标及近期请求趋势图。
- **每日用量与模型分类**
  - 默认收敛为**仅统计 Orca 启动的会话**（筛选：`全部`、`Antigravity`、`Codex`；开启 Orca Claude Code 数据源后自动出现 `Claude`）。
  - 汇总卡片（今日、本周、本月、累计）及缓存命中率。
  - 24 周日 / 周活跃热力图，悬浮查看四段明细。
  - 日 / 周 / 月堆叠柱状图与模型家族排行（含推理档位细分、缓存命中率、`R:W` 比例、平均 `tok/s` 与平均 `TTFT`）。
  - 可展开的每日账本，支持导出 CSV 与 JSON。
- **中英文界面**：插件面板支持 `跟随 Orca`、`简体中文`、`English`。

## 本地数据源（只读）

- **Orca Antigravity** *（默认开启）*：`%APPDATA%/orca/agy-sessions/*/conversations/*.db`（以及 `agent-session-domain.db` / `conversation_summaries.db` / `profile-state.db`）
- **Orca Codex** *（默认开启）*：`%APPDATA%/orca/codex-runtime-home/home/sessions` 与 `~/.codex/sessions` 下的明文 `.jsonl` 日志，严格过滤为 Orca 会话（排除外部独立 CLI 会话、`.jsonl.zst` 压缩归档、`auth.json`、`config.toml` 及内部 SQLite 数据库）
- **Orca Claude Code** *（默认关闭）*：`~/.claude/projects/**/*.jsonl`（及 `~/.config/claude/projects/**/*.jsonl`），严格过滤为 Orca 会话
- **Antigravity IDE / CLI 历史** *（默认关闭）*：`~/.gemini/antigravity/conversations/*.db` 与 `~/.gemini/antigravity-cli/conversations/*.db`

## 隐私与安全

- 对外网产生 **0** 次 HTTP / WebSocket / RPC 请求，不探测或注入任何宿主进程。
- **不读取** OAuth Token、API Key、邮箱、账号 ID 或凭证文件（`auth.json`、`config.toml`、CSRF Token 等）。
- 解析 JSONL 头部与事件时剥离对话正文与敏感元数据。
- 仅使用 Orca 官方插件权限（`workspace:read`、`agent:read`、`history:read`、`storage:own`、`settings:own`）。

## 通过 Git 安装

直接通过 Orca 安装：

```bash
orca plugin install bayunCC/token-pulse-orca
# 或指定版本标签：
orca plugin install bayunCC/token-pulse-orca@v0.2.0
```

由于插件运行 `trusted-worker`，首次安装时 Orca 会展示申请的权限并要求你确认指纹（`--approve ap1-...`）。

## 开发与验证

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
orca plugin release-entry . --json
```

## 致谢

- 遥测展示与功能思路受 [Lumidarin/agy-capsule](https://github.com/Lumidarin/agy-capsule) 启发，本仓库在此基础上面向 Orca 以纯本地只读架构独立实现。

## 开源协议

[MIT](./LICENSE)
