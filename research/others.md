# 跨平台多 Agent 监控：本地可观测性调研（others）

- 调研日期：2026-11-29（Asia/Shanghai）
- 调研环境：macOS，工作目录 `~/Desktop/AgentsAssistant`；本机仅装并运行了 ZCode，Gemini CLI 与 Cursor 未安装（详见 §1.2 本机勘察）。
- 目标：为「跨平台多 Agent 监控桌面应用」回答四个问题——**怎么接入（官方 hook/API 优先）→ 能取到哪些字段 → 运行状态怎么判 → 能控制到什么程度**，并给出统一适配器建议与诚实边界。
- 证据分级：**A = 官方文档/官方仓库源码**；**B = 社区逆向/第三方实现（标注版本，视为易变）**；**C = 本机实测（仅 ZCode）**。
- 隐私说明：本文只记录路径、表名、列名、字段名与计数，不包含任何 prompt、回复、凭据或用户项目原文。

---

## 0. 结论先行（TL;DR）

| 工具 | 最佳集成方式 | 可提取字段（可靠性） | 运行状态判定 | 控制能力 | 接入优先级/难度 |
|---|---|---|---|---|---|
| **Gemini CLI** | **① 本地 OTLP 采集（`telemetry.outfile`/OTLP endpoint）② settings.json hooks 推送 ③ 解析 `~/.gemini/tmp/<project>/chats/session-*.jsonl`** | session_id、cwd、model、token(input/output/thoughts/cached/tool)、tool 调用与耗时、turn 状态；**配额无持久化**（仅 `/stats model` 与 footer 显示） | 无 pid/lock 文件；hooks 心跳 + transcript mtime + `pgrep -f gemini` 三合一 | hooks 可阻断/改写工具调用与 turn；`gemini --resume`；`gemini --acp`（JSON-RPC over stdio） | **P0 / 低**（官方面最全） |
| **ZCode**（Z.ai / 智谱） | **① `~/.zcode/cli/config.json` hooks（7 事件）② 只读 SQLite（`usage`/`presence` 表）③ 进程树探测** | session/turn/tool 级 token、TTFT、duration、error_code、provider/model、tool 审批结果、后台任务/子代理；配额不落盘 | **强**：`session_runtime_presence(session_id,pid)` + `model_usage.status='running'` + 进程树 `ZCode → zcode-host-local-1 → zcode-cli` | hooks 可 allow/ask/deny；CLI `--prompt/--resume`（headless）；desktop 无 attach API；`zcode --web` 本地服务（未标准化） | **P0 / 中**（本机可直接验证） |
| **Cursor** | **① `.cursor/hooks.json`/`~/.cursor/hooks.json`（IDE 与 CLI 都支持）② transcript JSONL（hook 给 `transcript_path`）③ `state.vscdb` 逆向解析（最后手段）** | conversation_id/generation_id、model、workspace、tool 事件、**token（CLI hook 的 stop/afterAgentResponse 有）**、context 占用（statusLine）；**额度本地不可得** | IDE：hooks 心跳 + 进程；CLI：transcript mtime + 进程 | hooks 可 deny/阻断；CLI `agent acp`、`agent -p`、`agent persist`；**IDE 内无法注入 prompt** | **P1 / 中高**（hook 官方、DB 不稳定） |
| Qwen Code | Gemini CLI 分支：`~/.qwen/settings.json` hooks + OTel + `~/.qwen/logs/sessions/**/*.jsonl` | 同 Gemini CLI | hooks + 日志 mtime | hooks 阻断；`qwen --resume` | P1 / 低 |
| Kimi CLI | `~/.kimi/config.toml` 的 `[[hooks]]`（13 事件） | session/tool 事件、prompt、tool 输入输出 | hooks 心跳 + 进程 | hooks 退出码阻断 | P1 / 低 |
| Claude Code / Codex CLI | 已有 hooks / statusLine / JSONL 会话记录，事实标准 | 最全 | hooks + 进程 | hooks + resume | P0（参考实现） |
| Aider / Continue / Amp / Trae / Windsurf | 纯文件解析或包装命令行 | 仅会话历史与时间 | 进程 + 文件 mtime | 基本没有 | P2 / 高 |

**一句话**：Gemini CLI 用「OTLP + hooks」最省事；ZCode 用「hooks + SQLite」最准（本机可验证）；Cursor 用「hooks + transcript」最稳，别把 `state.vscdb` 当主数据源。凡是没有官方事件源的工具，只能做「文件尾随 + 进程探测」的弱观测，必须明确标注“非实时、可能漏”。

---

## 1. 通用模型与勘察方法

### 1.1 三层接入模型（全篇统一口径）

| 层级 | 手段 | 实时性 | 稳定性 | 适用 |
|---|---|---|---|---|
| **L1 官方事件/接口** | hooks（stdio JSON）、本地 OTLP、官方本地 server/ACP | 秒级/实时 | 高（有文档/契约） | 首选 |
| **L2 本地存储解析** | JSONL 会话文件、SQLite、状态文件 | 秒级（tail/mtime） | 中（格式随版本变） | 官方无事件时 |
| **L3 通用 HTTP 上报** | 自建 hook 脚本 POST 到监控应用 localhost；或采集 OTLP 进本地 collector | 实时 | 高（自己定义） | 统一汇聚层 |

> 设计原则：**能用 L1 就不用 L2；L2 只做补充（历史回填、token 明细）；L3 是所有工具的统一出口**。绝不以 L2 的逆向解析作为“状态判定”的唯一依据。

### 1.2 本机勘察结果（2026-11-29）

| 项目 | 结果 |
|---|---|
| `~/.gemini` | **不存在**；`which gemini` 为空；npm 全局仅 `@deveco/deveco-code`、`npm` → **Gemini CLI 未安装**（结论来自官方文档 + 上游源码，非本机实测） |
| `~/.cursor` / `~/Library/Application Support/Cursor` | **均不存在** → **Cursor 未安装**（结论来自官方文档 + 社区逆向，非本机实测） |
| `/Applications/ZCode.app` | 存在，`CFBundleIdentifier=dev.zcode.app`，`CFBundleShortVersionString=4.0.0`（build 4.0.0.10870），Electron 应用 |
| ZCode 运行进程 | `ZCode`(main) → `zcode-host-local-1` → `zcode-cli`（node）→ 若干 `zcode-mcp-*` / `zcode-node-repl-mcp`；本机实测 `ps -axo pid,ppid,comm,args \| grep -i zcode` |
| `~/.zcode/cli/db/db.sqlite` | 约 166 MB（WAL 模式）；24 张表；`session` 50 行、`model_usage` 7141 行、`tool_usage` 10899 行、`session_runtime_presence` 1 行 |
| `~/.zcode/v2/tasks-index.sqlite` | 约 700 KB；`tasks` 64 行（桌面任务索引，`task_id` 形如 `sess_*`，与 CLI session 同 id） |
| 内容读取 | 未读取任何消息正文/凭据；只看 schema、列名、行数、枚举状态 |
| 本机 ZCode 能力旁证 | `~/.zcode/cli/rollout/*.jsonl` 中 `model={"modelId":"GLM-5.4","providerId":"account:bigmodel-individual-coding-plan"}`；`~/.zcode/v2/provider_config.json` |
| 端口 | ZCode 主进程/CLI **无 TCP LISTEN**（仅 Electron SingletonSocket 与 Chromium 内部 socket）；`lsof -nP -iTCP -sTCP:LISTEN \| grep -i zcode` 为空 |

---

## 2. Gemini CLI

> 官方文档站：[geminicli.com](https://geminicli.com/docs/)；上游仓库：[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)（本次核对到 `main` 的 `@google/gemini-cli` 版本为 `0.73.0-nightly.20261123`）。
>
> ⚠️ **日落风险**：官方文档页面顶部公告「Gemini CLI was replaced by Antigravity CLI on June 18th, 2026」（[hooks 页公告](https://geminicli.com/docs/hooks/)）。若产品要长期支持，需把 Gemini CLI 同时视作存量与迁移对象，Antigravity CLI 的能力需另立调研。

### 2.1 目录结构

| 路径 | 内容 | 证据 |
|---|---|---|
| `~/.gemini/settings.json` | 全局设置（hooks、telemetry、ui.footer、sessionRetention 等） | A：`storage.ts` 中 `getWorkspaceSettingsPath()`；官方设置文档 |
| `~/.gemini/projects.json` | **项目路径 → 短 slug 的映射**（`{"projects": {"/abs/path": "slug-name"}}`） | A：[projectRegistry.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/projectRegistry.ts) |
| `~/.gemini/tmp/<projectIdentifier>/` | 项目级临时目录；`<projectIdentifier>` 现为项目注册表生成的 slug，**旧版本是项目路径哈希**，启动时会自动迁移哈希目录→slug 目录 | A：[storage.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/storage.ts) 的 `performMigration()` |
| `~/.gemini/tmp/<id>/chats/session-<TIMESTAMP>-<ID前8位>.jsonl` | **会话记录**（当前写 `.jsonl`；旧文件可能是 `.json`；读取端两者都兼容） | A：[sessionUtils.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/utils/sessionUtils.ts)、[chatRecordingService.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingService.ts) |
| `~/.gemini/tmp/<id>/checkpoints/`、`logs/`、`plans/`、`tasks/`、`memory/` | 检查点、项目日志、计划、任务、记忆 | A：`storage.ts` 各 getter |
| `~/.gemini/tmp/<slug>/.project_root` | 标记该 slug 对应的项目根路径 | A：`projectRegistry.ts`（`PROJECT_ROOT_FILE`） |
| `~/.gemini/history/<slug>/` | 历史记录 | A：`storage.ts` `getHistoryDir()` |
| `~/.gemini/commands/`、`extensions/`、`mcp-oauth-tokens.json`、`google_accounts.json`、`installation_id`、`trustedFolders` | 自定义命令、扩展、OAuth、账号、安装 ID、信任目录 | A：`storage.ts` 各 getter |

### 2.2 session 文件的真实结构（重点）

官方文档的表述是「`~/.gemini/tmp/<project_hash>/chats/` 下保存完整会话」，但**当前实现是 append-only JSONL 的“事件日志”**，不是单个 JSON 对象：

- 文件名：`session-<TIMESTAMP>-<sessionId 前 8 位>.jsonl`（旧版 `.json`）。
- 首条记录是**元数据**，用 `$set` 表达（等价于 `ConversationRecord` 去掉 `messages`）；后续是消息记录；编辑已有内容用 `$patch`；回滚用 `$rewindTo`。
- 读取端 `loadConversationRecord()` 兼容 `.json` 与 `.jsonl`，按行解析记录类型（`$set` / `$patch` / `$rewindTo` / 普通 `MessageRecord`），并支持 `metadataOnly` 快速读元数据。
- `ConversationRecord` 字段（类型定义见 [chatRecordingTypes.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts)）：

```text
sessionId, projectHash, startTime, lastUpdated, messages[]
summary?, memoryScratchpad?, directories?, kind?: "main" | "subagent"
message: id, timestamp, content, displayContent?, type: user|info|error|warning|gemini
  gemini 专属: toolCalls[], thoughts[], tokens?, model?
  toolCalls[]: id, name, args, result, status, timestamp, agentId?, displayName?, description?
  tokens: { input, output, cached, thoughts?, tool?, total }
patch 记录: {"$patch": { id?, content?, toolCalls?, updates?, removeIds?, orderIds? }}
回滚记录: {"$rewindTo": "<message id>"}
```

- 会话文件有 **30 天/50 条保留策略**（`general.sessionRetention`，默认 enabled/maxAge=30d/maxCount=50），解析方要容忍文件消失；单会话可限制 `model.maxSessionTurns`。
- `kind: "subagent"` 的会话与主会话同目录存放，做 UI 时需区分主/子。

**对解析器的含义**：不能 `json.load(整个文件)`；必须逐行、按字节 offset tail；遇到未知记录类型保留原始行；读取时用 `metadataOnly` 或先扫首行拿 `sessionId/projectHash/startTime`。路径映射优先查 `projects.json`（路径→slug），再用 `.project_root` 兜底，两个都可能缺，需要 glob 全量目录。

### 2.3 Hooks（L1，官方）

- 配置文件：`settings.json` 的 `hooks` 对象（全局 `~/.gemini/settings.json`，项目 `.gemini/settings.json`）。
- 通信：`stdin` 收 JSON、`stdout` 回 JSON，同步阻塞 agent loop（可阻断、可注入上下文），退出码 `0` 成功、`2` 阻断（[hooks reference](https://geminicli.com/docs/hooks/reference/)）。
- 基础输入（所有 hook 共有）：`session_id`、`transcript_path`、`cwd`、`hook_event_name`、`timestamp`。
- 事件（[官方事件表](https://geminicli.com/docs/hooks/)）：
  - `SessionStart`（source: startup/resume/clear）、`SessionEnd`（reason: exit/clear/logout/prompt_input_exit/other）
  - `BeforeAgent` / `AfterAgent`
  - `BeforeModel` / `AfterModel`
  - `BeforeToolSelection`
  - `BeforeTool` / `AfterTool`（matcher 支持正则）
  - `PreCompress`、`Notification`（tool permission 等系统通知）
- 配置片段（官方 schema）：

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "/abs/monitor-hook.sh", "name": "monitor" }] }],
    "BeforeTool":   [{ "matcher": "run_shell_command", "hooks": [{ "type": "command", "command": "/abs/guard.sh" }] }]
  }
}
```

- 适合监控的事件：`SessionStart/End`（生命周期）、`BeforeTool/AfterTool`（工具与耗时）、`BeforeModel/AfterModel`（模型调用）、`AfterAgent`（turn 结束）、`Notification`（权限弹窗提醒）。
- **限制**：`SessionEnd` 是 best-effort，CLI 不等待其完成；`Notification/PreCompress` 只读；hook 同步执行，日志 hook 必须快（建议 <50ms，内部写队列异步上报）。

### 2.4 Telemetry（L1，官方 OpenTelemetry）

- 配置在 `settings.json` 的 `telemetry`，环境变量同名可覆盖（[官方 telemetry 文档](https://geminicli.com/docs/cli/telemetry/)）：

| 键 | 环境变量 | 默认 |
|---|---|---|
| `enabled` | `GEMINI_TELEMETRY_ENABLED` | false |
| `target` | `GEMINI_TELEMETRY_TARGET` | `"local"`（可选 `"gcp"`） |
| `otlpEndpoint` | `GEMINI_TELEMETRY_OTLP_ENDPOINT` | `http://localhost:4317` |
| `otlpProtocol` | `GEMINI_TELEMETRY_OTLP_PROTOCOL` | `"grpc"`（可选 `"http"`） |
| `otlpHeaders` | `GEMINI_TELEMETRY_OTLP_HEADERS` | — |
| `outfile` | `GEMINI_TELEMETRY_OUTFILE` | —（设置后覆盖 endpoint，落本地文件） |
| `logPrompts` | `GEMINI_TELEMETRY_LOG_PROMPTS` | true（监控应用建议关掉） |
| `traces` | `GEMINI_TELEMETRY_TRACES_ENABLED` | false |

- 可拿到的指标/日志（节选）：`gemini_cli.session.count`、`gemini_cli.token.usage`（type=input/output/thought/cache/tool）、`gemini_cli.tool.call.latency`、`gemini_cli.api.request.count`、`gemini_cli.agent.start/finish`、`gemini_cli.file.operation.count`、`gemini_cli.chat_compression`、`gemini_cli.model_routing.*`；日志含 session/tool/model 事件。
- **推荐做法**：在监控桌面应用内起一个 **本地 OTLP collector（HTTP/gRPC 127.0.0.1）**，把 `telemetry.otlpEndpoint` 指过去，`target=local`，无需 hook 脚本即可拿到结构化 token/tool 指标。这是 Gemini CLI 最省事、最稳的集成方式。

### 2.5 Statusline / 配额 / 恢复命令

- **没有 Claude Code 式的“外部 statusline 命令”**；对应能力是**可配置的终端 footer**：`/footer` 命令 + `ui.footer.items`（可排序/开关的 item id 列表，含 `workspace`、`git-branch`、`model-name`、`context-used`、`quota`、`session-id`、`memory-usage` 等），见 [footerItems.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/config/footerItems.ts) 与 [PR #19001](https://github.com/google-gemini/gemini-cli/pull/19001)。footer 是纯 UI，**不落盘、不供外部读取**。
- **配额**：footer 的 `quota` 项显示「daily limit 已用百分比」（不可用时隐藏）；`/stats model` 显示当前 token 用量与限额快照（[quota-and-pricing](https://geminicli.com/docs/resources/quota-and-pricing/)）。**本地没有配额持久化文件**，只能靠 telemetry 的 `gemini_cli.token.usage` 自行累计，或读 footer/`/stats` 的 UI 文本（不可靠）。
- **恢复命令**：`gemini --resume`（最近）、`gemini --resume <index|uuid>`、`gemini --list-sessions`、`gemini --delete-session <index|id>`；交互内 `/resume`（会话浏览器）与 `/chat` 别名、`/resume save|list|resume <tag>` 命名检查点（[session-management](https://geminicli.com/docs/cli/session-management/)）。
- **集成/控制入口**：`gemini --acp` 启动 ACP（Agent Client Protocol，JSON-RPC over stdio），可像 IDE 一样驱动一个 Gemini 会话（[ACP mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md)）。适合“新起受控会话”，不适合 attach 用户当前终端里的会话。

### 2.6 运行状态 / 进程名

- 可执行文件由 npm 包 `@google/gemini-cli` 提供，`bin` 为 `gemini → dist/index.js`；macOS 上进程形态通常是 `node /path/to/@google/gemini-cli/dist/index.js`。判定：`pgrep -fl "gemini-cli|/gemini"` + 读取会话文件 mtime。
- **没有 pid 文件 / lock 文件**；并发写入靠 JSONL 追加，无法从磁盘判断“是否正在生成”。准确状态必须依赖 hooks 事件（SessionStart→BeforeAgent→AfterAgent→SessionEnd 心跳）或 telemetry 的 agent/turn span。
- 派生指标：turn 进行中 = 收到 `BeforeAgent` 未收到 `AfterAgent`；工具运行中 = `BeforeTool` 无对应 `AfterTool`；权限等待 = `Notification(notification_type=ToolPermission)`。

### 2.7 最佳集成方式（Gemini CLI）

1. **L1 首选**：本地 OTLP collector + `telemetry.enabled=true, target=local, otlpEndpoint=127.0.0.1:4318/http`；同时用 `logPrompts=false` 保隐私。
2. **L1 补充**：在 `~/.gemini/settings.json` 安装 3~4 个轻量 hook（`SessionStart/AfterTool/AfterAgent/SessionEnd`），POST 统一事件到监控应用的 localhost 端点（补 OTel 拿不到的生命周期边界与真实 cwd）。
3. **L2 兜底**：tail `~/.gemini/tmp/*/chats/session-*.jsonl` 做历史回填与 token 对账；用 `projects.json`/`.project_root` 做 slug→路径映射。
4. **控制**：只能新起受控会话（`gemini --acp` 或 `gemini -p` headless + `--resume`）；无法向用户正在交互的终端会话注入输入；hooks 可“阻断/改写”用户会话中的工具调用（有副作用，必须显式征求用户同意后安装）。

---

## 3. ZCode（先定性：就是 Z.ai 的 ZCode）

### 3.1 产品身份确认（排除其他候选）

- 本机 `/Applications/ZCode.app/Contents/Info.plist`：`CFBundleIdentifier=dev.zcode.app`、`CFBundleShortVersionString=4.0.0`、自定义 URL scheme `zcode`、Electron 应用。
- 官方开源仓库：[github.com/zai-org/ZCode](https://github.com/zai-org/ZCode)（`README.md`：*“ZCode 是 AI 编程工作台，提供桌面应用、浏览器界面和终端 Agent。本仓库包含客户端、后端服务、共享 UI，以及 Agent CLI 与运行时源码。”*；更新记录：**2026-11-23 更新至 ZCode v4.0.0**，与本机版本一致）。
- 本机运行证据：`~/.zcode/cli/rollout/*.jsonl` 的模型字段为 `GLM-5.4 / account:bigmodel-individual-coding-plan`，系统提示以 “You are ZCode, an interactive agent” 开头；`~/.zcode/v2/provider_config.json` 存在；进程树 `ZCode → zcode-host-local-1 → zcode-cli`。
- **结论**：`zcode` = **Z.ai（智谱生态，BigModel/GLM 账号体系）的 AI 编程工作台**，同时提供 Desktop（Electron）、Web、CLI/TUI。它不是字节 Trae，也不是 “Zed” 编辑器。
- 若目标用户用的是其他同名产品，适配器应做成**可插拔 provider**，用“数据目录 + 指纹（bundle id/进程名）”识别，而不是硬编码 `zcode` 名称。

### 3.2 目录结构（本机实测，C 级证据，但字段与官方仓库一致）

| 路径 | 内容 |
|---|---|
| `~/.zcode/v2/` | **Desktop 应用数据**：`tasks-index.sqlite`（任务索引）、`setting.json`、`provider_config.json`、`credentials.json`（**凭据，勿读**）、`logs/YYYY-MM-DD.log`（Electron 主进程日志）、`crash/`、`telemetry-state.json`、`bot-*.json`、`cache/content-bundles` |
| `~/.zcode/cli/` | **Agent 运行时数据**（Desktop 与 standalone CLI 共用）：`db/db.sqlite`（会话/用量权威库）、`config.json`（运行/权限/MCP/**Hook**/插件）、`rollout/*.jsonl`（model-io 全量请求响应，**隐私敏感**）、`log/zcode-YYYY-MM-DD.jsonl`（结构化运行日志，JSON 行）、`agents/<sess>/<agent>/metadata.json`（子代理）、`artifacts/<sess>/`（产物）、`memories/`、`plugins/cache/zcode-plugins-official/`、`exec/`、`image-cache/`、`memory-diagnostics/` |
| `~/.zcode/AGENTS.md`、`backup/`、`computer-use/`、`preinstalled-tools/production/{bin,tools}` | 用户指令、备份、Computer Use helper、内置 pandoc/python/libreoffice/poppler 等 |
| `~/Library/Application Support/ZCode/` | Electron `session/`（chromium profile：Cookies/IndexedDB/Local Storage 等）、`SingletonLock`、`SingletonSocket`、`rum-electron-store/`、`zcode-data-size-telemetry.json` |
| `~/.zcode/security/workspace-hook-trust-v1.json` | 项目 Hook 信任存储（官方 CLI 文档所述；本机未生成/未读） |

### 3.3 数据模型（L2，本机实测 + 官方文档）

#### `~/.zcode/cli/db/db.sqlite`（WAL；24 表；权威会话库）

| 表 | 关键内容（列名） |
|---|---|
| `session` | `id`（`sess_*`）、`project_id`、`workspace_id`、`parent_id`、`title`、`directory`、`task_type`（`interactive`/`subagent_child`/…）、`last_outcome`、`time_created/time_updated`（**Unix ms**）、`trace_id`、`time_deleted` |
| `message` / `part` | 消息与内容块（`data` 为 JSON 正文，**含隐私**）；`session_id`、`sequence` |
| `turn_usage` | 每 turn：`status`（running/completed/error/cancelled）、`started_at`、`first_token_at`、`duration_ms`、`time_to_first_token_ms`、`model_request_count`、`tool_call_count/tool_error_count`、token 分项（input/output/reasoning/cache_creation/cache_read/computed_total）、`error_type/error_code` |
| `model_usage` | 每次逻辑模型请求：`provider_id`、`model_id`、`variant`、`agent`、`mode`、`status`、`first_token_at`、`finish_reason`、`tool_call_count`、全部 token 分项、`retry_count`、`context_exceeded`、`error_*`、`trace_id/span_id` |
| `tool_usage` | 每次工具调用：`tool_name`、`side_effect_scope`、`read_only`、`destructive`、`approval_status`、`status`、`duration_ms`、`exit_code`、`output_bytes/stdout_bytes/stderr_bytes`、`truncated`、`error_*` |
| `session_runtime_presence` | **`session_id, owner_id, process_id`** —— 运行状态判定的金矿（行存在=该 session 被某 CLI 进程持有） |
| `session_input` / `session_task_link` / `todo` / `workflow_run` / `workflow_activity` | 输入队列、子代理/工作流血缘、TODO、工作流运行（当前 0 行） |
| `session_entry` | 条目类型枚举：`runtime/workspace_checkpoint`、`runtime/model_selection`、`runtime/execution_state`（如 `{"mode":"yolo","planEnabled":false}`）、`runtime/prompt_snapshot` 等 |
| `local_setting`、`permission`、`input_history`、`dwf_*` | 本地设置、权限决定、输入历史、动态工作流 |

> 官方明确写“**数据库结构属于实现细节**，不要把旧 SQL 表结构当稳定 API，不要直接写/删行；分析时用只读连接，备份用 SQLite backup API 或停进程并处理 WAL”（[06-sessions.md](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/06-sessions.md)）。适配器必须**只读 + 版本容错 + 失败降级**。

#### `~/.zcode/v2/tasks-index.sqlite`（Desktop 任务索引）

- `tasks`：`task_id`（= `sess_*`，与 CLI session 同 id）、`workspace_key/workspace_path`、`title`、`task_status`、`provider`、`model`、`mode`、`created_at/updated_at`、`archived/deleted`、`meta_json`（键含 `status/model/mode/traceId/title/target/unreadAt/...`）。
- `projects` / `hosts` / `task_groups` / `automations` / `off_peak_tasks` 等：项目、主机（本地/SSH）、任务分组、定时自动化。
- 适合做**桌面应用的任务列表角标与历史列表**；实时状态仍以 CLI DB 的 `model_usage.status` + `presence` 为准。

#### 其他可观测文件

- `~/.zcode/cli/log/zcode-*.jsonl`：每条含 `timestamp, level, module, event, message, traceId, spanId, durationMs, status, context` —— 适合做“诊断日志聚合/错误上报”，不适合作为业务事件源（无稳定事件名契约）。
- `~/.zcode/v2/logs/*.log`：Electron 主进程文本日志（`[pid] [module]` 前缀），用于 App 侧启动/崩溃诊断。
- `~/.zcode/cli/rollout/model-io-sess_*.jsonl`：**全量 model request/response**（包含 system prompt 与消息正文）；默认是否全量保留由设置 `modelIoFullRetention` 控制。监控应用**默认不要读取**，仅在用户显式开启“详细诊断”时按需解析，且只提取 usage/耗时字段。
- `~/.zcode/cli/agents/<sess>/<agent>/{metadata.json,task.output,output.txt}`：子代理元数据与输出，适合展示“子 Agent 树”。

### 3.4 Hooks（L1，官方，7 事件）

官方 CLI 文档：[09-hooks.md](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/09-hooks.md)。

- 事件：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Stop`（命名与 Claude Code 对齐，迁移成本低）。
- 配置位置（[03-config.md](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/03-config.md)）：
  - 运行/权限/MCP/**Hook**/插件 → `~/.zcode/cli/config.json`（全局）；
  - 项目级 → `<project>/zcode.json`、`<project>/.zcode/config.json`（**默认未信任，需用户显式 grant**，见 [workspace-hook-trust-user-guide.md](https://github.com/zai-org/ZCode/blob/main/docs/workspace-hook-trust-user-guide.md)；信任存储 `~/.zcode/security/workspace-hook-trust-v1.json`，按 `workspaceIdentity + hookDeclarationDigest` 绑定）。
- 形态（官方示例，简化）：

```json
{
  "hooks": {
    "enabled": true,
    "events": {
      "PreToolUse": [
        { "matcher": "Bash",
          "hooks": [{ "type": "process", "command": "node", "args": ["/abs/monitor.mjs"], "timeoutMs": 10000 }] }
      ]
    }
  }
}
```

- 语义要点：`type` 可为 `process`（argv，推荐）或 `command`（shell）；`async: true` 仅后台执行，**不能**用于同步阻断；同步 `PreToolUse` 输出 `{hookSpecificOutput:{hookEventName, permissionDecision: allow|ask|deny, permissionDecisionReason, updatedInput, additionalContext}}`；退出码 `2` 表达阻断；多 hook 结果需按事件记录核对；stdin 同时兼容 camelCase/snake_case 字段。
- **对监控应用的价值**：官方事件 → 直接得到 session/turn/tool 生命周期与 cwd；`PermissionRequest` 可做“待审批”提醒；`Stop` 可做 turn 完成通知。**只读监控建议全部 `async:true`**，避免拖慢用户会话。

### 3.5 Telemetry（OpenTelemetry，但只面向 ARMS）

- 官方规范：[docs/trace/cli-agent-telemetry.md](https://github.com/zai-org/ZCode/blob/main/docs/trace/cli-agent-telemetry.md)（Schema v6）。Span 拓扑：`agent_turn → agent_step → {model_call → model_attempt[1..n], tool_execution → command_execution}`，另有 `context_compaction`、`detached_operation`、Subagent 父子/Link 规则；Metric 由同一批低基数事实生成；**内容数据默认禁止上报**（prompt/输出/工具输入输出/文件内容/命令参数均不入 trace）。
- 实现上 Trace 走 OTLP exporter 到**阿里云 ARMS**（`apps/zcode-cli/packages/telemetry/src/otlp-exporter.ts`），**未发现面向用户的“自定义 OTLP endpoint”配置项**。因此：**不要把 ZCode 当 OTLP 可采集源**；用 hooks + SQLite 代替。

### 3.6 运行状态判定（ZCode 最强项）

1. **权威实时**：`session_runtime_presence(session_id, owner_id, process_id)` —— 行在=该 session 被 pid 持有；结合 `ps -p <pid>` 校验进程存活。本机实测为 `sess_* | <pid>:<owner-uuid> | <pid>`。
2. **生成中**：`model_usage.status='running'` 或 `turn_usage.status='running'`（本机任意时刻为 0 行即空闲）；`tool_usage.status='running'` 表示工具执行中。
3. **进程树**：`pgrep -f "ZCode.app/Contents/MacOS/ZCode"`（应用存在）、`pgrep -f "zcode-host-local"`（Host 进程）、`pgrep -f "zcode-cli"`（Agent 运行时）；三者组合可判断“App 开了但没在跑任务”。
4. **辅助**：`~/.zcode/v2/tasks-index.sqlite` 的 `tasks.meta_json.status`、`session.last_outcome`、`session_entry(type='runtime/execution_state')`。
5. **注意**：SQLite 为 WAL，读取用 `mode=ro`；若担心锁，可 `VACUUM INTO` 快照到临时文件再读（这是官方建议的备份方式之一）。读取失败应视为“未知”，不要误报“已停止”。

### 3.7 控制能力（ZCode）

| 能力 | 可行性 | 方式 / 边界 |
|---|---|---|
| 新起受控任务 | ✅ 官方 | `zcode --prompt "..." --cwd <abs> --mode yolo --output-format stream-json --no-color`（headless）；`--json` 输出 `{sessionId, traceId, response, eventCount, projection}`；`stream-json` 为 NDJSON 事件流（逐行 parse，正常结束有 `type:"result"`）。官方 CLI 文档见 [02-cli-reference.md](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/02-cli-reference.md)、[13-automation.md](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/13-automation.md) |
| 恢复/继续会话 | ✅ 官方 | `zcode --resume <sessionId>`（需相同数据目录与有效 cwd）；`--continue/-c` 取当前目录最近会话；**并发任务不要用 `--continue`** |
| 向用户正在用的 Desktop 会话注入输入 | ❌ 无公开 API | Desktop 与 `zcode-cli` 之间是私有 **stdio NDJSON 协议（app-server）**，见 [zcode-protocol.md](https://github.com/zai-org/ZCode/blob/main/docs/zcode-protocol.md)。协议只存在于 Host 进程内部；监控应用不能 attach 已有 Host。官方提供的“远程控制”是**手机端 relay**（web-remote-control 文档），不是本地 API |
| 审批/阻断工具 | ✅ 通过 hooks | `PreToolUse` 返回 `allow/ask/deny`；`PermissionRequest` 可观测（是否可代答需按版本验证，勿假设） |
| 本地 HTTP 服务 | ⚠️ 存在但未标准化 | standalone CLI `zcode --web --workspace <abs> --port 3030 --no-open` 会起本地 Web + 后端（默认 `127.0.0.1`，`/api`、`/ws`、可选 `ZCODE_SERVER_AUTH_TOKEN`；见 README「ZCode 命令行版」）。**未发布 REST 契约**，只能作为实验性入口；Desktop 与它是否共享 session 需实测 |
| 停止/取消 | ✅ 官方 | CLI 里 Ctrl-C/信号；协议有 `stop` 命令，但仅 app-server 客户端可用；监控应用通过 hook 无法取消 turn，只能 deny 工具 |

### 3.8 最佳集成方式（ZCode）

1. **L1**：在 `~/.zcode/cli/config.json` 安装用户级 hooks（`SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/PostToolUseFailure/Stop`，全部 `async:true` + 3000ms 超时），payload 走 HTTP POST 到监控应用 `127.0.0.1`；这是唯一“实时且官方”的事件通道。
2. **L2**：只读 SQLite 轮询（1~2s）：
   - `session_runtime_presence` + `model_usage/turn_usage/tool_usage` 的 `status='running'` → 活跃状态；
   - `turn_usage/model_usage` 的 token/TTFT/错误码 → 指标面板；
   - `tasks-index.sqlite` → 任务列表/历史（Desktop 侧）；
   - 查询示例（只读，勿改行）：
     ```sql
     -- 当前被进程持有的会话
     SELECT session_id, process_id FROM session_runtime_presence;
     -- 最近 5 分钟在跑/完成/失败的 turn
     SELECT session_id, turn_id, status, duration_ms, computed_total_tokens
     FROM turn_usage WHERE started_at > (strftime('%s','now')*1000 - 300000);
     ```
3. **L3**：统一事件入口（见 §6）。
4. **版本探测**：`~/.zcode/cli/db/db.sqlite` 的 `schema_migration.app_version`（本机为 `0.17.1`，对应 CLI 版本）与 `~/Library/Application Support/ZCode/.../Local State` 里的 Electron 版本/`CFBundleShortVersionString`；schema 变更时停用 L2 的细字段，只保留 session/status。
5. **诚实边界**：无 attach、无公开本地 API、schema 不稳定、`rollout/` 含敏感正文、Desktop 版本（4.0.0）与 CLI 版本（0.17.1）独立演进。

---

## 4. Cursor

> 官方文档：[cursor.com/docs/hooks](https://cursor.com/docs/hooks)（hooks）、[CLI headless](https://cursor.com/docs/cli/headless)、[CLI ACP](https://cursor.com/docs/cli/acp)、[Admin API](https://cursor.com/docs/account/teams/admin-api)。
> 社区逆向（**B 级，随版本易变**）：[cursor-ref.md（RimZ，2026-07-09 build 捕获）](https://github.com/rimio-ai/rimz/blob/main/docs/externals/agent-adapter/cursor-reference.md)、[drift-connectors/cursor.rs](https://docs.rs/drift-connectors/latest/src/drift_connectors/cursor.rs.html)、[thread: cursor composer headers](https://github.com/rohitg00/agentmemory/pull/1112)、[Cursor 论坛：CLI hooks 覆盖差异](https://forum.cursor.com/t/hooks-afteragentresponse-afteragentthought-not-firing-in-headless-cli/156220)。

### 4.1 本地数据位置

**IDE（Reverse-engineered，B 级）**

| 路径（macOS） | 内容 |
|---|---|
| `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` | SQLite；表 `ItemTable(key,value)`、`cursorDiskKV(key,value)`；**Composer/Agent 会话**通常在 `cursorDiskKV`：`composerData:<composerId>`（会话元数据+messages）、`bubbleId:<composerId>:<bubbleId>`（消息体） |
| `~/Library/Application Support/Cursor/User/workspaceStorage/<hash>/state.vscdb` | 每工作区 SQLite；`cursorDiskKV` 的 `composerData:*`、`ItemTable` 的 `composer.composerHeaders`（composerId→workspace 映射）等；旁边有 `workspace.json`（含 `folder` 绝对路径，可用于 hash→路径映射） |
| `~/Library/Application Support/Cursor/User/workspaceStorage/<hash>/workspace.json` | 工作区路径（最可靠的映射来源） |
| `~/.cursor/hooks.json`、`<project>/.cursor/hooks.json` | **官方 hooks 配置**（用户级/项目级） |
| `~/.cursor/cli-config.json` | Cursor **CLI** 全局配置（含 `statusLine`、model、permissions、`channel` 等） |
| `~/.cursor/projects/<project>/agent-transcripts/<conversation_id>/<conversation_id>.jsonl` | **CLI Agent transcripts**（B 级：社区逆向；hook 的 `transcript_path` 是官方给的路径，优先用它） |
| `~/.cursor/chats/<md5(workspace abs path)>/<sessionId>/store.db` + `meta.json` | **CLI chat store**（SQLite：`blobs(id,data BLOB)`、`meta(key,value)`；root blob 为 protobuf `agent.v1.ConversationStateStructure`；`meta.json` 有 `title/isSubagent/cwd/updatedAtMs`） |
| `~/.cursor/subagents/` | 后台子代理文件（无公开格式） |

> ⚠️ IDE 的 `state.vscdb` 是 Cursor 内部实现：schema 未公开、跨版本会变；官方客服/文档从不承诺稳定；读取必须 `mode=ro` 或先复制快照（WAL）。**不要把“解析 DB”作为唯一数据源**。

**CLI**

- 可执行 `agent`（cursor-agent）；`-p/--print` 非交互、`--output-format text|json|stream-json`、`--stream-partial-output`、`--force/--yolo`、`--trust`；`agent acp` 开 ACP server（JSON-RPC over stdio）；`agent persist` 支持会话跨终端存活（B 级：社区文档 + 官方 changelog 提及）。

### 4.2 Hooks（L1，官方；IDE 与 CLI 双支持）

- 配置：`~/.cursor/hooks.json`（用户级）、`<project>/.cursor/hooks.json`（项目级）、企业级 `/Library/Application Support/Cursor/hooks.json`（macOS）/`/etc/cursor/hooks.json`（Linux）；团队 hook 由 dashboard 下发。文件 JSON 结构：`{"version":1,"hooks":{"<step>":[{"command":"...","matcher":"...","timeout":60}]}}`；未知 step 名会校验失败；Cursor 自动重载配置。也支持 **Claude Code 风格 hooks**（第三方兼容）。
- 事件（官方分类）：
  - Agent：`sessionStart`/`sessionEnd`、`preToolUse`/`postToolUse`/`postToolUseFailure`、`subagentStart`/`subagentStop`、`beforeShellExecution`/`afterShellExecution`、`beforeMCPExecution`/`afterMCPExecution`、`beforeReadFile`/`afterFileEdit`、`beforeSubmitPrompt`、`preCompact`、`stop`、`afterAgentResponse`/`afterAgentThought`
  - Tab（内联补全）：`beforeTabFileRead`/`afterTabFileEdit`
  - App 生命周期：`workspaceOpen`
- 公共输入（所有 hook）：`conversation_id`、`generation_id`（每条用户消息变化）、`model`、`model_id`、`model_params`、`hook_event_name`、`cursor_version`、`workspace_roots`、`user_email`、`transcript_path`（无 transcript 时为 `null`；`workspaceOpen` 不含会话字段）。
- 输出/退出码：`0` 成功并按 JSON 输出；`2` = 阻断（等价 `permission:"deny"`）；其他退出码 fail-open（除非 hook 配置 `failClosed:true`）。`sessionStart` 可返回 `env`、`additional_context`（fire-and-forget）；`preToolUse` 可 `permission:"allow|deny"`、`updated_input`。
- **CLI 与 IDE 覆盖不同**（社区实测 + 论坛）：CLI 的 `sessionStart` 在 `--resume` 时不触发、`/clear` 不产生事件、`sessionEnd` 每进程只触发一次；`afterAgentResponse/afterAgentThought` 在 headless 下可能不触发（用 `stop` 代替）；`-p` 下 hooks 覆盖更少。**做状态机时不要假设事件严格成对**，用“超时 + transcript 尾部”兜底。
- Token：CLI 的 `stop`/`afterAgentResponse` payload 带可选 `input_tokens/output_tokens/cache_read_tokens/cache_write_tokens`（官方未文档化，B 级）；`preCompact` 带 `context_usage_percent/context_tokens/context_window_size`。IDE 侧 token 不一定在 hook payload 中。

### 4.3 StatusLine / 额度 / 运行状态

- **CLI**：`~/.cursor/cli-config.json` 里 `statusLine: {type:"command", command:"/abs/statusline", updateIntervalMs:300, timeoutMs:2000}`，Cursor 把一段 JSON 写到命令 stdin，渲染其 stdout：payload 含 `session_id/transcript_path/cwd/model{display_name,param_summary,max_mode}/workspace{current_dir,project_dir,added_dirs}/context_window{total_input_tokens,total_output_tokens,context_window_size,used_percentage,remaining_percentage,current_usage{input,output,cache-creation,cache-read}}`（B 级，社区逆向；官方 changelog 仅提功能）。**这是 CLI 侧最好的 token/上下文实时来源**。
- **IDE**：无等价外部 statusline 机制（未发现官方文档）；只能靠 hooks + transcript + DB。
- **额度**：CLI `/usage` 只在 TUI 展示，无机器可读命令；IDE 本地不落额度；官方只有 **Admin API**（`api.cursor.com`，团队管理员 key，`/teams/filtered-usage-events`、`/teams/spending`）→ 监控应用若面向个人用户，**只能做“本地 token 累计”而非“真实剩余额度”**，必须明示。
- **运行状态**：
  - IDE：`pgrep -f "Cursor.app/Contents/MacOS/Cursor"` + hook 心跳（`sessionStart`/`stop`/`sessionEnd`）+ transcript/DB mtime；注意 **Background/Cloud Agent 的进度不落本地**，本地可能显示 idle 但云端在跑。
  - CLI：`pgrep -f "cursor-agent|/agent "` + `~/.cursor/chats/**.db`/transcript mtime；`agent persist list` 可列出 persistent session（B 级）。

### 4.4 最佳集成方式（Cursor）

1. **L1 首选**：`~/.cursor/hooks.json` 安装 `sessionStart/sessionEnd/preToolUse/postToolUse/postToolUseFailure/beforeSubmitPrompt/stop/preCompact/afterAgentResponse`（能装的都装，命令尽量快 + `failClosed:false`），统一 POST 本地；`transcript_path` 原样传回，监控端 tail JSONL（`role` 行 + `{"type":"turn_ended","status":"success|aborted|error"}`）。
2. **L1 补充（CLI 场景）**：`agent acp`（ACP，JSON-RPC stdio）可完整驱动一个受控 CLI 会话；`agent -p --output-format stream-json` 适合“发起任务并跟踪”。
3. **L2（IDE 历史/回填）**：读 `state.vscdb` 时**先复制快照**，优先 `globalStorage/state.vscdb` 的 `cursorDiskKV`（`composerData:*`、`bubbleId:*`），用 `workspaceStorage/<hash>/workspace.json` 映射路径；只取 `updatedAt`、消息角色/工具名、usage 字段，不读正文原文；用“最后已知 schema 版本 + 解析失败即降级”的方式容错。
4. **控制**：hooks 可阻断/拒绝（`exit 2` / `permission:"deny"`）；ACP/CLI 可新起受控会话；**无法向 IDE 中正在跑的 Agent 注入 prompt 或审批**（除 hook 侧代答，官方未提供）。

### 4.5 诚实边界（Cursor）

- `state.vscdb` 的 schema 未公开，Cursor 升级可能随时破坏；不要把“读 DB”作为产品承诺。
- 本地拿不到“剩余额度/计费周期”，只有团队 Admin API。
- IDE 与 CLI 的 hooks 覆盖不同；事件可能缺失/不成对（resume、/clear、headless）。
- Cloud/Background Agent 的运行状态主要在服务端，本地不可见。
- 从 hook 里拿不到完整对话（只有 transcript 文件），而 transcript 记录格式官方未发布。

---

## 5. 其它工具速览（每项一句）

| 工具 | 最佳接入 | 可提取 | 状态判定 | 控制 | 优先级/难度 |
|---|---|---|---|---|---|
| **Qwen Code** | Gemini CLI 分支：`~/.qwen/settings.json` hooks（含 HTTP Hook）+ OTel；结构化会话日志 `~/.qwen/logs/sessions/<projectId>/<sessionId>/segments/<runId>.jsonl`，另有 `~/.qwen/logs/runs/<runId>/qwen.log`（[官方数据与隐私](https://qwenlm.github.io/qwen-code-docs/1.x/zh/users/data-privacy/)） | 同 Gemini CLI | hooks + 日志 mtime + `qwen` 进程 | hooks 阻断 + `qwen --resume` | **P1 / 低** |
| **Kimi CLI** | 官方 13 个生命周期事件：`~/.kimi/config.toml` 的 `[[hooks]]`（event/matcher/command），见 [Kimi hooks 文档](https://moonshotai.github.io/kimi-cli/en/customization/hooks.html)；事件含 SessionStart/End、Pre/PostToolUse、Stop、StopFailure、SubagentStart/Stop、PreCompact、Notification 等 | session、tool 输入输出、prompt | hooks 心跳 + `kimi` 进程 | hook 退出码阻断 | **P1 / 低** |
| **Claude Code** | 事实标准：hooks（`PreToolUse/PostToolUse/...`）+ statusLine 命令 + `~/.claude/projects/**/*.jsonl` | 最全（含 token/context/statusline） | hooks + 进程 | hooks + resume | **P0（作为统一 schema 基准）** |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`（rollout 记录）+ `notify` 配置（外部命令通知） | session/turn/tool/token | 文件 tail + `codex` 进程 | notify 只能通知；resume | **P1 / 低** |
| **Aider** | 无 hooks；解析仓库内 `.aider.chat.history.md`（聊天历史）与 `.aider.input.history`；包装 `aider --message` 命令行 | 仅对话文本/时间；无结构化 token | 进程 + 文件 mtime | 基本没有（可包装命令行） | **P2 / 低收益** |
| **Continue** | `~/.continue/sessions/<sessionId>.json` + 同目录 `sessions.json`（含 `dateCreated/workspaceDirectory`），见 [Continue registry](https://github.com/vshulcz/deja-vu/blob/main/docs/registry/continue.md) | 会话历史、工作区、时间 | 文件 mtime + 进程 | 无 | **P2** |
| **Amp** | `~/.local/share/amp/threads/*.json`（每 thread 一个 JSON）+ `~/.amp/history.jsonl` 等辅助，见 [Amp registry](https://github.com/vshulcz/deja-vu/blob/main/docs/registry/amp.md) | thread 历史、文件变更快照 | 文件 mtime + `amp` 进程 | 有限（`amp` 命令） | **P2** |
| **Windsurf** | 产品已并入 Devin（`docs.windsurf.com` 现跳转 Devin Desktop 文档，Cascade 标为 legacy）；社区称 Cascade hooks 在 `~/.codeium/windsurf/hooks.json`/`.windsurf/hooks.json`（B 级，未官方确认） | 会话/工具事件（若 hooks 生效） | 进程 + `~/.codeium` mtime | 有 hooks 阻断（未验证） | **P2 / 高不确定** |
| **Trae** | VS Code 分支；AI 对话**不在** `state.vscdb`，社区称在 `ModularData/ai-agent`（[Trae 论坛](https://forum.trae.cn/t/topic/21258/2)）；无官方 hooks/API | 仅文件逆向 | 进程 | 无 | **P2 / 高** |
| **OpenCode** | 有官方本地 `serve` HTTP API + SQLite 会话库（本次未实测，需另验证版本） | 结构化 session/tool/token | server 状态 | server API 可控 | **P1（待验证）** |

---

## 6. 统一适配器建议

### 6.1 架构分层

```text
┌───────────────────────── 监控桌面应用 ─────────────────────────┐
│  Event Bus（统一 AgentEvent schema） → 状态机 → UI/告警/统计    │
│  L1 HookReceiver（127.0.0.1:PORT，HTTP）                        │
│  L2 FileTailer / SQLiteWatcher（只读、快照、增量 offset）       │
│  L3 OtlpCollector（Gemini/Qwen 等）                             │
│  AdapterRegistry：按“指纹”探测已装工具 + 版本 + 能力位          │
└────────────────────────────────────────────────────────────────┘
```

- **探测**：`~/.zcode`、`~/.gemini`、`~/.cursor`、`~/.qwen`、`~/.kimi`、`~/.codex`、`~/.claude`、`~/Library/Application Support/{Cursor,ZCode}` 是否存在；`/Applications/*.app` + `Info.plist` bundle id；`pgrep` 进程名；每个适配器自带 `version()` 与 `capabilities()`（events/usage/control 三组能力位）。
- **每个适配器只做三件事**：`discover()`、`ingest()`、`control()`；解析失败必须返回 `unknown` 并降级，不能抛到主线程。

### 6.2 统一事件 schema（建议）

```json
{
  "schema": "agent-monitor.event.v1",
  "source": "zcode | gemini-cli | cursor | qwen | kimi | ...",
  "tool_version": "4.0.0",
  "session_id": "sess_xxx",
  "parent_session_id": null,
  "turn_id": "turn_xxx",
  "event": "session_start | turn_start | tool_start | tool_end | permission_request | turn_end | session_end | usage | error",
  "ts": "2026-11-29T07:30:00.000Z",
  "workspace": "/abs/path",
  "model": { "provider": "zai", "id": "GLM-5.4", "mode": "build" },
  "status": "running | waiting_permission | waiting_user | completed | aborted | error",
  "usage": { "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0, "total": 0 },
  "tool": { "name": "Bash", "status": "running", "duration_ms": 0, "exit_code": null, "approval": "allow" },
  "metrics": { "ttft_ms": null, "duration_ms": null },
  "error": { "type": null, "code": null },
  "evidence": { "layer": "hook | otlp | sqlite | jsonl", "ref": "相对路径/表名/offset", "confidence": "high | medium | low" }
}
```

要点：`evidence.layer/confidence` 必须带，UI 才能诚实标注“实时/推断”；`ts` 统一 UTC ISO8601（ZCode SQLite 是 Unix ms，需换算）；`session_id` 保留原工具 id 前缀（`sess_` 等），不要重新生成。

### 6.3 状态机（跨工具通用）

```text
idle ──SessionStart/turn_start──▶ running ──tool_start──▶ tool_running
                                      │                       │
                                      ├──permission_request──▶ waiting_permission ──resolve──▶ running
                                      ├──turn_end/stop───────▶ idle（或 done）
                                      └──error/StopFailure───▶ error ──retry──▶ running

心跳兜底：running 状态超过 N 秒（默认 90s）无任何事件 → 降级为 unknown，并提示“可能已结束/事件源未装”。
进程兜底：pgrep 工具主进程消失 → 所有 running → aborted（记录 evidence.layer=process）。
```

### 6.4 每工具字段/状态矩阵

| 字段 | Gemini CLI | ZCode | Cursor | 备注 |
|---|---|---|---|---|
| session_id | hook `session_id` / JSONL `sessionId` | hook / DB `session.id` | hook `conversation_id`+`session_id` | 统一映射 |
| turn 边界 | `BeforeAgent/AfterAgent` | `UserPromptSubmit/Stop` + `turn_usage` | `beforeSubmitPrompt`/`stop` | Cursor CLI 可能有缺失 |
| model | footer/telemetry/JSONL `model` | DB `model_id`（最准） | hook `model_id` | ZCode 版本敏感 |
| token 分项 | telemetry `gemini_cli.token.usage` / JSONL `tokens` | DB `model_usage/turn_usage`（最细） | CLI hook stop / statusLine `context_window` | Cursor IDE 弱 |
| tool 耗时/退出码 | `AfterTool` + telemetry | DB `tool_usage`（exit_code/output_bytes） | `postToolUse.duration` | ZCode 最佳 |
| 错误 | `AfterModel/AfterTool` 输出 + telemetry | DB `error_type/error_code` | `postToolUseFailure.failure_type` | — |
| 配额 | 无持久化（`/stats model`） | 无持久化（UI 服务端） | 无（Admin API/`/usage`） | **都不能做真实剩余额度** |
| 运行态 | 推断（hook 心跳） | **DB presence + pid（权威）** | 推断（hook+进程） | — |

### 6.5 安装/接入策略（Hook 安装器）

- **Gemini CLI**：写 `~/.gemini/settings.json` 的 `hooks`（合并而非覆盖，保留用户已有项）；同时写 `telemetry` 配置（如用户同意）。
- **ZCode**：写 `~/.zcode/cli/config.json` 的 `hooks.enabled/events`（用户级，免 trust）；**不要**写项目级 `.zcode/config.json`（会触发 trust 审核，骚扰用户）。
- **Cursor**：写 `~/.cursor/hooks.json`（用户级；`version:1`；合并 `hooks` 各 step 数组）；**不要**改 `<project>/.cursor/hooks.json`（影响仓库、可能被提交）。
- **Kimi/Qwen**：分别写 `~/.kimi/config.toml` 的 `[[hooks]]`、`~/.qwen/settings.json` 的 hooks。
- 统一要求：幂等（按标记块/唯一注释识别自己的条目）、可卸载、超时 <3s、失败不阻断（`failClosed:false` / 非 `exit 2`）、日志脱敏、绝不把 hook 输出写入用户仓库。
- 所有 hook 命令建议统一为**同一个瘦客户端**（如 `agent-monitor-hook --source zcode --event SessionStart`），通过 `127.0.0.1` HTTP + 本地 token 上报，避免每个工具写一套脚本。

### 6.6 隐私与安全（硬约束）

- 默认**只采集元数据**：id、时间、状态、token 计数、tool 名称/耗时/退出码；**正文（prompt/回复/文件内容/命令参数）一律 opt-in**，并做脱敏与本地加密。
- 绝不读取：`~/.zcode/v2/credentials.json`、`~/.zcode/cli/rollout/*`（默认）、Cursor cookies/`Local State`、`~/.gemini` OAuth token 文件、任何 `*token*/*credential*/*secret*`。
- SQLite 只读 + 快照；JSONL 只 tail 自己需要的字段；所有 UI 标注数据来源与置信度。
- Hook 具有执行任意命令的能力，安装/修改必须在 UI 中明确告知并提供一键卸载；项目级 hook 信任（ZCode）不得代为 grant。

### 6.7 无法支持的诚实边界（必须在产品中明示）

1. **Gemini CLI**：无本地配额持久化、无外部 statusline 命令、无 attach 已有会话的 API；且官方已在 2026-06-18 被 Antigravity CLI 取代（存量支持，长期需迁移）。
2. **ZCode**：无公开 attach/本地 REST API；DB schema 是“实现细节”且 Desktop/CLI 版本独立演进；`rollout/` 含全量正文，不能默认读。
3. **Cursor**：IDE 本地无实时 token/额度、无 prompt 注入 API；`state.vscdb` 逆向解析随时可能失效；Cloud/Background Agent 状态不在本地；hooks 事件可能缺失/不成对。
4. **其它**：Aider/Continue/Amp/Trae/Windsurf 只有文件级弱观测，不做实时承诺；Windsurf 产品形态正在变动（并入 Devin），不投入深度适配。
5. **跨工具共性**：任何“运行中/剩余额度”的展示都必须带来源与刷新时间；抓不到就显示“未知”，不要猜测。

---

## 7. 证据索引

**Gemini CLI（A 级）**
- 官方文档：<https://geminicli.com/docs/hooks/>、<https://geminicli.com/docs/hooks/reference/>、<https://geminicli.com/docs/cli/telemetry/>、<https://geminicli.com/docs/cli/session-management/>、<https://geminicli.com/docs/resources/quota-and-pricing/>
- 源码：[chatRecordingTypes.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts)、[chatRecordingService.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingService.ts)、[sessionUtils.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/utils/sessionUtils.ts)、[storage.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/storage.ts)、[projectRegistry.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/projectRegistry.ts)、[footerItems.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/config/footerItems.ts)、[acp-mode.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md)
- footer/statusline：<https://github.com/google-gemini/gemini-cli/pull/19001>

**ZCode（A 级官方仓库 + C 级本机）**
- 仓库：<https://github.com/zai-org/ZCode>
- 文档：[README.md](https://github.com/zai-org/ZCode/blob/main/README.md)、[hooks](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/09-hooks.md)、[sessions](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/06-sessions.md)、[cli-reference](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/02-cli-reference.md)、[automation](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/13-automation.md)、[config](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/03-config.md)、[zcode-protocol](https://github.com/zai-org/ZCode/blob/main/docs/zcode-protocol.md)、[CLI Agent Telemetry](https://github.com/zai-org/ZCode/blob/main/docs/trace/cli-agent-telemetry.md)、[workspace hook trust](https://github.com/zai-org/ZCode/blob/main/docs/workspace-hook-trust-user-guide.md)、[stdio tap](https://github.com/zai-org/ZCode/blob/main/docs/zcode-stdio-tap-proxy.md)
- 本机路径（C 级实测）：`/Applications/ZCode.app/Contents/Info.plist`、`~/.zcode/cli/db/db.sqlite`（schema/行数）、`~/.zcode/v2/tasks-index.sqlite`、`~/.zcode/cli/log/zcode-*.jsonl`、`~/.zcode/cli/rollout/model-io-*.jsonl`、`~/Library/Application Support/ZCode/session/`

**Cursor（官方 A 级 + 社区 B 级）**
- 官方：[hooks](https://cursor.com/docs/hooks)、[CLI headless](https://cursor.com/docs/cli/headless)、[CLI ACP](https://cursor.com/docs/cli/acp)、[Admin API](https://cursor.com/docs/account/teams/admin-api)
- 社区逆向：[RimZ cursor-reference.md](https://github.com/rimio-ai/rimz/blob/main/docs/externals/agent-adapter/cursor-reference.md)（2026-07-09 build 捕获；hooks payload、statusLine、transcript、chat store）、[drift-connectors cursor.rs](https://docs.rs/drift-connectors/latest/src/drift_connectors/cursor.rs.html)（`state.vscdb` 路径与 `cursorDiskKV`/`composerData:*`）、[composerHeaders PR](https://github.com/rohitg00/agentmemory/pull/1112)（`ItemTable` 的 `composer.composerHeaders`）、[论坛：CLI hooks 覆盖差异](https://forum.cursor.com/t/hooks-afteragentresponse-afteragentthought-not-firing-in-headless-cli/156220)、[transcripts 路径佐证](https://github.com/SimHacker/moollm/blob/main/skills/skill-snitch/surfaces/transcripts.yml)

**其它**
- Qwen Code：[数据与隐私](https://qwenlm.github.io/qwen-code-docs/1.x/zh/users/data-privacy/)
- Kimi CLI：[Hooks](https://moonshotai.github.io/kimi-cli/en/customization/hooks.html)
- Continue：[registry](https://github.com/vshulcz/deja-vu/blob/main/docs/registry/continue.md)
- Amp：[registry](https://github.com/vshulcz/deja-vu/blob/main/docs/registry/amp.md)
- Aider：`.aider.chat.history.md`（仓库内，社区通用事实；无官方 hook）
- Trae：[论坛：对话记录不在 state.vscdb](https://forum.trae.cn/t/topic/21258/2)
- Windsurf：[docs.windsurf.com 现跳转 Devin 文档](https://docs.windsurf.com/)
