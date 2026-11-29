# OpenAI Codex CLI 本地可观测性与控制接口调研

> 目的：为「跨平台多 Agent 监控桌面应用」确定 Codex CLI 的数据源、运行态判定、额度读取与控制能力。
> 调研时间：2026-11-29；对齐版本：Codex CLI **0.172.0**（rust-v0.172.0，2026-11-24 发布，`@openai/codex@0.172.0`）。
> 本机：macOS 27.3 (arm64)，Python 3.13.18。

## 0. 结论速览（TL;DR）

1. **本机没有安装 Codex CLI，也没有 `~/.codex` 目录**（实测见 §2），因此“真实本机样例”无法给出；本文的 wire 样例来自 **上游源码/测试夹具** 与 **公开真实 rollout 文件**，并逐字段标注来源。所有结论都给出了在装有 Codex 的机器上复测的命令。
2. **最可靠的观测面是 rollout JSONL**：`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<thread-id>.jsonl`，每行 `{"timestamp","ordinal?","type","payload"}`，`type ∈ {session_meta, turn_context, response_item, event_msg, compacted, token_usage_record, …}`。状态、模型、token 用量、rate limit、plan、工具调用、最终消息、项目路径、错误 **全部可从该文件提取**（§4、§5）。
3. **`notify` 是官方唯一“零依赖”推送钩子**，但只在 `agent-turn-complete` 时触发，载荷只有 `thread-id / turn-id / cwd / client / input-messages / last-assistant-message`，不含模型、用量、额度 → **必须与 rollout tail 联用**（§6.1）。
4. **更丰富的实时事件来自 hooks**（`~/.codex/hooks.json` 或 `config.toml` 内联 `[hooks]`）：`SessionStart/SessionEnd/UserPromptSubmit/PreToolUse/PostToolUse/PermissionRequest/Stop/Interrupt/PreCompact/PostCompact/SubagentStart/SubagentStop/PreModelRequest/PostModelRequest`，输入为 stdin 上的 JSON（含 `session_id/cwd/model/permission_mode/transcript_path/turn_id`）。**代价：非托管 hook 需要用户逐条 review+trust（按内容 hash），且属于修改用户配置** → 建议做成“可选增强模式”（§6.3）。
5. **“运行中”判定有三重可靠信号**：进程扫描（`ps/pgrep`）、**thread 写锁** `~/.codex/thread-writer-locks/<thread_id>.lock` 的 `flock` 探测、`lsof <rollout 文件>` 反查 PID。三者都只给到 **进程级 PID**，rollout 本身不含 PID（§7）。
6. **额度（rate limit）来源**：rollout 的 `event_msg/token_count.rate_limits`（每个模型响应后写一条，真实样本中 1 个 turn 写了 44 条）+ app-server 的 `account/rateLimits/read`/`account/rateLimits/updated`（可独立于会话轮询）。字段为 `primary/secondary{used_percent, window_minutes, resets_at}`；ChatGPT 计划下 primary 常见 300 分钟（5 小时窗）、secondary 常见 10080 分钟（周窗）。`codex exec --json` **不输出 rate limit**（§8）。
7. **控制面**：单次/脚本式用 `codex exec resume`、`codex queue`、`codex fork`；结构化控制用 **app-server JSON-RPC**（`thread/start|resume|read|list`、`turn/start|steer|interrupt`、审批 request/response）。**不要直接改 JSONL**。本机 TUI 的 app-server 是进程内嵌的、默认不暴露 socket，外部只能读 rollout/notify，**无法给已运行的 TUI 注入消息或代审批**（§9）。
8. **格式不稳定性是最大工程风险**：0.44 前后信封不同、较新版本新增 `ordinal/session_id/history_mode`、v0.172 的 `turn_context` 已含 `permission_profile/collaboration_mode` 等字段，且冷会话 rollout 会被压缩成 `.jsonl.zst`、日期目录用**本地时区**。必须做版本探测 + 容错解析（§10）。

---

## 1. 范围与证据等级

| 标记 | 含义 |
| --- | --- |
| 【源码】 | 来自 openai/codex `main` 分支源码（v0.172 时期） |
| 【官方文档】 | learn.chatgpt.com（developers.openai.com 的 Markdown 孪生站点） |
| 【真实样本】 | 公开仓库/数据集中的真实 rollout、上游源码内测试夹具 |
| 【本机实测】 | 本机 macOS 上实际执行命令的结果 |
| 【推断】 | 基于源码/文档的合理推断，未在真实 Codex 上验证 |

---

## 2. 本机环境实测（结论：未安装，无数据）

```bash
$ command -v codex            # → 无输出
$ ls -d ~/.codex              # → No such file or directory
$ brew list --formula | grep -i codex   # → 空
$ ps -axo pid,ppid,command | grep -i [c]odex  # → 仅本命令自身
$ sw_vers                      # macOS 27.3 / build 26C5047e，arm64
```

补充：
- `npm ls -g` 只有 `@deveco/deveco-code`、`npm`，无 `@openai/codex`；`~/.npm/_npx` 无 codex 痕迹。
- `mdfind -name codex` 只命中 Zed 的 ACP 图标 `codex-acp.svg`；Zed 的 external-agent registry 里有 `codex-acp`（`npx @agentclientprotocol/codex-acp@2.10.0`），说明本机 **Zed 侧配置过 Codex ACP agent 的注册表**，但 Codex CLI 本体未安装。
- 因此 **本报告的“真实数据”以 `~/.codex` 存在为前提**，桌面应用必须优雅处理“未安装/未登录/无会话”三种状态。

安装后复测清单（建议直接做成 App 的“诊断”按钮）：

```bash
codex --version
codex doctor                     # 官方诊断命令（安装、配置、auth、运行时健康）
ls -la "$CODEX_HOME"              # CODEX_HOME 默认 ~/.codex
find "${CODEX_HOME:-$HOME/.codex}/sessions" -name 'rollout-*.jsonl' -mtime -1 | head
python3 - <<'PY'  # 统计最近一次 rollout 的 outer type / event_msg type
import json,glob,os,collections
p=max(glob.glob(os.path.expanduser('${CODEX_HOME:-~/.codex}/sessions/*/*/*/rollout-*.jsonl')),key=os.path.getmtime)
c=collections.Counter(); e=collections.Counter()
for line in open(p,errors='replace'):
    try:o=json.loads(line)
    except:continue
    c[o.get('type')]+=1
    if o.get('type')=='event_msg': e[(o.get('payload') or {}).get('type')]+=1
print(p); print(c); print(e)
PY
```

---

## 3. 磁盘布局（`CODEX_HOME`，默认 `~/.codex`）

依据【源码】`codex-rs/rollout/src/lib.rs`、`rollout_file_name.rs`、`recorder.rs`、`session_index.rs`、`codex-rs/message-history/src/lib.rs`、`codex-rs/state/src/{lib,sqlite}.rs`、`codex-rs/app-server-daemon/README.md`，以及【官方文档】config/state locations。

```text
$CODEX_HOME/                                  # 可用环境变量 CODEX_HOME 覆盖
├── config.toml                               # 用户配置（notify / [hooks] / model / approval_policy ...）
├── auth.json 或 OS keychain                  # 凭据
├── history.jsonl                             # 用户输入历史（每行 {"session_id","ts","text"}）
├── session_index.jsonl  (+ .lock)            # 线程名索引（追加式，最后一条生效）
├── sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<thread_uuid>.jsonl
├── archived_sessions/YYYY/MM/DD/rollout-*.jsonl      # 归档会话；可能与 sessions 重复存在
├── thread-writer-locks/<thread_uuid>.lock    # 跨进程写者锁（OS flock，见 §7.2）
├── state_5.sqlite                            # 线程元数据索引（表 threads），另有 logs_2 / goals_1 / memories_1 / queue_1 / thread_history_1 .sqlite
├── log/                                      # 运行日志（含 codex-tui.log，若开启）
├── hooks.json                                # 生命周期 hook 配置（与 config.toml 内联 [hooks] 等价）
├── packages/standalone/current/bin/codex     # 官方 standalone 安装形态之一
├── packages/app-server-daemon/current/bin/codex
└── app-server-daemon/                        # 仅当启用 managed daemon
    ├── settings.json
    ├── app-server.pid                        # JSON: pid / processStartTime / processIdentity / executableIdentity
    ├── app-server-updater.pid
    └── daemon.lock
```

要点与坑：
- **日期目录用本地时区**：【源码】`recorder.rs` 用 `OffsetDateTime::now_local()` 建 `sessions/YYYY/MM/DD`；而**行内 `timestamp` 是 UTC**（`now_utc()`，`...Z`）。文件名中的 `YYYY-MM-DDThh-mm-ss` 同样是本地时间（真实样本 `rollout-2026-05-13T00-11-28-*` 对应 `session_meta.timestamp=2026-05-13T04:11:28.178Z`，UTC-4）。**不要用文件名推断 UTC 时间**。
- 会话 ID 在文件名里，普通会话 = thread_id；被 revert 的线程文件名会带 `_<rollout_id>` 后缀（【源码】`rollout_file_name.rs`）。
- **冷会话会被压缩**为同目录 `rollout-*.jsonl.zst`（【源码】`rollout/src/compression.rs`；`--experimental rollout/compress` 也可手动触发）。监控器必须同时处理 `.jsonl` 与 `.jsonl.zst`，并用 `.jsonl` 优先去重。
- `history.jsonl` 的精确格式（【源码】`message-history/src/lib.rs`）：`{"session_id":"<uuid>","ts":<unix 秒>,"text":"<用户输入>"}`；受 `[history] persistence="none"` 与 `max_bytes` 控制。它只是输入历史，**不是观测主数据源**。
- `session_index.jsonl` 每行 `{"id":"<thread-uuid>","thread_name":"...","updated_at":"<rfc3339>"}`，可用于把“会话名”映射回 rollout。
- `CODEX_SQLITE_HOME` 可把 SQLite 状态库放到别处（NFS/home 迁移场景）；`sqlite_home` 配置同样可改。监控器默认扫 `$CODEX_HOME`，但要允许用户自定义。

---

## 4. rollout JSONL 格式详解

### 4.1 行信封

现代格式（约 ≥0.44）每行：

```json
{"timestamp":"<UTC ISO8601 毫秒 .Z>","ordinal":<uint，可选，约 0.150+>,"type":"<outer>","payload":{…}}
```

【源码】`history/src/lib.rs` 的 `RolloutLine { timestamp, ordinal: Option<u64>, item: RolloutItem }`，序列化时 `#[serde(flatten)]`；`rollout_payload.rs` 的 `RolloutItemWire` 是内部 tag 枚举 `#[serde(tag="type", rename_all="snake_case")]`。

`outer type` 全集（v0.172，【源码】`RolloutItemWire`）：

| type | 含义 | 观测价值 |
| --- | --- | --- |
| `session_meta` | 文件第一行；thread/session id、cwd、originator、cli_version、source、model_provider、base_instructions、git、fork 关系 | 会话注册、项目路径、fork 树 |
| `turn_context` | 每 turn 的生效配置：turn_id、cwd、model、effort、approval_policy、sandbox/permission、summary | 模型/审批/沙箱的权威来源 |
| `response_item` | Responses API 原始 item（message/reasoning/function_call/…） | 工具调用细节、assistant 原始输出 |
| `event_msg` | Codex 的语义事件（task_started/token_count/agent_message/…） | **状态机主来源** |
| `compacted` | 上下文压缩替换历史 | 上下文重置，token 统计需重基 |
| `token_usage_record` | v0.172 新增的按响应 token 记录（thread_id/turn_id/response_id/usage/turn_token_usage/thread_token_usage） | 更精确的逐响应用量 |
| `dynamic_tools_updated` / `inter_agent_communication` / `world_state` / `security_risk_score` / `retained_context` / `realtime_item` | 高级/内部功能 | 可忽略，解析需容错 |

### 4.2 `event_msg` 内部类型（观测最相关）

【源码】`codex-rs/protocol/src/protocol.rs` 的 `EventMsg`（`#[serde(tag="type", rename_all="snake_case")]`），节选：

| payload.type | 关键字段 | 用途 |
| --- | --- | --- |
| `task_started`（别名 `turn_started`） | `turn_id`, `started_at`(unix s), `model_context_window`, `root_turn_id?`, `trace_id?` | turn 开始 |
| `task_complete`（别名 `turn_complete`） | `turn_id`, `last_agent_message`, `error?`, `started_at`, `completed_at`, `duration_ms`, `time_to_first_token_ms` | turn 结束 + **最终消息** |
| `turn_aborted` | `turn_id`, `reason`(`interrupted/replaced/review_ended/budget_limited`), `error?` | 用户 Esc/被打断 |
| `token_count` | `info:{last_token_usage,total_token_usage,model_context_window} \| null`, `rate_limits:{…}\|null` | **用量 + 额度** |
| `agent_message` | `message`, `phase`(`commentary/partial_answer/final_answer`), `memory_citation?` | 助手输出（流式最终形态） |
| `agent_reasoning` / `agent_reasoning_raw_content` | summary/raw 文本 | 思考中状态（不必入库） |
| `user_message` | `message`, `images`, `local_images`, `text_elements` | 规范用户输入 |
| `plan_update` | `explanation?`, `plan:[{step,status}]`，status ∈ `pending/in_progress/completed` | **todo 进度**（见 §5.4） |
| `exec_command_begin` / `exec_command_end` | `call_id`, `turn_id`, `command[]`, `cwd`, `parsed_cmd[]`, `exit_code?`, `aggregated_output?`, `duration?`, `process_id?` | 命令执行 |
| `exec_command_output_delta` / `terminal_interaction` | 增量输出 | 实时终端展示（量大，建议只保留尾部） |
| `patch_apply_begin` / `patch_apply_end` | `call_id`, `turn_id`, `changes{cwd:{type:add|update|delete, content}}`, `success`, `stderr` | 文件修改（end 里带完整内容，注意隐私） |
| `mcp_tool_call_begin` / `mcp_tool_call_end` | `call_id`, `invocation:{server,tool,arguments}`, `result` | MCP 工具 |
| `web_search_begin` / `web_search_end` | query/action | 联网搜索 |
| `exec_approval_request` / `apply_patch_approval_request` / `request_permissions` / `request_user_input` | approval_id/request_id、command/patch/权限、可选 decisions | **等待审批/等待用户输入** |
| `error` / `stream_error` | `message`, `codex_error_info?` / retry 信息 | 错误 |
| `session_configured` | `session_id`, `thread_id`, `model`, `model_provider_id`, `approval_policy`, `sandbox_policy`, `cwd`, …（启动时） | 会话启动快照 |
| `context_compacted` | 无字段 | 压缩发生 |
| `turn_diff` | unified diff | 本轮改动汇总 |
| `shutdown_complete` | — | 退出 |
| `hook_started` / `hook_completed` | hook 运行状态 | hook 自身可观测 |

> ⚠️ `event_msg` 里的 `user_message` / `agent_message` 与 `response_item` 里的 `message` **重复**，展示时二选一，避免双计。

### 4.3 `response_item` 内部类型

| payload.type | 关键字段 |
| --- | --- |
| `message` | `role`(`user/developer/assistant`), `content:[{type:"input_text"\|"output_text", text}]` |
| `reasoning` | `summary`, `content`(null), `encrypted_content`（密文，不可读） |
| `function_call` | `name`, `arguments`（**JSON 字符串**）, `call_id` |
| `function_call_output` | `call_id`, `output`（字符串；常见 `Chunk ID / Wall time / Process exited with code / Output` 结构） |
| `custom_tool_call` / `custom_tool_call_output` | `name`(如 `apply_patch`), `input`(补丁文本), `call_id` |
| `local_shell_call` | `action.command` 等 |

### 4.4 真实样例（已脱敏/截断，仅保留结构）

**(a) `session_meta` —— 真实 v0.130 VS Code 会话**【真实样本，公开数据集，路径与 uuid 已替换】：

```json
{"timestamp":"2026-05-13T04:11:28.178Z","type":"session_meta","payload":{
  "id":"019e1f88-5232-7270-93c7-af4eb01c3427",
  "timestamp":"2026-05-13T04:11:28.178Z",
  "cwd":"/home/<user>/project",
  "originator":"codex_vscode","cli_version":"0.130.0-alpha.5",
  "source":"vscode","model_provider":"openai",
  "base_instructions":{"text":"<数万字符系统提示，略>"}}}
```

**(b) `session_meta` —— v0.150 夹具（新字段：`session_id/thread_source/history_mode/git`，脱敏）**【真实样本，上游解析器测试夹具】：

```json
{"timestamp":"2026-09-21T14:20:00.000Z","ordinal":0,"type":"session_meta","payload":{
  "session_id":"019f0000-0000-7000-8000-002000000002",
  "id":"019f0000-0000-7000-8000-002000000002",
  "forked_from_id":"019f0000-0000-7000-8000-002000000001",
  "timestamp":"2026-09-21T14:20:00.000Z",
  "cwd":"/home/example/project",
  "originator":"codex_cli_rs","cli_version":"0.150.0",
  "source":"cli","thread_source":"user","model_provider":"openai",
  "base_instructions":{"text":"<略>"},
  "history_mode":"<省略>",
  "git":{"commit_hash":"<sha>","branch":"<branch>","repository_url":"<url>"}}}
```

**(c) `turn_context`（v0.150；v0.172 还会多 `permission_profile/collaboration_mode/approvals_reviewer` 等）**：

```json
{"timestamp":"2026-09-21T14:20:00.005Z","ordinal":1,"type":"turn_context","payload":{
  "turn_id":"turn-…",
  "cwd":"/home/example/project",
  "approval_policy":"never",
  "sandbox_policy":{"type":"read-only"},
  "model":"gpt-5.2-codex",
  "effort":"medium",
  "summary":"auto"}}
```

**(d) `task_started` / `task_complete`（真实 v0.130）**：

```json
{"timestamp":"2026-05-13T…","type":"event_msg","payload":{
  "type":"task_started","turn_id":"019e1f88-dc89-7cc0-8583-405af18b726f",
  "started_at":1778645523,"model_context_window":258400,"collaboration_mode_kind":"default"}}

{"timestamp":"2026-05-13T…","type":"event_msg","payload":{
  "type":"task_complete","turn_id":"019e1f88-…","last_agent_message":"<最终回答，已截断>",
  "started_at":1778645523,"completed_at":1778645832,"duration_ms":309000,
  "time_to_first_token_ms":1830}}
```

**(e) `token_count` + `rate_limits`（真实 v0.130；**注意 `info` 可为 null**）**：

```json
{"timestamp":"2026-05-13T…","type":"event_msg","payload":{
  "type":"token_count","info":null,
  "rate_limits":{
    "limit_id":"codex","limit_name":null,
    "primary":{"used_percent":57.0,"window_minutes":300,"resets_at":1778654654},
    "secondary":{"used_percent":53.0,"window_minutes":10080,"resets_at":1779083341},
    "credits":null,"plan_type":"plus","rate_limit_reached_type":null}}}
```

**(f) `token_count.info`（v0.150 夹具，合成数值）**：

```json
{"timestamp":"2026-09-21T14:20:00.008Z","ordinal":4,"type":"event_msg","payload":{
  "type":"token_count",
  "info":{
    "total_token_usage":{"input_tokens":11000,"cached_input_tokens":9000,"cache_write_input_tokens":0,
      "output_tokens":400,"reasoning_output_tokens":100,"total_tokens":11400},
    "last_token_usage":{"input_tokens":11000,"cached_input_tokens":9000,"cache_write_input_tokens":0,
      "output_tokens":400,"reasoning_output_tokens":100,"total_tokens":11400},
    "model_context_window":272000},
  "rate_limits":null}}
```

**(g) 工具调用（真实 v0.130）**：

```json
{"timestamp":"2026-05-13T…","type":"response_item","payload":{
  "type":"function_call","name":"exec_command",
  "arguments":"{\"cmd\":\"pwd && rg --files -n .\",\"workdir\":\"/home/<user>/project\",\"yield_time_ms\":1000,\"max_output_tokens\":12000}",
  "call_id":"call_…"}}

{"timestamp":"2026-05-13T…","type":"response_item","payload":{
  "type":"function_call_output","call_id":"call_…",
  "output":"Chunk ID: …\nWall time: 0.0059 seconds\nProcess exited with code 1\nOutput:\n…"}}

{"timestamp":"2026-05-13T…","type":"event_msg","payload":{
  "type":"patch_apply_end","call_id":"call_…","turn_id":"…",
  "stdout":"Success. Updated the following files:\nA src/x.py\n","stderr":"","success":true,
  "changes":{"<绝对值路径>":{"type":"add","content":"<文件内容>"}}}}
```

**(h) 压缩（compaction）**：

```json
{"timestamp":"…","type":"compacted","payload":{
  "message":"<压缩摘要>","replacement_history":[…可选…],
  "window_number":2,"previous_window_id":"…","window_id":"…",
  "latest_token_usage_record":{…}}}
```

### 4.5 顺序与去重

真实样本（1 个 turn、241 行）序列开头：

```text
session_meta → event_msg(task_started) → response_item(message×2) → turn_context →
response_item(message) → event_msg(user_message) → event_msg(token_count) →
event_msg(agent_message) → response_item(function_call)×3 → event_msg(token_count) → …
```

- `token_count` **不是只在 turn 结束出现**：真实样本 44 条 / 1 turn，约等于每个模型响应一条；v0.150 夹具中甚至会在 `task_started` 之前出现（fork 回放）。**应取“最新一条”覆盖，而非累加**（累计值在 `info.total_token_usage` 里）。
- `turn_context` 有时在 `task_started` 之后才出现（真实样本）；用 `turn_context.turn_id` 关联，缺失时按文件顺序归属当前 turn。
- 压缩/恢复/回放会让累计 token 或事件序列“回退”，需按 `compacted` 重置基线。
- 写入是**逐行 write+flush**（【源码】`recorder.rs::JsonlWriter::write_line`：`write_all` 后立即 `flush()`），因此 `tail -F` 延迟低；但存在 deferred 模式（大批量时批量落盘），监控应容忍秒级延迟并用 notify 兜底。

---

## 5. 每个会话可提取字段矩阵

| 目标字段 | 主来源 | 备注/兜底 |
| --- | --- | --- |
| 会话/线程 ID | `session_meta.payload.session_id`（新）/`payload.id`（旧） | 文件名 uuid；`session_index.jsonl` |
| 项目路径 | `session_meta.payload.cwd` | `turn_context.cwd`（同会话中可能漂移，以 session_meta 为准） |
| git 信息 | `session_meta.payload.git.{commit_hash,branch,repository_url}` | `state_5.sqlite.threads.git_*` |
| 来源/客户端 | `session_meta.originator`（`codex_cli_rs`/`codex_vscode`/…）、`source` | notify 的 `client` |
| 模型 / 推理强度 | `turn_context.model`、`effort`、`summary` | `session_configured.model`；`notify` 无 |
| 审批/沙箱策略 | `turn_context.approval_policy`、`sandbox_policy`/`permission_profile` | `session_configured` |
| 会话状态 | `event_msg`: `task_started`/`task_complete`/`turn_aborted`/审批事件 | writer lock + 进程（§7） |
| token 用量 | `token_count.info.{last_token_usage,total_token_usage,model_context_window}`；`token_usage_record` | 旧版只有 `total_token_usage` |
| 上下文占用 | `info.total_token_usage.total_tokens / model_context_window` | `statusline` 状态里的 `context.used_percentage` |
| **额度** | `token_count.rate_limits.{primary,secondary,credits,plan_type,rate_limit_reached_type}` | app-server `account/rateLimits/read`（§8） |
| plan/todo | `plan_update` 事件；`update_plan` 工具调用（`function_call.name="update_plan"`，arguments=`{"plan":[{"step","status"}],"explanation"?}`） | 最终消息里可能复述 |
| 最终消息 | `task_complete.last_agent_message`；`agent_message(phase=final_answer)` | notify `last-assistant-message`；app-server `item/completed` |
| 工具调用 | `response_item.function_call(+output)`、`custom_tool_call`、`local_shell_call`；`event_msg.exec_command_begin/end`、`patch_apply_*`、`mcp_tool_call_*` | 用 `call_id` 配对 |
| 错误 | `error{message,codex_error_info}`、`stream_error`、`task_complete.error`、`turn_aborted.error` | 进程退出码 |
| 中断 | `turn_aborted.reason` | Interrupt hook |
| 上下文压缩 | `compacted`、`context_compacted` | 事件 `ContextCompacted` |
| 会话名/标题 | `session_index.jsonl.thread_name`；SQLite `threads.title/name/preview` | `thread/read` |
| 用户输入 | `event_msg.user_message.message` / `session_meta` 之后首条 user message | `history.jsonl` |
| 子 agent 关系 | `session_meta.forked_from_id/parent_thread_id/agent_nickname/agent_role`；`collab_*` / `sub_agent_activity` 事件 | thread/list parent 映射 |

**SQLite 加速索引**：【源码】`state_5.sqlite` 表 `threads` 含 `id, rollout_path, created_at, updated_at, source, model_provider, model, reasoning_effort, cwd, cli_version, title, name, preview, sandbox_policy, approval_mode, tokens_used, first_user_message, archived_at, git_sha, git_branch, git_origin_url, …`。会话量大时优先读 SQLite 做列表/搜索，再用 rollout 补充实时细节；注意 DB 是**版本化文件名**（`state_5`），未来可能变，需 `.tables` 探测或回退到文件扫描。

---

## 6. 采集通道与事件映射

### 6.1 `notify`（官方、轻量、唯一无信任门槛的推送）

配置（`~/.codex/config.toml`，【官方文档】Notifications / config-reference `notify: array<string>`）：

```toml
# 命令按 argv 拆分，不要带尾部的 JSON 参数；Codex 会自动把它作为"最后一个 argv"追加
notify = ["/usr/local/bin/codex-monitor-notify"]
```

Hook 实现（【源码】`hooks/src/legacy_notify.rs`）：`command.arg(legacy_notify_json)`，`stdin/stdout/stderr = null`，**fire-and-forget、不等待**。载荷（kebab-case，v0.172；上游单测给出的精确形状）：

```json
{
  "type":"agent-turn-complete",
  "thread-id":"b5f6c1c2-1111-2222-3333-444455556666",
  "turn-id":"12345",
  "cwd":"/Users/example/project",
  "client":"codex-tui",
  "input-messages":["Rename `foo` to `bar`"],
  "last-assistant-message":"Rename complete and verified..."
}
```

限制与用法：
- 只支持 `agent-turn-complete`（官方文档明确 “currently only”），**没有模型/token/额度/审批/工具信息**，且 `client` 字段 v0.172 才有 → 必须按 `thread-id` 关联 rollout 补齐。
- `input-messages` 是**多条用户输入拼接**（steer/排队时可能多条），不可直接当“最后一条用户消息”。
- 适合做：完成提醒、低延迟刷新触发器、发现新会话（收到 notify 后按 cwd+thread-id 定位 rollout 文件）。
- **安装风险**：`notify` 是单值，覆盖用户已有 notifier；App 安装时应读取现有 `notify`，生成一个 wrapper 顺序调用旧命令（或提示用户确认覆盖）。
- 可靠地拿到“触发进程”PID 的技巧【推断，源码依据 spawn 子进程】：notify 脚本内 `os.getppid()` ≈ 拉起它的 Codex/app-server 进程 PID；配合 `cwd` 可做进程↔会话关联。不要依赖其稳定性做关键判断。

### 6.2 rollout tail（主数据源）

推荐实现：
- 以 `$CODEX_HOME` 为根扫描 `sessions/**` 与 `archived_sessions/**`，维护 `path → {inode, offset, session_id, last_mtime}`；按 `mtime` 增量读，FSEvents/inotify 触发 + 1s 轮询兜底；处理半行（末尾不完整 JSON 暂存）、文件截断/替换、同 thread 多 rollout（fork/revert）。
- 只解析需要的 `outer type`；`response_item.reasoning`、`exec_command_output_delta` 直接跳过（加密/噪声）；大文件按行流式解析，设上限（如 64MB/文件以及最多 2000 行回填）。
- `.jsonl.zst` 用 zstd 流式解压；若同时有 `.jsonl` 以 `.jsonl` 为准。
- 版本探测：首行缺 `timestamp/type` 时按“<0.44 裸 meta”兜底（首行 meta 对象 + 后续裸 response item）。
- 以 `thread_id` 为主键，`turn_id` 为 turn 主键；`token_count` 用最新值覆盖；`task_complete` 后置为 idle，`turn_aborted` 置为 aborted；`error` 记错误但不清空状态。

### 6.3 hooks（可选增强，实时性最好）

配置位置（【官方文档】Hooks）：`$CODEX_HOME/hooks.json`、`$CODEX_HOME/config.toml` 内联 `[hooks]`、项目 `.codex/hooks.json`（仅 trusted project）、系统 `/etc/codex/hooks.json`；需要 `features.hooks = true`（config-reference；`features.codex_hooks` 为旧别名）。事件输入为 **stdin JSON**，字段见下表（【源码】`codex-rs/hooks/schema/generated/*.command.input.schema.json` + 【官方文档】）：

| 事件 | 额外字段 | 观测价值 |
| --- | --- | --- |
| `SessionStart` | `source ∈ startup/resume/clear/compact/fork` | 会话开始/恢复（含 fork） |
| `SessionEnd` | `reason`（当前恒 `other`） | 会话结束（idle 30 分钟也会触发） |
| `UserPromptSubmit` | `prompt`, `turn_id` | 用户输入（实时） |
| `PreToolUse` / `PostToolUse` | `tool_name`, `tool_use_id`, `tool_input/tool_response`, `turn_id` | 工具开始/结束（可算“正在跑命令”） |
| `PermissionRequest` | `tool_name`, `tool_input`, `tool_input.description` | **等待审批**（可 allow/deny） |
| `Stop` | `last_assistant_message`, `stop_hook_active`, `turn_id` | turn 完成（与 notify 同时机） |
| `Interrupt` | `turn_id` | 被打断 |
| `PreCompact` / `PostCompact` | — | 压缩 |
| `SubagentStart` / `SubagentStop` | `agent_id`, `agent_type`, `last_assistant_message` | 子 agent 生命周期 |
| `PreModelRequest` / `PostModelRequest` | 请求级 | 模型调用粒度（量大） |

公共字段：`session_id`、`cwd`、`hook_event_name`、`model`、`permission_mode`、`transcript_path`（当前 rollout 路径！可直接拿到文件路径）。`Stop`/`SubagentStop` 的 `decision:"block"` 可让 turn 继续（相当于外部注入一次“继续”），`Interrupt` 只能记录不能阻止。

接入建议：
- 作为 **“深度监控/审批旁路”可选开关**，默认关闭；开启时写入用户 `config.toml` 或 `hooks.json` 属于修改配置，必须明确提示。
- 非托管 hook 首次运行前需要 `/hooks` review+trust（hash 变化需重新 trust）；自动化环境可用 `--dangerously-bypass-hook-trust`（有安全风险）。
- Hook 超时：默认多数 600s；`SessionEnd`/`Interrupt` 默认 1s（最多 3s）；建议 `async=true` + `timeout=3~5s`，避免拖慢 agent。
- 已知示例配置：

```json
{
  "hooks": {
    "SessionStart": [{"hooks": [{"type":"command","command":"/usr/local/bin/codex-monitor-hook session_start","async":true,"timeout":3}]}],
    "UserPromptSubmit": [{"hooks": [{"type":"command","command":"/usr/local/bin/codex-monitor-hook user_prompt","async":true,"timeout":3}]}],
    "Stop": [{"hooks": [{"type":"command","command":"/usr/local/bin/codex-monitor-hook stop","async":true,"timeout":5}]}],
    "PermissionRequest": [{"hooks": [{"type":"command","command":"/usr/local/bin/codex-monitor-hook permission","async":false,"timeout":5}]}]
  }
}
```

### 6.4 统一状态机映射

```text
                 （rollout session_meta 首行 / hook SessionStart / notify 首次出现）
UNKNOWN ───────────────────────────────────────────────────────────────▶ STARTING
STARTING ──(session_configured 或首个 task_started)────────────────────▶ IDLE / WORKING
IDLE ──(task_started | UserPromptSubmit)──────────────────────────────▶ WORKING
WORKING ──(exec_approval_request | apply_patch_approval_request |
            request_permissions | request_user_input | hook PermissionRequest)──▶ WAITING_APPROVAL
WAITING_APPROVAL ──(exec_command_begin / patch_apply_begin / 审批解决)──▶ WORKING
WORKING ──(plan_update)──────────────────────────────────────────────▶ WORKING(更新 todo)
WORKING ──(task_complete, error=null)───────────────────────────────▶ COMPLETED → IDLE
WORKING ──(task_complete.error | error | stream_error)───────────────▶ ERROR → IDLE
WORKING ──(turn_aborted)─────────────────────────────────────────────▶ ABORTED → IDLE
IDLE ──(SessionEnd | 进程消失 + 写锁释放 + 静默 N 分钟)──────────────▶ ENDED
任意 ──(文件被归档/删除，或 thread/archived 通知)─────────────────────▶ ARCHIVED
```

与 notify 的映射：`agent-turn-complete` → `COMPLETED/IDLE`（再用 `task_complete`/`turn_aborted` 精确区分成功/失败）；`cwd+thread-id` 用于补全项目路径和会话定位。

与 hooks 的映射：`SessionStart`→`STARTING`；`UserPromptSubmit`→`WORKING`；`PreToolUse`→`WORKING(tool=running)`；`PostToolUse`→`WORKING`；`PermissionRequest`→`WAITING_APPROVAL`；`Stop`→`COMPLETED`；`Interrupt`→`ABORTED`；`SessionEnd`→`ENDED`。

---

## 7. “运行中”判定与 PID 获取

### 7.1 结论

- rollout JSONL / notify 载荷 **都不包含 PID**（`notify` 只有 thread-id/cwd）。
- **PID 是进程级，不是会话级**：一个 Codex 进程（TUI/app-server）可以加载多个 thread（主线程 + 子 agent），子 agent 没有独立进程；反之一个 thread 同一时刻只应有 1 个 writer。
- 可行方案按可靠性排序：

| 方案 | 命令/依据 | 能回答 | 可靠性 |
| --- | --- | --- | --- |
| ① thread 写锁探测 | 对 `$CODEX_HOME/thread-writer-locks/<thread_id>.lock` 做非阻塞 `flock`；被占用 = 有活进程正持有该 thread | 某 thread 是否被活进程加载 | **高**（OS 级，进程崩溃自动释放） |
| ② lsof 反查 | `lsof -F pct <rollout 文件>` → 返回持有该文件 fd 的 PID（本机实测可行，见 §7.3） | thread → PID | 高（recorder 持续持有文件句柄） |
| ③ 进程扫描 | `ps -axo pid,ppid,lstart,command`；路径含 `codex`（standalone/brew/npm/node 形态） | 有哪些 Codex 进程 | 中（识别启发式、可能有误报） |
| ④ 事件状态机 | 最后事件是否 `task_started` 未闭合；mtime 距今 < N 秒 | 是否“正在 turn” | 中（受 deferred 落盘/长思考影响） |
| ⑤ notify ppid | notify 脚本 `os.getppid()` | 触发进程 PID | 中（未文档化） |
| ⑥ daemon PID 文件 | `$CODEX_HOME/app-server-daemon/app-server.pid`（JSON `PidRecord{pid,processStartTime,processIdentity,executableIdentity}`） | managed daemon 的 PID | 高（仅 daemon 模式） |

### 7.2 thread 写锁（最推荐）

【源码】`rollout/src/writer_lock.rs`：`WriterLockCoordinator::new(codex_home)` → `$CODEX_HOME/thread-writer-locks/<ThreadId>.lock`；`acquire()` 用 `File::try_lock()`（Unix `flock`）排他；被占用则 `WouldBlock("thread … already has an active writer")`。`live_writer.rs` 在 `thread/start|resume` 时获取锁并保存在 `live_writer_locks`，**直到 thread 被卸载/进程退出才释放**。残留的 `.lock` 文件本身无意义（崩溃后锁自动释放）。

macOS 下 App 侧探测（Python，与语言无关）：

```python
import fcntl, os
p = os.path.expanduser("~/.codex/thread-writer-locks/<thread_id>.lock")
try:
    f = open(p, "rb")
except FileNotFoundError:
    state = "no-lock-file"          # 可能从未运行或已被清理
else:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = "free"              # 文件在、但无活进程持有
    except OSError as e:
        state = "held" if e.errno in (11, 35) else f"err:{e.errno}"
```

⚠️ 注意：`flock` 是 advisory；该探测需要与 Codex 同用户权限；Windows 上对应 `LockFileEx`（Rust std 的 `File::try_lock` 在 Windows 用 `LockFileEx`），需平台分支实现。

### 7.3 lsof / 进程扫描（本机实测）

本机无 Codex，用同等机制做了可行性验证（临时文件被 Python 进程持有）：

```text
holder pid 85014
$ lsof -F pct /tmp/locktest/demo.lock
p85014
cPython
f3
tREG
从另一进程探测：LOCK_HELD 35（EWOULDBLOCK）；释放后：LOCK_FREE
```

Codex 场景下：

```bash
# thread → PID（文件句柄由 rollout recorder 持有）
lsof -F pct "$HOME/.codex/sessions/2026/11/29/rollout-….jsonl"
# PID → 工作目录（进程 cwd 通常=启动目录，可辅助判断项目）
lsof -a -p <PID> -d cwd -Fn
# 进程列表（standalone / Homebrew cask / npm 三种安装形态）
ps -axo pid,ppid,lstart,command | grep -E 'codex|@openai/codex'
pgrep -fl codex
```

识别规则建议：命令行含 `codex` 且非 `grep`；排除 `app-server daemon`（daemon 用 PID 文件管理）；npm 形态是 `node …/@openai/codex/bin/codex.js`；standalone 形态路径 `…/.codex/packages/standalone/current/bin/codex`；注意 macOS 上可能有 `sandbox-exec` 子进程（工具执行），不要当会话进程。PID 复用问题用 `ps -o lstart=` 或进程 start time 校验。

### 7.4 状态机判定细节

- `WORKING`：最后一个未闭合的 `task_started` 之后没有 `task_complete/turn_aborted`。
- `WAITING_APPROVAL`：最后一条事件是任一 approval request，且在 `task_complete` 之前。
- `IDLE`：最近有 `task_complete`，或进程存活但无活跃 turn。
- `ENDED`：进程消失 **且** 写锁 free；或 hook `SessionEnd`；或 rolling 静默超过阈值（默认 30 分钟 idle 触发 SessionEnd，官方文档）。
- `STALE/UNKNOWN`：rollout 存在但无任何可识别事件（旧格式/损坏）→ 降级为“历史会话”。
- 推荐把写锁探测做成 2~5s 周期（成本低、文件数=活跃线程数）。

---

## 8. 额度（rate limit）数据来源与刷新

### 8.1 三个来源

| 来源 | 字段 | 刷新时机 | 适用 |
| --- | --- | --- | --- |
| rollout `event_msg/token_count.rate_limits` | `limit_id/limit_name/primary/secondary{used_percent,window_minutes,resets_at}/credits/plan_type/rate_limit_reached_type`（【源码】`RateLimitSnapshot`/`RateLimitWindow`） | **每个模型响应后**（真实样本 1 turn 44 条；源码注释：收到 `ResponseEvent::RateLimits` 后与 usage 合并，避免重复 TokenCount 事件） | 全部会话，零额外进程；但只在该会话有输出时才更新 |
| app-server `account/rateLimits/read` + 通知 `account/rateLimits/updated` | camelCase：`rateLimits{limitId,limitName,primary{usedPercent,windowDurationMins,resetsAt},secondary,…}`, `rateLimitsByLimitId{…}`, `rateLimitResetCredits`（【官方文档】App Server / rate limits） | 随时主动读取；服务端变化时推送通知 | 需要拉起 app-server 并登录；可 **独立于任何会话** 轮询全账号额度 |
| TUI/statusline 内存态 | 同 `RateLimitWindow` 的 snake_case；TUI 内部自适应轮询 `account/rateLimits/read`：`used_percent ≥99%→5s，≥90%→15s，≥75%→30s，否则 60s`（【源码】`tui/src/chatwidget/rate_limits.rs`） | TUI 内部；外部不可直接读（除非注册 statusline provider，见 §8.4） | 精确但仅 TUI 前台 |

### 8.2 字段语义

```json
{"limit_id":"codex","limit_name":null,
 "primary":{"used_percent":57.0,"window_minutes":300,"resets_at":1778654654},
 "secondary":{"used_percent":53.0,"window_minutes":10080,"resets_at":1779083341},
 "credits":null,"plan_type":"plus","rate_limit_reached_type":null}
```

- `primary` 常见 **300 分钟（5 小时）滚动窗**，`secondary` 常见 **10080 分钟（7 天）周窗**（真实 v0.130 plus 账号；官方文档示例 15 分钟，说明随计划/桶不同）。**不要硬编码窗口长度**，按字段展示。
- `used_percent` 可 >100；`resets_at` 是 **Unix 秒**（旧版本出现过 `resets_in_seconds`，见 issue #14728，解析需兼容）。
- 多桶时代（`rateLimitsByLimitId`：`codex`、`codex_other`…）需按 `limit_id` 分组展示；`plan_type` 如 `plus`/`pro`；`credits{has_credits,unlimited,balance}`；`rate_limit_reached_type` 标识“已触顶”类型。
- **API key（非 ChatGPT 计划）会话通常没有 rate limit 快照**；`rate_limits` 可能为 `null`（第三方统计：72/176 个真实 transcript 含 rate_limits，见 caprock 笔记）。UI 要显示“不可用”而不是 0%。

### 8.3 `codex exec --json` 没有额度

【源码】v0.172 `exec/src/exec_events.rs` 的 `ThreadEvent` 只有 `thread.started / turn.started / turn.completed / turn.failed / item.started / item.updated / item.completed / error`，`turn.completed` 仅带 `usage{input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens}`；**无 rate limit 字段**（官方文档同）。历史上 issue #14728 正是请求补上 rate_limits，说明 exec 模式长期缺失。→ 若 App 用 `codex exec` 跑受控任务，额度必须另取（读该任务的 rollout 或 app-server `account/rateLimits/read`）。

### 8.4 附：statusline provider（实验性，但是“官方快照通道”）

【源码】`codex-rs/skills/src/assets/samples/create-statusline/` + `tui/src/statusline_provider/*`：任何 **MCP stdio server** 在 `tools/list` 里用一个工具声明 `_meta["openai/ui"].entrypoints=[{"type":"statusline","resourceUri":"ui://…"}]`，TUI 选择该 provider 后每约 1s 发 `resources/read`，请求的 `params._meta["com.openai/codex-statusline-state"]` 携带完整快照（`statusline.d.ts`）：

```jsonc
{"account":{"rate_limits":[{"limit_id":"codex","limit_name":null,
   "primary_limit":{"used_percent":57.0,"window_minutes":300,"resets_at":1778654654},
   "secondary_limit":{...}}]},
 "app":{"cli_version":"0.172.0","display_mode":"standard"},
 "config":{"statusline_items":["model","context-used"]},
 "thread":{"id":"<uuid>","name":null,
   "agent":{"state":"working"},              // starting|ready|working|waiting|thinking
   "model":{"id":"gpt-5.2-codex","display_name":"…","provider":"openai","reasoning_level":"high"},
   "workspace":{"cwd":"<PROJECT_DIR>"},
   "approval":{"policy":"on-request","reviewer":"user"},
   "usage":{"context":{"context_window_size":272000,"used_tokens":11000,"used_percentage":4},
            "total":{"total_input_tokens":…,"cache_read_input_tokens":…,"output_tokens":…}}}}
```

价值：**状态/模型/上下文/额度/审批一次给全**，且是官方生成的 TS 类型。限制：需要开启实验特性、注册 MCP server、在 TUI `/statusline` 选中 provider；只在 TUI 前台有效；MCP 返回 UI tree 有 64KiB/1s 超时限制。可作为“深度集成”可选项。

---

## 9. 控制能力（终止 / 恢复 / 审批 / 继续）

### 9.1 命令与接口清单

| 能力 | 手段 | 风险/限制 |
| --- | --- | --- |
| 继续交互会话 | `codex resume <SESSION_ID\|name>`、`codex resume --last [--all] [--include-non-interactive]`（在 TUI 内也可 `/resume`） | 需要终端；`--last` 默认按 cwd 过滤；不适用于远程 app-server 由 `--remote` 接管 |
| 继续非交互会话 | `codex exec resume [--last] <id> "prompt"`；`codex exec fork <id> "prompt"`；`-o/--output-last-message` 落盘最终消息 | 新起进程；若原会话仍被 TUI 打开，写锁冲突 → 失败（提示 “already has an active writer”）。**不要 kill 原进程强抢** |
| 投递消息给已有会话 | `codex queue --thread <id> --message "…" [--resume] [--remote …]` | 只是**持久化排队**（queue_1.sqlite）；无法注入正在运行的 TUI；`--resume` 失败仅告警；不支持 `--model/-image` |
| 打断当前 turn | app-server `turn/interrupt {threadId,turnId}`（返回后 turn 状态 `interrupted`）；TUI 内 Esc / Ctrl-C | 只能控制“自己的 app-server 连接”；本机 TUI 内嵌 app-server 无 socket，外部不可达 |
| 主动开新 turn | app-server `turn/start`、`turn/steer`（追加到活动 turn） | 需要 app-server 连接 + 登录；会与 TUI 争抢写锁 |
| 审批 | app-server 审批 request/response（`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`）；hooks `PermissionRequest` 返回 allow/deny | 本机 TUI 的审批只能在终端里点；hook 代审需要 trust；`acceptWithExecpolicyAmendment` 等选项要谨慎 |
| fork / 归档 / 删除 | `codex fork`、`codex archive|unarchive|delete <id>`；app-server `thread/fork|archive|delete|unarchive` | 删除不可恢复；归档会移动 rollout 到 `archived_sessions/` |
| 压缩上下文 | app-server `thread/compact/start`；`/compact` | 压缩后 token 统计需重基 |
| 远程管理 | `codex app-server --listen unix://PATH` / `ws://127.0.0.1:PORT`，客户端 `codex --remote …`、`codex exec --remote`；managed daemon：`codex app-server daemon start|stop|restart…`，`codex remote-control start|stop` | app-server 实验性；非 loopback WebSocket 默认无鉴权（需 `--ws-auth capability-token --ws-token-file …`）；daemon 仅 SSH/远程场景 |
| 终止进程 | 发 SIGINT/SIGTERM 给 Codex PID；`kill -9` 兜底 | 非官方契约：SIGINT 近似 Ctrl-C，可能只中断当前任务；SIGKILL 可能导致最后几行未落盘、pid/lock 文件残留（写锁由 OS 释放，锁文件可清理）。**优先用 app-server 或 TUI 操作** |

### 9.2 app-server 最小控制示例（stdio JSON-RPC）

```bash
codex app-server --listen stdio://        # 默认；JSONL 每行一个 JSON-RPC
# 或 codex app-server --listen unix:///tmp/codex.sock   /   ws://127.0.0.1:4500
```

```json
{"method":"initialize","id":0,"params":{"clientInfo":{"name":"agents_monitor","title":"Agents Monitor","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}
{"method":"initialized","params":{}}
{"method":"thread/list","id":1,"params":{"pageSize":20}}
{"method":"thread/resume","id":2,"params":{"threadId":"<uuid>","excludeTurns":true}}
{"method":"turn/start","id":3,"params":{"threadId":"<uuid>","input":[{"type":"text","text":"继续修复测试"}]}}
{"method":"turn/interrupt","id":4,"params":{"threadId":"<uuid>","turnId":"<turn-id>"}}
{"method":"account/rateLimits/read","id":5}
```

服务端推送（无 id）：`thread/started`、`thread/status/changed`（`status:{type:"active",activeFlags:["waitingOnApproval"|"waitingOnUserInput"]}` / `idle` / `notLoaded` / `systemError`）、`turn/started`、`turn/completed`、`item/started|updated|completed`、`item/agentMessage/delta`、`account/rateLimits/updated`、审批 request（`item/commandExecution/requestApproval` 等）。【官方文档】App Server；【源码】`app-server-protocol/src/protocol/{common.rs,v2/thread.rs}`。

> 注意：本机 TUI（`codex`）与 `codex exec` 现在都内嵌 in-process app-server（【源码】`app-server-client/README.md`：`codex-exec`、`codex-tui` 都走它），**不监听 socket**。想要控制面必须显式另起 `codex app-server --listen …`，或在 `--remote` 模式下让 TUI 连到该 server。监控 App 不要假设能连上“用户正在用的那个 TUI”。

### 9.3 审批的可行边界（对监控 App 很关键）

- 本机 TUI：**不可从外部代审批**。只能展示“等待审批”状态（从 rollout 的 `*_approval_request` 事件）+ 提醒用户回终端。
- 若由 App 自己托管会话（App 启动 `codex app-server` 并 `turn/start`）：可以完整接管审批（allow/deny/acceptForSession/cancel；文件变更同理），这是唯一“全自动可控”的路径。
- hooks `PermissionRequest` 可以 allow/deny 但要求 hook 已 trust 且启用；`continue:false` 等字段在部分事件不支持（官方文档明确）。
- 修改 `approval_policy`/`sandbox_mode`（config 或 `-c`/`--sandbox`/`--ask-for-approval`）只影响**新会话/新 turn**，且属于降低安全边界，需要显式确认。

---

## 10. 推荐集成方案（给桌面 App 的落地建议）

### 10.1 分阶段方案

**P0（默认，零配置侵入）**
1. 发现 `CODEX_HOME`（env → `~/.codex`），扫描 `sessions/**` + `archived_sessions/**`；若 `state_5.sqlite` 可读，用 `threads` 表做列表加速。
2. rollout tailer（每 1s 轮询 + FSEvents 触发）解析 §4，构建会话/轮次/工具/用量/额度/plan 内存模型；SQLite 持久化（注意敏感内容加密）。
3. 写锁探测判定“是否被活进程持有”，`lsof` 反查 PID 与 cwd；进程名/启动时间辅助。
4. 展示：会话列表（cwd、模型、状态、最近消息、token/额度、todo 进度）、会话详情（事件时间线）、全局额度卡片（从任意最近 `token_count` 取最大值 + 时间）。
5. 若用户开启“完成通知”：写入 `notify` wrapper（保留旧 notifier），收 `agent-turn-complete` 做即时刷新/提醒。

**P1（可选，用户显式开启）**
6. hooks 增强（§6.3）：实时工具/审批/子 agent；带 trust 引导。
7. app-server sidecar：App 自己拉起 `codex app-server --listen unix://<app 私有路径>`，用于 `thread/list|read`、`account/rateLimits/read`、可选 `turn/interrupt`；UI 明确“这是 App 管理的 Codex，不是用户 TUI”。

**P2（高级）**
8. statusline provider（§8.4）获取 TUI 前台精确快照；
9. 托管会话（App 作为 app-server 客户端创建 turn，处理审批），实现“App 内新建/继续/打断 Codex 任务”。

### 10.2 建议的 notify 配置与 wrapper

```toml
# ~/.codex/config.toml
notify = ["/usr/local/bin/codex-monitor-notify", "--spool", "/Users/<user>/Library/Application Support/AgentsAssistant/codex-notify.spool"]
```

wrapper 行为（务必 <100ms 返回，Codex 不读取输出）：

```python
#!/usr/bin/env python3
import json, os, sys
payload = json.loads(sys.argv[-1])          # Codex 追加的最后一个 argv 就是 JSON
payload["_ppid"] = os.getppid()             # 触发进程 PID（技巧，做弱关联）
payload["_cwd"] = os.getcwd()               # 继承会话 cwd
# 1) 若存在旧 notifier（安装时记录），用 subprocess.Popen 异步转发
# 2) 追加写入 spool 文件（O_APPEND 一行一个 JSON），或 Unix socket sendto 给 App
# 3) 绝不阻塞、不弹窗、不访问网络
```

> 安全：notify 载荷含 `input-messages` 与最终回答，可能含密钥；spool 文件权限 0600，App 读后即删或加密。

### 10.3 事件映射表（rollout → UI 状态）

| rollout 事件 | UI 状态/展示 |
| --- | --- |
| `session_meta` | 会话卡片：项目=cwd、来源=originator、版本=cli_version、git 分支 |
| `turn_context` | 模型/effort/审批模式/沙箱徽章 |
| `task_started` | 状态=Working，turn 计时开始 |
| `agent_message`(commentary/final) / `agent_reasoning` | 流式消息/“思考中” |
| `exec_command_begin/end` | 工具执行条目（命令、cwd、退出码、耗时） |
| `patch_apply_begin/end` | 文件变更条目（+/- 行、路径，内容可选脱敏） |
| `mcp_tool_call_begin/end` | MCP 工具条目 |
| `web_search_begin/end` | 搜索条目 |
| `*_approval_request` / `request_user_input` | 状态=WaitingApproval，高亮提醒 |
| `plan_update` / `update_plan` | Todo 面板（pending/in_progress/completed） |
| `token_count` | token 用量/上下文百分比/额度卡片更新（覆盖式） |
| `task_complete` | 状态=Completed/Idle，最终消息，时长 |
| `turn_aborted` | 状态=Aborted（原因） |
| `error`/`stream_error` | 错误角标 + 详情 |
| `compacted` | 上下文已压缩标记 |
| `SessionEnd`/进程消失 | 状态=Ended/Archived |

### 10.4 统一 Session 模型（建议字段）

```ts
type CodexSession = {
  codexHome: string; sessionId: string; rolloutPath: string;
  cwd: string; cliVersion: string; originator: string; modelProvider: string;
  git?: { sha?: string; branch?: string; repoUrl?: string };
  source?: "cli" | "vscode" | "custom:..." | string;
  status: "unknown"|"starting"|"idle"|"working"|"waitingApproval"|"completed"|"aborted"|"error"|"ended"|"archived";
  process?: { pid: number; startedAt?: string; alive: boolean };
  writerLockHeld: boolean;
  currentTurn?: { turnId: string; startedAt: number; model?: string; effort?: string };
  context: { windowSize?: number; usedTokens?: number };       // 来自 token_count
  usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningTokens: number; totalTokens: number };
  rateLimits?: { limitId: string; planType?: string;
    primary?: { usedPercent: number; windowMinutes?: number; resetsAt?: number };
    secondary?: { usedPercent: number; windowMinutes?: number; resetsAt?: number } };
  plan?: { step: string; status: "pending"|"in_progress"|"completed" }[];
  lastAgentMessage?: string; lastError?: string; lastEventAt: number;
  toolCalls: { callId: string; name: string; status: "running"|"ok"|"error"; command?: string; exitCode?: number }[];
};
```

---

## 11. 风险与限制（务必在 App 里降级处理）

1. **格式非契约**：rollout 是内部持久化格式，官方文档明确 “transcript format isn't a stable interface”。升级可能改字段（0.130→0.172 已新增 `ordinal/session_id/history_mode/permission_profile/token_usage_record` 等字段，并引入 `.jsonl.zst` 压缩）。解析器必须 permissive（未知字段忽略、未知 type 忽略、缺字段容错）+ 版本号记录 + 遥测告警。
2. **本地时区目录/文件名 vs UTC 行时间**：跨时区/夏令时可能出现“日期目录与事件日期差一天”。排序、按日统计以行内 `timestamp` 为准。
3. **写锁是实现细节**：`thread-writer-locks` 目录与 flock 语义未在公开文档承诺；Windows 语义需单独实现；探测失败时应降级到 mtime+进程扫描，不要报错。
4. **PID 归属**：一个进程多 thread、thread 可能被 fork/revert 成多个 rollout 文件；`lsof` 在文件极多时开销大（建议只对活跃/近 24h 文件做，或直接读锁替代）。
5. **notify 单值覆盖**：会覆盖用户已有 notifier；必须先读旧值并链式转发，否则属于破坏性配置修改。`notify` 的 stdout/stderr/stdin 均为 null，失败静默（源码中 spawn 失败只记 hook 失败），排障困难。
6. **hooks 信任摩擦**：非托管 hook 需要 review+trust（hash 变化需重新 trust），企业环境可能被 `requirements.toml` 的 `allow_managed_hooks_only` 禁用；写入用户配置需要明确同意与回滚方案。
7. **额度不可得**：API key 账号、部分 provider、`codex exec` 会话可能没有 rate_limits；`credits`/`planType` 也可能缺失。UI 显示“未知”而不是 0。
8. **隐私**：rollout 包含完整 prompt、工具输出、文件内容（`patch_apply_end.changes` 带文件全文）、可能含密钥/token。**本地加密存储、最小化采集（默认不落完整正文）、提供一键清除、遵循用户数据边界**；不要默认上传云端。
9. **app-server 实验性**：非 loopback WebSocket 默认无鉴权；`--ws-auth` 需自行配置；`thread/*` 部分字段需 `experimentalApi:true`；版本间 method/字段变动风险高于 rollout。
10. **不要写 JSONL**：追加/改写会破坏 resume、token 统计与压缩索引；唯一支持的控制面是 CLI/app-server。**不要删除 `~/.codex` 下文件**（除非用户显式操作 archive/delete，走官方命令）。
11. **多 CODEX_HOME / 多账号**：`CODEX_HOME`、`CODEX_SQLITE_HOME`、profile（`profile-name.config.toml`）都可能改变路径；企业 cloud config/MDM 可覆盖行为。App 需要“发现多个 home”的能力。

---

## 12. 证据链接

**官方文档（learn.chatgpt.com，可追加 `.md` 获取 Markdown）**
- Codex App Server（JSON-RPC、threads/turns、审批、rate limits）：https://learn.chatgpt.com/docs/app-server.md
- Hooks（事件、输入/输出字段、信任、config 形状）：https://learn.chatgpt.com/docs/hooks.md
- 配置参考（notify / hooks / history / sqlite_home / otel）：https://learn.chatgpt.com/docs/config-file/config-reference.md
- 非交互模式（`codex exec --json`、`--output-last-message`、`resume`）：https://learn.chatgpt.com/docs/non-interactive-mode.md
- CLI 命令参考（`resume/fork/queue/archive/delete`、`--remote`、`app-server --listen`）：https://learn.chatgpt.com/docs/developer-commands.md
- 文档索引：https://learn.chatgpt.com/llms.txt

**上游源码（openai/codex, main）**
- 版本：https://github.com/openai/codex/releases/tag/rust-v0.172.0
- rollout 行/枚举：https://github.com/openai/codex/blob/main/codex-rs/history/src/lib.rs
- rollout wire 形状：https://github.com/openai/codex/blob/main/codex-rs/history/src/rollout_payload.rs
- 文件命名/目录：https://github.com/openai/codex/blob/main/codex-rs/rollout/src/rollout_file_name.rs
- 写入/flush/压缩：https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs 、https://github.com/openai/codex/blob/main/codex-rs/rollout/src/compression.rs
- 写锁：https://github.com/openai/codex/blob/main/codex-rs/rollout/src/writer_lock.rs 、live writer：https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/live_writer.rs
- 协议事件/额度结构：https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs
- plan/todo：https://github.com/openai/codex/blob/main/codex-rs/protocol/src/plan_tool.rs
- `notify` 旧实现与载荷：https://github.com/openai/codex/blob/main/codex-rs/hooks/src/legacy_notify.rs
- `notify` 配置字段：https://github.com/openai/codex/blob/main/codex-rs/core/src/config/mod.rs
- hooks 输入 schema（生成物）：https://github.com/openai/codex/tree/main/codex-rs/hooks/schema/generated
- `codex exec --json` 事件枚举：https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs
- app-server 方法表：https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/common.rs
- thread status：https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/thread.rs
- CLI 子命令：https://github.com/openai/codex/blob/main/codex-rs/cli/src/main.rs
- app-server daemon（pid 文件/生命周期）：https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md
- SQLite 状态库文件名：https://github.com/openai/codex/blob/main/codex-rs/state/src/sqlite.rs
- 线程元数据字段：https://github.com/openai/codex/blob/main/codex-rs/state/src/model/thread_metadata.rs
- history.jsonl 格式：https://github.com/openai/codex/blob/main/codex-rs/message-history/src/lib.rs
- statusline 快照契约：https://github.com/openai/codex/blob/main/codex-rs/skills/src/assets/samples/create-statusline/references/statusline.d.ts
- TUI 额度刷新节奏：https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/rate_limits.rs
- ACP 适配器（可选的另一种控制前端）：https://github.com/agentclientprotocol/codex-acp

**真实样本 / 第三方格式分析**
- 真实 rollout（v0.130 VS Code，含 token_count+rate_limits）：https://huggingface.co/datasets/mofazzelhmorshed/agent/blob/main/rollout-2026-05-13T00-11-28-019e1f88-5232-7270-93c7-af4eb01c3427.jsonl
- rollout 解析器测试夹具（v0.150，新字段/ordinal）：https://github.com/jlevy/urollup/tree/main/crates/urollup-core/tests/fixtures/codex-rollout
- 格式参考（outer/inner 类型矩阵）：https://github.com/clickhouse/nerve/blob/c1852089f0eafa62ee81ee34c78cf3460caaeb9c/docs/codex-sync-format.md
- 格式与坑（版本差异、token 核算）：https://github.com/repowise-dev/skiplevel/blob/main/docs/schema-notes-codex.md
- 真实 transcript 统计（rate_limits 覆盖率、zst）：https://github.com/dspv/caprock/blob/3517d01d5ff3fcb5d664588753c576feb6fd92ac/.ai/19-codex.md
- exec 模式 rate_limits 缺失的历史 issue：https://github.com/openai/codex/issues/14728
- `notify` 旧版文档（v0.63，含 Python 示例）：https://github.com/openai/codex/blob/rust-v0.63.0/docs/config.md

---

## 13. 附录：本机实测记录

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| Codex 可执行 | `command -v codex` | 未找到 |
| 数据目录 | `ls -d ~/.codex` | No such file or directory |
| Homebrew | `brew list --formula \| grep -i codex` | 空 |
| npm 全局 | `npm ls -g --depth=0` | 无 `@openai/codex` |
| 进程 | `ps -axo pid,ppid,command \| grep -i [c]odex` | 无 Codex 进程 |
| 安装痕迹 | `mdfind -name codex` | 仅 Zed ACP 图标/注册表，无 CLI |
| 系统 | `sw_vers` / `uname -m` | macOS 27.3 / arm64 |
| flock 探测可行性 | 临时文件 + 双进程 `fcntl.flock(LOCK_EX\|LOCK_NB)` | 被占用返回 errno 35（EWOULDBLOCK），释放后 LOCK_FREE ✅ |
| lsof 反查 PID 可行性 | `lsof -F pct /tmp/locktest/demo.lock` | 返回持有进程 PID ✅ |
| zstd 解压依赖 | 需在 App 内实现/绑定 zstd（macOS 无系统 CLI 保证） | 待接入 |

> 结论：**本机无法产出真实 Codex 数据**；建议在装有 Codex 的机器上执行 §2 的复测清单，并把本文 §4.4 的样例与新机器上的真实 rollout 做逐字段比对后，再固化解析器契约（尤其是 `event_msg` 新变体与 `token_usage_record`）。
