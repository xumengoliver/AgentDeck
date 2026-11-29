# Claude Code 本地可观测性与控制接口调研

> **调研目标**：为 AgentDeck（`AgentDeck — 跨平台多 Agent 监控台`，Tauri + React）摸清 Claude Code 的本地可观测面与控制面，并给出可直接落地的 Adapter 方案。
>
> **调研日期**：2026-11-29（Asia/Shanghai）
> **方法**：① 本机只读勘察（`~/.claude`、`~/.claude.json`、进程、命令、历史）；② 官方文档（<https://code.claude.com/docs>，当前文档对应 Claude Code 2.1.3xx）；③ 官方 npm 包 `@anthropic-ai/claude-code@2.1.332` 及其 darwin-arm64 原生产物（383 MB）内的字符串取证，用于交叉验证官方文档未写明的本地文件结构；④ 社区独立解析器对真实 transcript 的验证结果（proof-of-done，针对 2.1.281）。两路以上来源互相印证后才写进本文。
> **证据分级**：**A = 官方文档/官方 CLI 契约**；**B = 官方二进制内的实现符号/官方包内产物（无稳定性承诺）**；**C = 本机实测**；**D = 社区验证/推断（标注版本，易变）**。
> **隐私**：本文只记录路径、字段名、枚举值、计数与结构；不包含任何用户的 prompt、回复、工具参数原文、凭据或项目正文。文中的 JSONL/JSON 样例均为**官方文档示例或按已证实的字段形状构造的合成脱敏样例**，不是本机真实数据。

---

## 0. 结论先行（TL;DR）

### 0.1 五个核心判断

1. **本机没有安装 Claude Code**：`~/.claude`、`~/.claude.json` 均不存在，`claude` 不在 PATH，npm 全局包、`/Applications`、`mdfind`、`zsh_history` 全部无痕迹。因此**本文无法提供“本机真实 JSONL”**；所有结构结论来自官方文档 + 官方 2.1.332 npm 包二进制 + 社区对 2.1.281 真实 transcript 的验证。真机落地前必须按 §11.A 做一次实测核验。
2. **Claude Code 是当前所有 Agent 里可观测面最完整的**：34 个官方 hook 事件、`statusLine` 命令（官方 JSON 含 cost/context/**5 小时与 7 天额度**）、`~/.claude/projects/**/*.jsonl` 全量 transcript、`~/.claude/sessions/<pid>.json` 运行中登记文件，以及官方面向脚本的 `claude agents --json`。**它应当作为 AgentDeck 统一 schema 的“参考实现”**。
3. **“运行中”有两条可靠通道**：① 官方支持的 `claude agents --json`（文档明确说这是“从脚本读取会话状态”的受支持方式，含 `state/status/waitingFor/pid`）；② `~/.claude/sessions/<pid>.json`（CC 自己用于检测并发会话与崩溃的进程登记文件，文件名即 PID）。transcript mtime、`pgrep` 只能做兜底。
4. **额度（5 小时/周限额）只有一条官方本地通道**：`statusLine` 脚本 stdin 里的 `rate_limits` 对象（Pro/Max/Ultra 或企业 gateway 才有；首次 API 响应后出现；**不落盘**，需要自己 tee 保存）。本地磁盘上没有任何配额文件；`stats-cache.json` 只有 token/成本聚合。内部 `/api/oauth/usage` 端点存在但非公开契约（§7.5），不建议作为产品依赖。**其余情况只能估算，且必须标注“估算/未知”。**
5. **控制能力分层**：恢复会话（`claude --resume/-c/--fork-session`）、后台会话管理（`claude agents/attach/logs/stop/respawn/rm/daemon`）是官方稳定能力；**前台交互会话的终止/注入 prompt 没有官方 API**（只能发信号或通过会话 inbox socket，均属半内部手段）；**审批拦截**可以用 `PermissionRequest` hook 代答 + `PreToolUse` 拦截，但不能绕过 deny/ask 规则，且交互场景存在与用户同时决策的竞态。

### 0.2 最佳集成方案（一句话）

> **L1 Hook 事件流（HTTP 直推本地 daemon）+ L1 statusLine tee（唯一官方实时 token/成本/上下文/额度源）+ L2 JSONL 增量 tail（明细/历史/结果/工具调用）+ L1 `claude agents --json` 轮询（官方会话注册表与存活判定）**，四路合并进 AgentDeck 状态机；审批另走 `PermissionRequest` hook 代答（可选、默认关闭）。

### 0.3 关键数据源速查

| 数据 | 首选来源 | 字段 | 证据 |
|---|---|---|---|
| 会话清单/存活/PID | `claude agents --json --all` | `kind,state,status,pid,waitingFor,startedAt,cwd,sessionId,id,name` | A：agent-view#list-sessions-as-json |
| 运行中兜底/PID | `~/.claude/sessions/<pid>.json` | `cwd,startedAt,procStart,kind,sessionId,status,entrypoint,pidDomain`（PID 在文件名） | B（2.1.332 二进制）+ A（claude-directory 提及该目录） |
| 状态机事件 | hooks（34 事件） | 见 §5 | A |
| 模型/上下文/成本/额度 | statusLine stdin JSON | `model.*,context_window.*,cost.*,rate_limits.*` | A：statusline#available-data |
| token 明细/工具调用/结果 | `~/.claude/projects/<project>/<session>.jsonl` | 行见 §3 | A（位置）+ B/D（行结构） |
| todo/任务 | `~/.claude/tasks/` + `TaskCreated/TaskCompleted` hooks | `id,subject,description,activeForm,status,owner,...` | B（2.1.332 二进制）+ A（hooks） |
| 精确成本 | statusLine `cost.total_cost_usd` / OTel `claude_code.cost.usage` / `api_request.cost_usd` | 客户端按 list price 估算 | A |
| 5h/周额度 | statusLine `rate_limits`（官方）；否则估算/未知 | `five_hour.used_percentage,resets_at`；`seven_day.*` | A（statusline#rate-limit-usage） |
| 历史 prompt（勿采正文） | `~/.claude/history.jsonl` | `display,pastedContents,timestamp,project,sessionId` | B（2.1.332 二进制校验逻辑） |

---

## 1. 本机勘察与证据来源

### 1.1 本机实测（C 级，负结果）

| 检查项 | 命令 | 结果（2026-11-29 15:28–15:34） |
|---|---|---|
| 配置目录 | `ls -la ~/.claude` | **No such file or directory** |
| 全局状态文件 | `ls ~/.claude.json` | **不存在** |
| CLI | `which -a claude` / `claude --version` | 空 / `command not found` |
| npm 全局 | `npm ls -g --depth=0` | 仅 `@deveco/deveco-code@0.3.0-stable`、`npm@12.2.3` |
| 应用 | `ls /Applications \| grep -i claude`、`mdfind -name "Claude Code"` | 均为空（无 Claude Code / Claude Desktop） |
| 使用痕迹 | `grep -ci claude ~/.zsh_history` | **0** |
| 常见安装路径 | `~/.local/bin/claude`、`~/.claude/local/claude`、`/opt/homebrew/bin/claude` 等 | 均不存在 |

**结论**：本机（当前 macOS 账户 / 该沙箱环境）**没有安装过 Claude Code**，无法读取真实 `~/.claude/projects/**/*.jsonl`，也无法验证 hook 实际触发。若用户实际在另一台机器 / 另一个账户使用 Claude Code，请在那台机器上执行 §11.A 的只读审计脚本后回填数据。

> 对 AgentDeck 的直接含义：Claude 适配器的 Integration 状态在本机应为 `not_installed`；`src/demo/demoSnapshot.ts` 里的 Claude 卡片是手写演示数据，**不得**当作真实 fixture。CI 建议用下方“合成样例”（§3.7）做解析测试。

### 1.2 证据来源与版本

| 编号 | 来源 | 用途 | 证据等级 |
|---|---|---|---|
| A1 | 官方 hooks 参考 <https://code.claude.com/docs/en/hooks>（含 34 个事件的输入/输出/决策控制） | hook 事件面 | A |
| A2 | 官方 statusLine <https://code.claude.com/docs/en/statusline>（stdin JSON 全量字段、`rate_limits`、更新时机） | 成本/上下文/额度 | A |
| A3 | 官方 sessions <https://code.claude.com/docs/en/sessions>；claude-directory <https://code.claude.com/docs/en/claude-directory> | transcript 位置/保留期/目录清单 | A |
| A4 | 官方 agent view <https://code.claude.com/docs/en/agent-view>（`claude agents --json`、后台会话、supervisor） | 会话注册表 | A |
| A5 | 官方 CLI reference <https://code.claude.com/docs/en/cli-reference>、commands <https://code.claude.com/docs/en/commands>、headless <https://code.claude.com/docs/en/headless> | 恢复/控制/结构化输出 | A |
| A6 | 官方 costs <https://code.claude.com/docs/en/costs>、monitoring-usage（OTel）<https://code.claude.com/docs/en/monitoring-usage> | 用量/成本/额度 | A |
| A7 | 官方 permissions <https://code.claude.com/docs/en/permissions>、permission-modes、settings | 审批与优先级 | A |
| A8 | 官方 cross-session messaging <https://code.claude.com/docs/en/cross-session-messaging>、remote-control | 会话消息/远程控制 | A |
| B1 | npm 包 `@anthropic-ai/claude-code@2.1.332`（2026-11-24 build，darwin-arm64 原生二进制 383,795,280 B） | `sessions/*.json`、`tasks/`、`ide/*.lock`、`stats-cache.json`、`history.jsonl` 的内部 schema；端点字符串 | B（官方产物但无稳定性承诺） |
| D1 | proof-of-done `docs/transcript-format.md`（<https://github.com/B0yko/proof-of-done/blob/e83be632fd29dc37517a60d6c34aa302e73e9801/docs/transcript-format.md>，明确“Verified against Claude Code 2.1.281, macOS”） | transcript 行结构、字段、后台任务通知、子代理 | D |
| D2 | 社区解析器（ccusage / claude-code-log / wlog / claude-deck 等公开实现） | 交叉印证 `assistant.message.usage` 计费口径 | D |

### 1.3 取证复现命令（只读，不对 `~/.claude` 做任何写操作）

```bash
# 1) 是否为本机安装
command -v claude && claude --version || echo "no claude"
ls -la ~/.claude ~/.claude.json 2>&1 | head

# 2) 官方二进制内取证（不安装、不执行；在临时目录解包 npm 包）
mkdir -p /tmp/ccinspect && cd /tmp/ccinspect
npm pack @anthropic-ai/claude-code@2.1.332 --pack-destination .
npm pack @anthropic-ai/claude-code-darwin-arm64@2.1.332 --pack-destination .
tar -xzf anthropic-ai-claude-code-darwin-arm64-2.1.332.tgz
strings -a -n 5 package/claude > strings.txt
# 例：查看 sessions/<pid>.json 的读取校验逻辑
grep -a -o -E '.{0,200}function PJl.{0,3000}' strings.txt | head -1
# 例：查看 stats-cache 默认结构
grep -a -o -E '.{0,120}stats-cache\.json.{0,800}' strings.txt | head -2
```

> 说明：`strings` 输出为压缩后的 JS（Bun 打包），可读性差但字段名/路径/枚举值可信；本文标注为 B 级的结论均用此方法得到，并尽量用官方文档做二次印证。

---

## 2. `~/.claude` 目录与文件（权威清单）

### 2.1 目录总览

位置可用环境变量 [`CLAUDE_CONFIG_DIR`](https://code.claude.com/docs/en/env-vars) 整体重定向（多账号/多配置根场景必须支持）。下表为当前 2.1.3xx 的目录清单；“稳定性”一列是 AgentDeck 可直接依赖的程度，不是官方承诺。

| 路径（`~/.claude/` 下） | 内容 | 建议用途 | 稳定性 / 证据 |
|---|---|---|---|
| `settings.json` | 用户级设置：permissions、**hooks**、**statusLine**、env、model、cleanupPeriodDays 等 | 安装 hook/statusLine 的目标文件 | A（settings 文档）；可写但必须合并+备份 |
| `<project>/.claude/settings.json`、`settings.local.json` | 项目级设置 | **不要改**（影响仓库/他人） | A |
| `~/.claude.json`（注意在 home 根，不在 `.claude/` 内） | 账号信息、按项目 trust、个人 MCP、UI 开关；二进制可见键含 `oauthAccount`、`projects`、`hasCompletedOnboarding`、`numStartups` 等 | 只读项目信任/账号展示（可脱敏） | A（claude-directory）；B（键名）；**内部结构易变** |
| `projects/<project>/<session-id>.jsonl` | **会话 transcript**（消息、工具调用/结果、请求参数、系统提示词、工具定义） | 明细/历史/结果/token/工具 | A（位置、内部格式警告）；B/D（行结构） |
| `projects/<project>/<session>.orphaned-<ts>-<suffix>.jsonl`、`<session>.jsonl.superseded-<ts>` | 被 set aside 的旧 transcript（不出现在会话选择器） | 解析时要跳过/去重 | A |
| `projects/<project>/<session-id>/subagents/agent-<agent-id>.jsonl`、`agent-<agent-id>.meta.json` | 子代理 transcript 与元数据（`agentType`、`description`、`toolUseId`、`spawnDepth`） | 子 Agent 树/并行度 | A（claude-directory）+ D |
| `projects/<project>/<session-id>/tool-results/` | 超大工具输出落盘、MCP 图片副本 | 按需懒读（结果详情） | A |
| `projects/<project>/<session-id>/mcp-tasks/` | 可恢复的 MCP 长任务状态 | 一般不读 | A |
| `file-history/<session-id>/` | 编辑前文件快照（checkpoint restore） | **默认不读**（含文件内容，敏感） | A |
| `plans/` | 计划模式生成的计划 Markdown | 可选展示（敏感） | A |
| `debug/` | 仅 `--debug` / `/debug` 时写入的会话日志 | 诊断 | A |
| `paste-cache/`、`uploads/<session>/`、`image-cache/<session>/`（旧版） | 大粘贴内容、远程附件、历史图片 | 默认不读（正文敏感） | A |
| `session-env/` | 每会话环境元数据；`CLAUDE_ENV_FILE` hook 写入的 export 行会在此被执行 | **默认不读**（环境变量值，敏感） | A（claude-directory）+ B |
| `tasks/<taskListId>/<taskId>.json`、`tasks/<taskListId>/.highwatermark` | 任务清单（TaskCreate/TaskUpdate 工具）；每项一个 JSON 文件 | todo/进度展示 | B（2.1.332 二进制 schema）+ A（Task 相关 hooks） |
| `shell-snapshots/` | Bash 工具每次执行前加载的 shell 初始化快照（aliases/functions，清理退出即删、崩溃遗留下次 sweep） | 不读 | A |
| `backups/` | `~/.claude.json` 历史备份（保留 5 份） | 不读 | A |
| `usage-data/` | `/insights` 生成的 `report.html` 与时间戳副本、per-session 分析缓存 | 可选统计 | A |
| `sessions/<pid>.json` | **每个运行中会话一个登记文件**（并发/崩溃检测）；文件名 = 进程 PID | **运行判定/PID 核心** | A（claude-directory 提及目录）+ B（2.1.332 schema，§4.1） |
| `jobs/<id>/state.json`、`jobs/<id>/tmp/` | 后台会话状态（agent view 使用）；`CLAUDE_JOB_DIR` 指向该目录 | **不要直接解析**（官方明确非稳定接口），用 `claude agents --json` | A（agent-view#where-state-is-stored） |
| `daemon/roster.json`、`daemon.log`、`daemon.json` | 后台会话 supervisor（守护进程）状态/日志/配置 | 用 `claude daemon status/logs` | A |
| `teams/` | agent teams 状态 | 可选 | A |
| `ide/<port>.lock` | IDE 集成锁文件，JSON 含 `workspaceFolders`、`pid`、`ideName`、`transport`、`runningInWindows`、`authToken` | 判断 IDE 连接（不用于会话状态）；**authToken 敏感** | B（2.1.332 二进制 schema） |
| `stats-cache.json` | `/usage` 展示的**聚合 token/成本**缓存（按天/按模型） | 历史用量趋势（非配额） | A（claude-directory “Aggregated token and cost counts”）；B（schema，§7.2） |
| `history.jsonl` | 用户输入过的 prompt 历史（上箭头/Ctrl-R/`!` 补全） | **默认不读正文**；最多取时间戳做活跃度 | A + B（schema，§7.2） |
| `.credentials.json` | 登录凭据（OAuth） | **绝不读取** | A |
| `policy-limits.json`、`remote-settings.json`（+`.stamp.json`） | 企业策略/托管设置缓存 | 不读 | A |
| `plugins/`、`skills/`、`agents/`、`commands/`、`output-styles/`、`rules/`、`agent-memory/`、`workflows/` | 配置面 | 不读（安装器可检查自己的 marker） | A |
| `todos/`、`statsig/`、`logs/` | **旧版遗留目录，当前版本不再写入**，启动 sweep 会删 | 不依赖 | A（claude-directory） |

**保留期**：`cleanupPeriodDays` 默认 30 天、最小 1（设为 0 会校验失败）；`sessions/` 不在按龄清理之列（会话退出即删、崩溃遗留下次启动清）；Claude Desktop/Cowork transcript 由 `desktopSessionCleanupPeriodDays` 单独控制。解析器必须容忍“文件突然消失”。

### 2.2 版本差异与兼容策略

| 差异点 | 影响 | 建议 |
|---|---|---|
| transcript 行格式是内部格式、随版本变 | L2 解析随时可能崩 | 解析失败即降级；用每行 `version` 字段记录来源版本；CI 用多版本 fixture |
| `sessions/<pid>.json` 在旧版本可能不存在 | 运行判定失效 | 回退 `claude agents --json`；再回退进程+mtime（低置信） |
| `todos/`、`statsig/`、`logs/` 旧版目录 | 用户机器上可能有残留 | 不读；当前任务用 `tasks/` + Task hooks |
| `statusLine` 的 `rate_limits` 随版本扩展（`spend_limit` 需 v2.1.251/2.1.284+） | 额度字段可能缺 | 每个窗口独立判空；缺则 UI 显示“未知” |
| `claude agents --json` 是较新能力 | 旧版 CLI 无此子命令 | `--version` 探测 + 命令失败时静默降级 |
| Windows 路径/命名管道、WSL 隔离 | 跨平台差异 | 统一抽象 `configDir`；WSL 与 Windows 互不可见（官方 messaging 文档也如此说明） |

### 2.3 隐私与安全（硬约束）

- **全部明文存储**：transcript 会记录文件内容、命令输出、粘贴文本、系统提示词、工具定义；“OS 文件权限是唯一保护”（官方原文）。`history.jsonl`、`file-history/`、`session-env/`、`paste-cache/` 同样敏感。
- AgentDeck 默认**只采集元数据**：id/时间/状态/token 计数/工具名/模型/项目路径；prompt、回复、命令参数、文件内容一律 **opt-in** 且本地脱敏、不落库正文。
- 绝不读取：`.credentials.json`、`~/.claude.json` 的凭据相关节点、`ide/*.lock` 的 `authToken`、`file-history/`、`session-env/`、`paste-cache/`。
- 安装 hook / 改写 statusLine 属于修改用户全局配置，必须显式同意、展示 diff、可一键卸载、写前备份（`settings.json` 时间戳备份）。
- Hook 本身是任意命令执行入口：AgentDeck 只安装指向本机 `127.0.0.1` 的 HTTP hook（无脚本文件）或固定路径的瘦客户端，不写项目级配置。

---

## 3. 会话 transcript（JSONL）格式

> 官方定位：`~/.claude/projects/<project>/<session-id>.jsonl`，**每行一个 JSON 对象**；官方明确说“entry format is internal to Claude Code and changes between versions”，因此本节是 **B/D 级**：结构来自 2.1.332 二进制与社区对 2.1.281 真实 transcript 的验证，落地时必须防御式解析。

### 3.1 文件定位与命名

- 路径：`~/.claude/projects/<project>/<session-id>.jsonl`；`<session-id>` 为 UUID，也是 `claude --resume` 的参数。
- `<project>`：工作目录绝对路径把**非字母数字字符替换为 `-`**（如 `/Users/me/app` → `-Users-me-app`）；超过 200 字符截断并追加 hash；可用 `CLAUDE_CODE_PROJECT_DIR_NAME` 自定义。
- `--resume` / `--continue` 会**追加写同一个文件**；`--fork-session` / `/branch` 新会话 ID 的文件初始是完整历史的拷贝（会产生重复行，需按 `uuid` 去重）。
- 重写/替换历史时可能出现 `*.superseded-<ts>`、`*.orphaned-<ts>-<suffix>.jsonl`，这些不出现在 picker，解析时要排除或单独处理。
- 子代理：`<session-id>/subagents/agent-<agent-id>.jsonl`，每行 `isSidechain: true`、带 `agentId`、`sessionId` 为父会话 ID；`agent-<agent-id>.meta.json` 记录类型/描述/父 `toolUseId`/`spawnDepth`。
- 大输出：`<session-id>/tool-results/`，tool result 行里的 `toolUseResult.persistedOutputPath` 指向具体文件。
- 保留期默认 30 天，文件会消失；`sessions/` 中的运行会话可能只有极短生命周期的空 transcript。

### 3.2 行类型

| `type` | 含义 | AgentDeck 处理 |
|---|---|---|
| `user` | 用户/环境输入行：typed prompt、tool_result、meta、hook feedback、`<task-notification>`、`<local-command-*>`、`<bash-input>` 等 | 区分“用户输入 vs 环境条目”；tool_result 配对工具调用 |
| `assistant` | 一条 assistant API 消息的**一个内容块**（text/thinking/tool_use），同一 `message.id` 可能拆成多行 | 提取 model/usage/tool_use；按 `message.id` 去重 |
| `attachment` | harness 附件；`attachment.type = queued_command` 承载排队 prompt / 后台任务通知 | 任务通知 → 后台命令完成事件 |
| `system` | 系统事件（`subtype = compact_boundary` 等） | 标记压缩边界 |
| `progress` | 进度类条目（内部） | 跳过 |
| 记账类（跳过） | `file-history-snapshot`、`file-history-delta`、`queue-operation`、`last-prompt`、`custom-title`、`agent-name`、`continued-in`、`content-replacement`、`resume-head-vouch`、`api-request`、`api-request-shape`、`api-request-resumed`、`data-flow-*`、`derived-from` 等 | 全部跳过；解析器必须忽略未知类型 |

> 2.1.332 二进制里有一个“会话查看器行类型注册表”，把上述类型映射为 `message` / `ignored` / `accumulate` / `last-wins` 等语义，说明官方自身也在用这套格式渲染 transcript 视图（B 级证据）。

### 3.3 公共字段（`user` / `assistant` / `attachment` 行）

| 字段 | 含义 / 用途 |
|---|---|
| `uuid` | 行唯一 ID，去重键 |
| `parentUuid` | 父行 UUID（文件首行为 null；可重建对话链） |
| `sessionId` | 会话 UUID（同一文件恒定；fork 后新文件） |
| `timestamp` | ISO 8601（毫秒 + `Z`），事件排序/时长 |
| `cwd` | 该行时刻的工作目录（可用于“当前项目”变化） |
| `version` | 写入时 Claude Code 版本（做解析兼容判断） |
| `gitBranch` | 当时 git 分支 |
| `isSidechain` | 是否子代理/侧链行 |
| `userType` | 常见 `external` |
| `entrypoint` | 会话入口（如 `cli`；桌面/IDE 不同） |
| `agentId` / `origin` / `isMeta` / `isCompactSummary` | 子代理归属、来源、元信息、压缩摘要标记 |
| `requestId`（assistant） | API 请求 ID（与用量/错误关联） |

### 3.4 `assistant` 行：模型、用量、工具调用

```jsonc
// 合成脱敏样例（按 2.1.281 已验证形状构造，非真实用户数据）
{
  "type": "assistant",
  "uuid": "9f0c…",
  "parentUuid": "4a12…",
  "sessionId": "7f3a91c2-8b44-4d2f-9a10-95e2b3c41d77",
  "timestamp": "2026-01-01T00:00:12.345Z",
  "cwd": "/Users/example/project",
  "version": "2.1.332",
  "gitBranch": "main",
  "isSidechain": false,
  "userType": "external",
  "entrypoint": "cli",
  "message": {
    "id": "msg_01ABC…",
    "type": "message",
    "role": "assistant",
    "model": "claude-sonnet-5",
    "content": [{"type": "text", "text": "…"}],
    "stop_reason": "end_turn",
    "usage": {
      "input_tokens": 1234,
      "cache_creation_input_tokens": 5000,
      "cache_read_input_tokens": 60000,
      "output_tokens": 456
    }
  },
  "requestId": "req_011C…"
}
```

要点：

- **同一 `message.id` 的多行只应计一次 usage**（社区解析器按 `message.id`/`requestId` 去重；ccusage 等的通用做法）。解析时以“最后一行/带 usage 的行”为准，按 message.id 分组。
- 工具调用：`content[]` 中 `type: "tool_use"` 的块（`id` 以 `toolu_` 开头、`name`、`input` 对象，如 `Bash` 的 `command/description/timeout/run_in_background`）。
- token 分项语义：`input_tokens` 是**不含缓存读写**的新输入；上下文总量 ≈ `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`（与 statusLine `used_percentage` 的计算口径一致），但单次 assistant 行的 usage 只是“最近一次 API 响应”，**context 占用应取最后一条有效 assistant 行**。
- 错误：`isApiErrorMessage: true` 的行、`system` 错误行；工具错误在 `tool_result.is_error`（见 3.5）。
- 成本：transcript **不含现成 cost 字段**；要用 model + usage 按价格表自己算，或直接用 statusLine / OTel 的值（推荐后者）。

### 3.5 `user` 行：工具结果与后台任务

```jsonc
// 合成脱敏样例
{
  "type": "user",
  "uuid": "b7e1…",
  "parentUuid": "9f0c…",
  "sessionId": "7f3a91c2-…",
  "timestamp": "2026-01-01T00:00:20.000Z",
  "cwd": "/Users/example/project",
  "message": {
    "role": "user",
    "content": [
      {"type": "tool_result", "tool_use_id": "toolu_01ABC…",
       "content": "Exit code 1\n…", "is_error": true}
    ]
  },
  "toolUseResult": "…error text…",
  "sourceToolAssistantUUID": "9f0c…"
}
```

- `tool_result` 与 `tool_use` 按 `tool_use_id` 配对；并行调用结果按完成顺序分别成行。
- `toolUseResult` 是结构化结果：Bash 成功时为 `{stdout,stderr,interrupted,isImage,noOutputExpected}`；失败时可能是字符串（错误文本）；`Write`/`Edit` 有 `filePath`、`structuredPatch` 等。
- 长输出：`content` 变成 `<persisted-output>` 预览，全文在 `tool-results/`（`persistedOutputPath`）；**摘要/测试结论在文件尾部**，要按需读首尾片段。
- 后台命令：`toolUseResult.backgroundTaskId`；完成时会出现 `attachment.type = queued_command`，`prompt` 内是 `<task-notification>` XML（`<task-id>`、`<tool-use-id>`、`<output-file>`、`<status>completed|failed|killed</status>`、`<summary>`）。`queue-operation` 行是重复记账，跳过。
- 用户 typed prompt 的识别规则（防把环境注入当“用户消息”）：`type=user`、`isSidechain=false`、`isMeta` 不为 true、`isCompactSummary` 不为 true、无 `tool_result`、文本不以 `<task-notification>`/`<local-command-*>`/`<bash-*>`/`Caveat:`/`Stop hook feedback` 等开头；`origin.kind` 为 `human`（社区验证）。

### 3.6 压缩（compact）

- 压缩后**继续写同一文件**：早期历史保留，新增 `system` 行（`subtype=compact_boundary`）+ `user` 行（`isCompactSummary: true` 的摘要）。
- 压缩后 statusLine 的 `context_window.current_usage` 可能为 null/全 0，直到下一次 API 响应；解析器不要把 0 当作真实上下文。
- `PreCompact`/`PostCompact` hook 是更可靠的状态边界（§5）。

### 3.7 合成脱敏样例（可直接做解析测试 fixture）

> 以下为**按已证实字段形状构造**的合成数据，非本机真实内容，可安全用于单元测试。已省略无关记账行。

```jsonl
{"type":"user","uuid":"u-001","parentUuid":null,"sessionId":"11111111-1111-4111-8111-111111111111","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/Users/example/demo","version":"2.1.332","gitBranch":"main","isSidechain":false,"userType":"external","entrypoint":"cli","message":{"role":"user","content":"[redacted prompt]"}}
{"type":"assistant","uuid":"a-001","parentUuid":"u-001","sessionId":"11111111-1111-4111-8111-111111111111","timestamp":"2026-01-01T00:00:03.000Z","cwd":"/Users/example/demo","version":"2.1.332","gitBranch":"main","isSidechain":false,"message":{"id":"msg_001","role":"assistant","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"toolu_001","name":"Bash","input":{"command":"[redacted]","description":"run tests"}}],"stop_reason":"tool_use","usage":{"input_tokens":1200,"cache_creation_input_tokens":3000,"cache_read_input_tokens":20000,"output_tokens":80}},"requestId":"req_001"}
{"type":"user","uuid":"u-002","parentUuid":"a-001","sessionId":"11111111-1111-4111-8111-111111111111","timestamp":"2026-01-01T00:00:08.000Z","cwd":"/Users/example/demo","version":"2.1.332","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_001","content":"Exit code 0\n[redacted output]","is_error":false}]},"toolUseResult":{"stdout":"[redacted output]","stderr":"","interrupted":false},"sourceToolAssistantUUID":"a-001"}
{"type":"assistant","uuid":"a-002","parentUuid":"u-002","sessionId":"11111111-1111-4111-8111-111111111111","timestamp":"2026-01-01T00:00:12.000Z","cwd":"/Users/example/demo","version":"2.1.332","isSidechain":false,"message":{"id":"msg_002","role":"assistant","model":"claude-sonnet-5","content":[{"type":"text","text":"[redacted final answer]"}],"stop_reason":"end_turn","usage":{"input_tokens":2400,"cache_creation_input_tokens":0,"cache_read_input_tokens":25000,"output_tokens":220}},"requestId":"req_002"}
```

### 3.8 增量 tail 规范（工程要求）

1. **按文件维护 byte offset**（落在本地 SQLite/JSON），只读新增字节；不要整文件重读。
2. **处理半行**：以 `\n` 切分，最后不完整片段留在缓冲区；单行可能很大（工具输出行），设上限（如 8 MB）并跳过超限行。
3. **文件身份**：记录 `(dev, inode, size, mtime)`；`size < offset` 视为截断/替换 → 重置 offset；inode 变化视为新文件；注意 `superseded-*`/`orphaned-*` 不追。
4. **发现新文件**：用 FSEvents/`notify` 监听 `projects/` **父目录**（新项目目录也会出现），并每 1–2s 轮询 `glob` 兜底；不要监听单文件（文件可能尚未创建）。
5. **fork 去重**：`--fork-session` 会复制历史到新文件；按 `uuid` 全局去重（同一 uuid 只计一次），或按 session 首行时间裁掉拷贝段。
6. **子代理**：监听 `<session>/subagents/`；子代理行单独统计，不计入主会话 token 总量（除非产品要合并展示，需明确口径）。
7. **大输出懒读**：只在 UI 打开详情时读 `tool-results/` 文件首尾片段（如 64 KB），不要默认加载。
8. **顺序**：以“行在文件中的位置”为主序、`timestamp` 为次序；hook 事件与 tail 事件合并时用 `(timestamp, session, source)` 排序，并容忍时钟偏差。
9. **保留期**：文件可能被 30 天清理；读取失败/消失不视为错误，标记 `history_end`。
10. **未知类型/字段**：一律保留原始行指针（offset），跳过解析；记录 schema 异常指标，不抛异常到 UI。

### 3.9 从 transcript 可提取的 AgentDeck 字段

| AgentDeck 字段 | 来源 | 说明 |
|---|---|---|
| `sessionId` / `transcriptPath` | 文件名 + 首行 | 直接映射 |
| `projectPath` / `project` | 首行/最新行 `cwd`；project 目录名反解 | 反解有歧义时以 `cwd` 为准 |
| `startedAt` / `updatedAt` | 首行/末行 `timestamp` | updatedAt = 文件 mtime 或末行时间 |
| `model` | 最新 assistant 行 `message.model` | 中途可切换，展示最新 |
| `tokens` | assistant 行 `message.usage` 累加（按 `message.id` 去重） | `input`/`output`/`cached` |
| `context` | 最后一条有效 assistant usage 的 input+cache 总量 / 模型窗口 | 更准的是 statusLine（§6） |
| `toolCalls` / `lastTool` | `tool_use` 块计数 / 最新工具名 | 主会话+子代理可分别统计 |
| `todos` | `tasks/` 目录 + Task hooks；旧数据可从 `TodoWrite` 工具输入提取 | 见 §5、§7 |
| `lastResult` | `Stop` hook 的 `last_assistant_message` 最佳；否则最后 assistant text | 避免读尚未 flush 的 transcript |
| `error` | `isApiErrorMessage` 行 / 工具 `is_error` / `StopFailure` hook | 分类见 §5.3 |
| 事件流 | tool_use/tool_result/后台任务通知/压缩边界 | 映射到 DeckEvent |

---

## 4. 运行中判定与 PID 获取（核心）

### 4.1 `~/.claude/sessions/<pid>.json` 的真实结构

**文件名 = 进程 PID**（`<pid>.json`），文件内容不含 pid 字段。2.1.332 二进制中的读取/校验逻辑（B 级证据，省略混淆变量名）：

```js
// 目录：join(configDir, "sessions")
function parsePidFile(name) {
  const base = name.replace(/\.json$/, "");
  const pid = parseInt(base, 10);
  if (isNaN(pid)) return null;
  return { pid, canonical: String(pid) === base };
}
const KINDS = ["interactive", "bg", "daemon", "daemon-worker"];
const STATUS = ["busy", "shell", "idle", "waiting"];
function readSessionRecord(obj) {
  return {
    cwd: typeof obj.cwd === "string" ? obj.cwd : "?",
    startedAt: typeof obj.startedAt === "number" ? obj.startedAt : 0, // Unix ms
    procStart: obj.procStart,        // 进程启动时间指纹（字符串）
    procStartFt: obj.procStartFt,    // 平台相关启动时间
    kind: KINDS.includes(obj.kind) ? obj.kind : undefined,
    sessionId: typeof obj.sessionId === "string" ? obj.sessionId : undefined,
    status: STATUS.includes(obj.status) ? obj.status : undefined,
    entrypoint: typeof obj.entrypoint === "string" ? obj.entrypoint : undefined,
    pidDomain: obj.pidDomain,        // 机器/PID namespace 标识
  };
}
```

登记文件由 CC 自己维护：`updatePidFile` 会合并 `name/nameSource/formerNames/nameSince/updatedAt` 等会话命名信息（二进制中可见写入链）；退出时删除，崩溃残留由下次启动清理。**`sessions/` 是官方目录清单里明确列出的“检测并发会话与崩溃”用途目录**（A 级），但文件 schema 本身未在文档给出（B 级）。

| 字段 | 类型 | 用途 |
|---|---|---|
| （文件名） | int | **PID**；只接受规范十进制 |
| `cwd` | string | 会话工作目录；`?` 表示未记录 |
| `startedAt` | number(ms) | 启动时间；可用于排序/与进程启动时间比对 |
| `procStart` / `procStartFt` | string | 进程启动时间指纹，**防 PID 复用** |
| `kind` | enum | `interactive` / `bg` / `daemon` / `daemon-worker` |
| `sessionId` | UUID | 关联 transcript 文件 |
| `status` | enum | `busy`（模型/工具忙）/ `shell`（shell 命令中）/ `idle` / `waiting`（等待用户或权限） |
| `entrypoint` | string | 入口（如 `cli`） |
| `pidDomain` | string | 跨机器/命名空间场景的 PID 域（如容器） |

### 4.2 存活判定算法（推荐）

```text
for each file in <configDir>/sessions/*.json:
    pid = canonical integer from filename    # 非法文件名跳过
    record = parse JSON (失败则跳过)
    alive = sys.kill(pid, 0)                 # EPERM 视为“存在但不可操作”→ alive/unknown
    if !alive: mark stale; (可选) 等待 CC/清理；不要直接删文件
    if alive and record.procStart 可用:
        对比进程启动时间（macOS: sysctl/proc_pidinfo；Linux: /proc/<pid>/stat 的 starttime）
        不一致 → 该 PID 已被复用，视为 stale
    status = record.status; kind = record.kind
    emit session(pid, sessionId, cwd, kind, status, startedAt)
```

工程要点：

- 读 `sessions/` 目录不需要特殊权限（在用户 home 下）；沙箱/notarized App 需保留 home 读取能力，不要申请无关的全盘权限。
- **只读，不删除**：官方自己会清理；删除活会话的登记文件会造成并发检测/崩溃恢复异常（二进制错误信息明确提示“只有确认会话不在运行时才删”）。
- `kill(pid,0)` 返回 `EPERM` 表示进程存在但属其他用户 → 视为 alive/unknown，不误报离线。
- PID 复用必须用 `procStart`/`procStartFt` 或进程命令行（`ps -o lstart= -p <pid>`）二次校验，否则会把新进程误认成老会话。
- `sessions/` 覆盖 interactive + bg + daemon 进程；但 `bg` 会话的“状态语义”（blocked/done）比原始 `status` 更细，应优先用 `claude agents --json`（§4.3）。

### 4.3 官方首选：`claude agents --json`（文档化、可脚本化）

官方文档把 `claude agents --json` 明确为“**从 Claude Code 外部读取会话状态的受支持方式**”（for example from a status bar, a scheduler, or another Claude session）。输出为 JSON 数组；`--all` 同时包含已退出进程的已完成后台会话；`--cwd <path>` 过滤；`state` 取值见下。

```bash
claude agents --json --all            # 打印当前会话列表后退出（不进入交互界面）
claude agents --json --all --cwd /abs/project
```

| 字段 | 出现条件 | 含义 |
|---|---|---|
| `cwd`, `kind`, `startedAt` | 总是 | 工作目录；`interactive` 或 `background`；Unix ms 启动时间 |
| `id` | 后台会话 | 短 ID，可用于 `claude attach/logs/stop/rm`（**不是** session UUID） |
| `state` | 后台会话 | `working` / `blocked` / `done` / `failed` / `stopped` |
| `pid`, `status` | 进程存活时 | PID；`busy` / `waiting` / `idle` |
| `waitingFor` | `status=waiting` 时 | `permission prompt`（等审批）/ `input needed`（等用户回答）/ `sandbox request` / `worker request` / `dialog open` |
| `sessionId`, `name` | 有值时 | 完整会话 UUID（可给 `--resume`）；交互会话的默认显示名直到用户命名/接受计划 |

语义（官方表格摘要）：

- `working`：turn 正在跑，或会话在自行驱动的步骤之间（后台 shell/CI/loop）；`status` 说明进程当下是否 `busy`。
- `blocked`：等待用户（问题、权限/沙箱决定、需人工清除的错误、首个 prompt）；`waitingFor` 指明具体等待。
- `done`：上一 turn 已完成、可接受下一条 prompt（进程可能仍在）。
- `failed` / `stopped`：任务出错 / 被停止。
- 注意：**`done` ≠ 空闲关闭**；一个 turn 结束等下一句指令是 `done`，不是 `blocked`。

AgentDeck 侧建议：Rust 端 `tokio::process::Command` 调用，2–5s 自适应轮询（活跃 2s / 空闲 10–15s），超时 3s，失败静默降级为 `unknown`；CLI 路径要自己探测（App 的 PATH 往往不含 shell 的 PATH）：`which claude` 的常见结果 + `/opt/homebrew/bin/claude`、`~/.local/bin/claude`、`~/.claude/local/claude`、`~/.volta/bin`、`~/.bun/bin` 等；支持用户自定义路径与 `CLAUDE_CONFIG_DIR`。

### 4.4 其他信号强弱对比

| 信号 | 覆盖 | 可靠性 | 成本 | 结论 |
|---|---|---|---|---|
| `claude agents --json` | interactive + background（含 blocked/done） | **高（官方受支持）** | 每次起一个 CLI 进程（~100–300ms） | **首选** |
| `sessions/<pid>.json` + `kill(pid,0)` | interactive/bg/daemon 进程 | 高（schema 半内部） | 读目录，极低 | **兜底/交叉校验** |
| transcript mtime | 所有会话 | 低：写入异步、空闲也可更新、长 turn 可能很久不写 | 低 | 仅辅助“活跃度” |
| `pgrep -fl claude` | 进程级 | 低：无法关联 session；IDE/桌面/多个 helper 干扰 | 低 | 最后兜底 |
| `jobs/<id>/state.json` | 后台会话 | **官方明确非稳定接口** | 低 | 不直接用 |
| `daemon status/logs` | 后台 supervisor | 中（诊断） | 中 | 诊断用 |
| `ide/<port>.lock` | IDE 连接 | 与“会话运行”无关 | 低 | 只做 IDE 状态展示 |

### 4.5 推荐判定流程（与 hook 事件合并）

```text
状态优先级：hooks 事件（有） > agents --json（有） > sessions/<pid>.json > transcript 推断 > unknown

if agents_ok(session):
    AgentStatus = map(agents.state, agents.status, agents.waitingFor)
    pid = agents.pid; confidence = high
else if session_file_alive(session):
    AgentStatus = map(kind,status)   # busy/shell→working；waiting→waiting；idle→idle
    confidence = medium
else if now - transcript_mtime < 120s and last_turn_unresolved:
    AgentStatus = working; confidence = low
else:
    AgentStatus = offline（或 history/idle，取决于是否收到过 SessionEnd）
```

- **turn 边界**：`UserPromptSubmit` 开 turn，`Stop`/`StopFailure` 收 turn；收到 `SessionStart` 后无 prompt → `idle`。
- **blocked 与 idle 区分**：优先看 `waitingFor`/`PermissionRequest`/`AskUserQuestion`；`Stop` 后 60s 的 `idle_prompt` 通知表示“空闲提醒”，不是 blocked。
- **超时兜底**：`working` 超过 N 分钟（建议 90–180s，可配）无任何新事件 → 降为 `unknown`，UI 标注“可能已结束/事件源未装”，不要直接显示 running。
- **对账**：App 重启后先跑一次 `agents --json` + 扫描 `sessions/` + 读各 transcript 末尾，重建状态；再启动 hooks/tail 增量。
- **会话结束**：`SessionEnd` hook 或 sessions 文件消失/进程死亡（且 agents 显示 stopped/done）→ offline/history；若死亡时最后状态是 working 且无 Stop → 标记 `interrupted`（error 级别 warn）。

### 4.6 风险清单（运行判定）

1. **PID 复用**（必须 procStart 校验；否则误报）。
2. **崩溃/断电残留**：sessions 文件留下但进程已死；CC 下次启动才清理——App 应显示“已结束/异常”，不能显示 running。
3. **睡眠唤醒**：supervisor 会重连后台会话；前台会话可能失联；依赖 agents `state` 而不是心跳超时一刀切。
4. **多配置根**：`CLAUDE_CONFIG_DIR`、多个用户、容器/WSL/SSH 远程场景文件不可达 → 显示 unknown，不伪造。
5. **版本缺失**：旧版没有 `sessions/` 或 `agents --json` → 降级并提示“能力受限”，不要报错弹窗。
6. **权限**：App 沙箱/notarization 下对 `~/Library`/home 的读取可能被 TCC 限制；应只读必要的 `~/.claude` 与 `~/.claude.json`，并在首次运行时做权限自检。

---

## 5. Hooks（官方 L1 事件面）

> 官方参考：<https://code.claude.com/docs/en/hooks>。Hook 是当前 Claude Code **最稳定、最实时**的观测/拦截通道；34 个事件覆盖会话、turn、工具、权限、压缩、子代理、任务、模型切换、配置变更等。

### 5.1 事件总表（2.1.3xx，A 级）

★ = AgentDeck 建议安装；决策列 = 该事件能否阻断/改写。

| 事件 | matcher 过滤 | 关键输入（除公共字段） | 决策能力 | 用途 |
|---|---|---|---|---|
| ★`SessionStart` | `startup/resume/clear/compact/fork` | `source`；可选 `model`、`agent_type`、`session_title`；resume 还有 `seconds_since_last_response`、`context_tokens`、`prompt_cache_likely_expired`、`estimated_cache_write_usd` | 不能阻断；可加 context / `initialUserMessage` / `sessionTitle` / `watchPaths` / `reloadSkills` | 会话注册、来源、恢复成本 |
| `Setup` | `init/maintenance` | — | 无（设置初始化） | 不装 |
| `InstructionsLoaded` | 加载原因 | 指令文件信息 | 无 | 不装 |
| ★`UserPromptSubmit` | 无 matcher | `prompt`、`session_title` | 可 block（`decision:"block"` 或 exit 2）；可加 `additionalContext`、`sessionTitle` | turn 开始、待办/上下文 |
| `UserPromptExpansion` | 命令名 | 展开后的 skill/命令 | 可 block | 可选 |
| `PreSkillShellCommand` | 工具 | skill 注入命令 | 可 block | 安全可选 |
| `MessageDisplay` | 无 | 展示文本 | 可替换显示（不影响 Claude） | 不装 |
| ★`PreToolUse` | 工具名/正则 | `tool_name`、`tool_input`、`tool_use_id`、MCP `mcp_server` | **allow/deny/ask/defer** + `updatedInput` + `additionalContext` | 工具开始、审批拦截 |
| ★`PermissionRequest` | 工具名 | `tool_name`、`tool_input`、`permission_suggestions` | **allow/deny** + `updatedInput` + `updatedPermissions` | 待审批队列/代答（**核心**） |
| ★`PostToolUse` | 工具名 | `tool_name`、`tool_input`、`tool_response`、`tool_use_id`、`duration_ms`（不含审批/hook 时间） | 可 block 反馈、`updatedToolOutput` | **仅成功**；工具结束/结果摘要/耗时 |
| ★`PostToolUseFailure` | 工具名 | + `error`、`is_interrupt` | 可 block 反馈 | 工具失败/中断 |
| `PostToolBatch` | 无 | 一批工具结果 | 可 block | 可选（批处理） |
| `PermissionDenied` | 工具名 | 拒绝信息 | `retry:true` 提示模型可重试 | 可选 |
| ★`Notification` | 类型 | `message`、`title?`、`notification_type` | 不能阻断 | 权限弹窗/空闲/配额自动恢复/agent 完成 |
| ★`SubagentStart` | agent type | `agent_id`、`agent_type` | 加 context | 子代理开始 |
| ★`SubagentStop` | agent type | `stop_hook_active`、`agent_id`、`agent_type`、`agent_transcript_path`、`last_assistant_message`、`background_tasks`、`session_crons` | 可 block（续跑子代理） | 子代理结束/结果 |
| ★`TaskCreated` | 无 | `task_id`、`task_subject`、`task_description?` | 可 block（取消任务） | 任务进度 |
| ★`TaskCompleted` | 无 | `task_id`、`task_subject`、`task_description?`、`teammate_name?`、`agent_id?` | 可 block/`continue:false` | 任务完成/验收钩子 |
| ★`Stop` | 无 | `stop_hook_active`、**`last_assistant_message`**、`background_tasks[]`、`session_crons[]` | 可 block 继续、`additionalContext` | turn 结束/最终结果 |
| ★`StopFailure` | 错误类型 | `error`、`error_details?`、`last_assistant_message` | 无 | API 错误（rate_limit 等） |
| `TeammateIdle` | 无 | 团队信息 | 可 block 让 teammate 保持工作 | 可选 |
| ★`PreCompact` / `PostCompact` | `manual/auto` | `trigger`、`custom_instructions`（manual 时） | PreCompact 可 block | 压缩状态 |
| ★`PreModelSwitch` / `PostModelSwitch` | 目标模型 | `from_model`、`to_model` | PreModelSwitch 可 allow/deny/cancel | 模型跟踪 |
| `ConfigChange` | `user_settings/project_settings/...` | 配置变更 | 可 block | 可选（检测用户改配置） |
| `CwdChanged` | 无 | 新 cwd | 可 block | 可选（项目路径变化） |
| `DirectoryAdded` | 添加方式 | 目录 | 无 | 可选 |
| `FileChanged` | 文件名 | 变更路径 | 无 | 可选（替代轮询文件） |
| `WorktreeCreate` / `WorktreeRemove` | — | 路径 | 返回路径/失败 | 可选 |
| ★`SessionEnd` | 结束原因 | `reason`（`clear/resume/logout/prompt_input_exit/other`） | 无；输出被丢弃 | 会话下线/归档 |
| `Elicitation` / `ElicitationResult` | MCP server | 表单/URL | 可 accept/decline/cancel | 可选（MCP 交互） |

### 5.2 公共输入字段（A 级）

| 字段 | 说明 |
|---|---|
| `session_id` | 会话 UUID |
| `prompt_id` | 当前 prompt 的 UUID（与 OTel `prompt.id` 对齐，可做 hook/tail 关联；首个输入前可能缺失） |
| `transcript_path` | transcript 路径。**注意：写入是异步的，可能落后于内存中的会话**；需要本轮最终文本时用 Stop 的 `last_assistant_message` |
| `cwd` | hook 触发时的工作目录 |
| `scratchpad_dir` | 会话 scratchpad 目录（可能缺失） |
| `permission_mode` | `default/plan/acceptEdits/auto/dontAsk/bypassPermissions`（并非所有事件都有） |
| `effort` | `{level: low/medium/high/xhigh/max}`（部分事件） |
| `hook_event_name` | 事件名 |
| `agent_id` / `agent_type` | 子代理/teammate 归属；`--agent` 会话也会带 |
| 事件专属 | 见 5.1 表 |

SessionStart 特例：只有它可能带 `model`；模型变化用 `PostModelSwitch`。

### 5.3 输出与决策控制（A 级）

**通用 JSON 输出**（exit 0 + stdout JSON）：

| 字段 | 说明 |
|---|---|
| `continue` | `false` 时停止处理（对 PreToolUse **不能**替代 deny） |
| `stopReason` | `continue:false` 时展示给用户，且 Claude 可见 |
| `systemMessage` | 展示给用户的警告（部分事件丢弃） |
| `terminalSequence` | 由 CC 代发 OSC 通知（hook 无 TTY）；仅交互模式、非 async |
| `hookSpecificOutput` | 事件专属（必须带 `hookEventName`） |
| 顶层 `decision/reason` | 部分事件的 block 语义（Stop/SubagentStop/PostToolUse/UserPromptSubmit/PreCompact 等） |

**PreToolUse 决策**：`hookSpecificOutput.permissionDecision` ∈ `allow | deny | ask | defer` + `permissionDecisionReason` + `updatedInput` + `additionalContext`。旧顶层 `decision/approve|block` 已弃用。`defer` 仅 `-p` 单工具调用场景有效。

**PermissionRequest 决策**：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
      "behavior": "allow",
      "updatedInput": { "command": "npm run lint" },
      "updatedPermissions": [
        { "type": "addRules", "rules": [{"toolName":"Bash","ruleContent":"npm run lint"}],
          "behavior": "allow", "destination": "localSettings" }
      ]
    }
  }
}
```

- `behavior: "allow" | "deny"`；deny 可带 `message`、`interrupt:true`；allow 可带 `updatedInput`（**整体替换**）、`updatedPermissions`（`session/localSettings/projectSettings/userSettings`）。
- **优先级硬约束**：`PreToolUse`/`PermissionRequest` 决策**不能绕过既有 deny/ask 规则**；deny 规则仍然拒绝，ask 规则仍然弹窗（A 级，permissions#precedence-among-rules-hooks-and-mods）。
- **交互竞态**：交互会话里 hook 与用户界面并行，**谁先决定谁生效**；外部 App 若想接管审批，必须保证 hook 稳定快速返回，并在 UI 明示“由 AgentDeck 代答”。
- **失败开放风险**：hook 超时/连接失败默认不阻断（动作继续）。若 AgentDeck 做审批门禁，必须设 `onFailure: "block"`（v2.1.295+）或做好降级策略，否则“监控挂了 = 自动放行”。

**其他 block 语义**：`Stop/SubagentStop` 返回 `{"decision":"block","reason":"..."}` 让 Claude 继续；`TaskCreated/TaskCompleted/TeammateIdle` 可 block；`SessionEnd/Notification/StopFailure` 无决策；`SessionStart` 只能加 context/标题。

### 5.4 `settings.json` hooks 配置格式

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "/abs/path/agentdeck-hook --source claude",
            "timeout": 5,
            "async": true,
            "statusMessage": "AgentDeck 记录中"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      { "hooks": [ { "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "timeout": 2 } ] }
    ]
  }
}
```

- **三层结构**：`事件 → matcher 组 → handler 数组`；同一 handler 在多个 settings 文件定义只跑一次；hooks 跨文件**合并**而非覆盖。
- 安装位置：`~/.claude/settings.json`（用户级）、项目 `.claude/settings.json`、managed settings、插件 `hooks/hooks.json`、skill/agent frontmatter。AgentDeck **只写用户级**（覆盖所有项目，且不需要项目 trust）。
- **handler 类型**：`command`（stdin JSON，exit code/stdout）、`http`（POST JSON 到 url，响应体同 JSON 输出格式）、`mcp_tool`、`prompt`、`agent`。
- **通用字段**：`type`、`matcher`、`if`（权限规则语法，如 `"Bash(git *)"`）、`timeout`（秒）、`statusMessage`、`once`（仅 skill frontmatter）；command 额外 `command/args/async/asyncRewake/shell/onFailure`；http 额外 `url/headers/allowedEnvVars/onFailure`。
- **HTTP hook 头支持环境变量插值**（`$VAR`/`${VAR}`，需列入 `allowedEnvVars`）；响应体同样支持 decision JSON。
- **matcher 语法**：`*`/空 = 全部；纯字母数字 `_ - space , |` 为精确/枚举；含其他字符按 JS 正则（不加锚点）。`FileChanged`/`StopFailure` 仅支持 `|` 分隔的精确值。

### 5.5 运行语义、性能与安全

- 匹配的 hooks **并行执行**；prompt/agent 类型超过 12 个并发排队；其他类型同时跑。
- 默认超时：command/http/mcp_tool **600s**（`UserPromptSubmit`/`PreModelSwitch`/`PostModelSwitch` 降为 30s；`MessageDisplay` 10s）；`SessionEnd` 共享 1.5s 总预算（可用 per-hook timeout 提高至 60s 或 `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`）。
- **`async: true` 只支持 command hooks**；异步 hook 不阻塞会话，适合纯记录型监控（AgentDeck 的推荐形态）。
- hook 进程无控制终端（不能 `/dev/tty`）；继承父环境（OTel/凭据按策略剥离）。
- stdout/`additionalContext` 等有 10,000 字符上限；超限会落文件并把路径给 Claude。
- **Hook = 任意代码执行**：安装/修改必须在 UI 中明确说明并可一键卸载；HTTP hook 只指向 `127.0.0.1` 且带随机 token；不写项目级配置；写前备份 `settings.json`。

---

## 6. statusLine：唯一官方的实时成本 / 上下文 / 额度通道

> 官方：<https://code.claude.com/docs/en/statusline>。Claude Code 把会话快照 JSON 从 **stdin** 交给你的脚本，脚本 stdout 显示为状态栏；**不消耗 API token**、本地执行。

### 6.1 配置与更新时机

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.claude/agentdeck/statusline-wrapper.sh",
    "padding": 0,
    "refreshInterval": 5
  }
}
```

- 也可用 `/statusline` 让 Claude 自动生成；`refreshInterval` 最小 1 秒（不设置则仅事件驱动）。
- 更新触发：会话启动/恢复、新 assistant 消息、`/compact` 完成、权限模式变化、vim 模式切换、`command` 配置变化、`refreshInterval` 计时器、`rate_limits` 的 `resets_at` 到达、prompt cache 过期。
- 300ms 去抖；新更新会**取消进行中的脚本**；脚本需快（建议 <100ms），否则状态栏刷新被拖慢。
- 仅在**交互会话**中运行（`-p`/SDK 无）；脚本通过 `COLUMNS`/`LINES` 获知终端尺寸。

### 6.2 stdin JSON 全量字段（A 级，2.1.3xx）

| 字段 | 说明 |
|---|---|
| `session_id` / `session_name` / `prompt_id` | 会话 UUID / 自定义或生成的名称 / 当前 prompt UUID |
| `transcript_path` | transcript 路径（可交给 tail 模块） |
| `cwd` / `workspace.current_dir` | 当前工作目录（两者相同） |
| `workspace.project_dir` | 启动时目录（会话中 cd 后仍不变） |
| `workspace.added_dirs` | `/add-dir` 追加目录 |
| `workspace.git_worktree` | 位于 git worktree 时的工作树名 |
| `workspace.repo.{host,owner,name}` | 由 origin remote 解析的仓库身份 |
| `model.id` / `model.display_name` | 模型标识 / 展示名 |
| `version` | Claude Code 版本 |
| `output_style.name` | 输出风格 |
| `cost.total_cost_usd` | 会话估算成本（客户端按 list price；`/clear` 归零；`modelPricing` 可覆盖） |
| `cost.total_duration_ms` / `total_api_duration_ms` | 会话墙钟时长（跨 resume 累计、不含未运行时间）/ API 等待时长 |
| `cost.total_lines_added` / `total_lines_removed` | 代码行数变化 |
| `context_window.total_input_tokens` / `total_output_tokens` | 当前上下文窗口内 token（“最近一次 API 响应”口径；输入含 cache 读写） |
| `context_window.context_window_size` | 上下文窗口大小 |
| `context_window.used_percentage` / `remaining_percentage` | 预计算占用/剩余百分比（早期可能 null） |
| `context_window.current_usage` | 最近一次 API 的 `{input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens}`；首个响应前 null、`/compact` 后可能 null/全 0 |
| `exceeds_200k_tokens` | 最近一次 API 的输入+cache+输出是否超 200k（固定阈值） |
| `rate_limits.five_hour.{used_percentage,resets_at}` | **5 小时窗口已用百分比 / 重置 Unix 秒** |
| `rate_limits.seven_day.{used_percentage,resets_at}` | **7 天窗口** |
| `rate_limits.spend_limit.{used_percentage,resets_at,used_usd?,limit_usd?,period?}` | 企业 gateway 的 spend 限额（版本门控 v2.1.251/2.1.284+，金额字段可能缺） |
| `prompt_cache.*` | 缓存统计（命中率、miss、TTL、过期时间等，v2.1.251+） |
| `fast_mode` / `effort.level` / `thinking.enabled` | 快速模式 / 推理强度 / 扩展思考 |
| `vim.mode` | 启用 vim 时的模式 |
| `agent.name` | `--agent` 或设置指定的 agent |
| `pr.{number,url,review_state,kind}` / `worktree.*` | PR/MR 与 worktree 信息（可能缺失） |

**缺失语义**（必须按文档处理）：

- `rate_limits`：只有 claude.ai Pro/Max/Ultra 或“企业 gateway 设了 spend limit”才出现；**首次 API 响应之后**才有；每个窗口可独立缺失；`resets_at` 过期后 CC 会丢弃该窗口。**API key / Bedrock / Vertex / Foundry 没有**。
- `session_name`、`prompt_id`、`workspace.repo`、`agent`、`effort`、`vim`、`pr`、`worktree`、`prompt_cache` 均可能缺失。
- `context_window.current_usage`、`used_percentage` 可能为 null（会话早期 / 压缩后）。

### 6.3 额度窗口 → AgentDeck `QuotaWindow` 映射

| statusLine 字段 | QuotaWindow.kind | id / label 建议 |
|---|---|---|
| `rate_limits.five_hour` | `session` | `5h` / “5 小时窗口” |
| `rate_limits.seven_day` | `weekly` | `7d` / “本周额度” |
| `rate_limits.spend_limit` | `credits`（或 `unknown`） | `spend` / “用量额度” |
| 无 | 空数组 + UI 显示“未知（非订阅或版本不支持）” | — |

`resetsAt` 用 `resets_at * 1000` 转 ISO；`detail` 可写“X 小时 Y 分后重置 / 与同账号会话共享”。

### 6.4 成本与上下文的语义边界

- `cost.total_cost_usd` 是**客户端估算**（list price 或托管 `modelPricing`），可能与真实账单不同；`/clear` 归零；resume 会恢复累计。
- `context_window` 是**最近一次 API 响应**的快照；`used_percentage` 仅按输入 token 计算（`input + cache_creation + cache_read`），与本项目 `ContextUsage` 语义一致。
- 会话“累计 token 用量”要从 transcript usage 累加；statusLine 的 `cost/total_duration` 才是跨 turn 的会话级聚合法。

### 6.5 tee wrapper 模式（AgentDeck 实现建议）

> 目标：不改用户原有状态栏显示，只旁路拿到 JSON。**不能**修改用户脚本，而是把 `statusLine.command` 指向我们的 wrapper，wrapper 内部再调用用户原命令。

安装器逻辑：

1. 读取 `~/.claude/settings.json` 的 `statusLine`；若存在，把原 `command`/`padding` 等保存到 `~/Library/Application Support/AgentDeck/claude/statusline.original.json`（0600）。
2. 部署 wrapper 到 `~/.claude/agentdeck/statusline-wrapper.sh`（0700），把 `statusLine.command` 改为该 wrapper。
3. 卸载时恢复原配置（或删除 statusLine 字段）。

wrapper 伪代码（Bash + 可选 jq）：

```bash
#!/bin/bash
# ~/.claude/agentdeck/statusline-wrapper.sh — 只读旁路，不阻塞用户状态栏
input=$(cat)
# 1) 尽力快速上报（后台 + 50ms 超时，失败忽略；token 从 0600 文件读取，避免出现在进程列表）
tok=$(cat "$HOME/Library/Application Support/AgentDeck/claude/token" 2>/dev/null)
if [ -n "$tok" ]; then
  printf '%s' "$input" | /usr/bin/curl -sS -m 0.05 --connect-timeout 0.05 \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $tok" \
    --data-binary @- "http://127.0.0.1:39271/statusline/claude" >/dev/null 2>&1 &
fi
# 2) 原样委托用户原 statusline（如果安装时存在）
orig="$HOME/Library/Application Support/AgentDeck/claude/original-command"
if [ -s "$orig" ]; then
  exec /bin/bash "$(cat "$orig")"
fi
# 3) 没有原状态栏：输出一个最小信息行（可按产品策略改为空）
echo "[$(echo "$input" | jq -r '.model.display_name // "Claude"')] $(echo "$input" | jq -r '.context_window.used_percentage // 0' | cut -d. -f1)% context"
```

工程注意：

- 上报必须**后台化 + 短超时**，绝不能拖慢状态栏（300ms 去抖 + 取消进行中脚本，慢脚本会伤害用户体验）。
- token 不要放在命令行参数（进程列表可见），用文件/继承环境；curl 头变量需由 CC 环境带入（statusLine 命令继承会话环境；也可让 wrapper 自带 token 文件）。
- 用户原命令可能是内联命令（含管道/引号），保存时原样存字符串并 `bash -c` 执行，不要二次解析。
- 若 App 未运行，wrapper 直接静默失败并正常委托；**不允许**因上报失败改变状态栏输出。
- `refreshInterval` 建议 5–10s（仅 App 运行时生效；减少开销），不要设为 1s。

### 6.6 statusLine 的限制（产品必须明示）

- 仅在交互会话运行，`-p`/SDK/云端无；App 覆盖不到 headless 会话。
- 需要用户同意修改 `settings.json`；企业 `allowManagedHooksOnly` 等策略可能把 statusLine 锁到 managed 设置，此时无法安装（需提示“被组织策略限制”）。
- 数据**不落盘**、只存在于 stdin；App 不运行时数据丢失（无后补）。因此 AgentDeck 必须自己持久化每个 session 的最后快照（有则显示，无则“未知”）。
- 一个会话同时只有一个 statusLine 命令；与用户已有的状态栏/其他工具**互相冲突**，必须做委托与冲突检测。

---

## 7. 用量、成本与额度（诚实回答）

### 7.1 一句话结论

> **5 小时 / 周限额没有官方“本地可读文件”或“公开 API”。唯一官方本地通道是 `statusLine` stdin 的 `rate_limits`（只推给脚本、不落盘、仅订阅用户、首次 API 响应后才出现）；其余本地数据只能估算 token/成本，不能得出真实剩余额度。** 任何“剩余 37%”的 UI 必须带来源（statusLine 快照 / 估算）与刷新时间；拿不到就显示“未知”。

### 7.2 能力矩阵

| 问题 | 能否本地得到 | 来源 | 证据 |
|---|---|---|---|
| 5 小时/周限额已用百分比、重置时间 | ✅ 订阅用户 + statusLine 安装后 | `rate_limits.five_hour/seven_day.used_percentage/resets_at`（stdin，不落盘） | A：statusline#rate-limit-usage |
| 企业 gateway spend 限额 | ✅ 企业 gateway + 新版本 | `rate_limits.spend_limit.*`（v2.1.251/284 门控） | A |
| 本地磁盘上的配额文件 | ❌ 不存在 | 无 | A（claude-directory 目录清单）/B（二进制未见落盘） |
| API key / Bedrock / Vertex / Foundry 的“额度” | ❌ 不适用 | `rate_limits` 不出现 | A |
| 会话级成本（估算） | ✅ | statusLine `cost.total_cost_usd`；OTel `cost_usd`；JSONL 自算 | A |
| 累计 token 明细 | ✅ | JSONL `message.usage`；OTel `claude_code.token.usage`/`api_request` | A/B/D |
| 按天/按模型的聚合用量 | ✅（可能滞后） | `stats-cache.json`（`/usage` 用） | A+B |
| `/usage` 的 Plan 用量条 | ⚠️ 仅 TUI 展示；本地最多缓存最近 60 分钟快照 | 服务端 usage endpoint | A：costs#using-the-usage-command |
| 内部 usage HTTP 端点 | ⚠️ 二进制可见 `/api/oauth/usage`，非公开契约 | 见 §7.5 | B |
| 企业/团队级用量与成本 | ✅（需管理员 key / 企业版） | Claude Code Analytics API / Enterprise Analytics API | A：costs 文档 |

### 7.3 本地可直接读取的用量数据

**① JSONL（明细，最准的 token 来源）**：assistant 行 `message.usage` 含 `input_tokens`、`output_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens`；按 `message.id` 去重后累加得到会话 token 分项。成本需自备价格表，或与 statusLine/OTel 对账。

**② `stats-cache.json`（`/usage` 的本地聚合缓存，B 级 schema）**：

```jsonc
// 2.1.332 二进制中的默认结构与字段（值仅为结构示例）
{
  "version": 5,
  "lastComputedDate": "2026-01-01",           // 可能滞后
  "dailyActivity": [{ "date": "2026-01-01", "messageCount": 0, "sessionCount": 0, "toolCallCount": 0 }],
  "dailyModelTokens": [{ "date": "2026-01-01", "tokensByModel": { "claude-sonnet-5": 0 } }],
  "dailyModelTokensVersion": 5,
  "modelUsage": {},
  "totalSessions": 0,
  "totalMessages": 0,
  "longestSession": { "sessionId": "", "timestamp": "", "duration": 0, "messageCount": 0 },
  "firstSessionDate": null,
  "hourCounts": {},
  "shotDistribution": {}                      // 保存时追加
}
```

用途：做“近 N 天 token/成本趋势”展示；**不要**把它当配额（没有 limit/remaining 字段），且它可能延迟重建（`lastComputedDate` 落后，跨时区/时钟问题时会暂停重建）。

**③ `history.jsonl`（B 级 schema，隐私敏感）**：每行 `{display, pastedContents, timestamp(Unix ms), project, sessionId}`；`display` 是用户输入原文（含粘贴展开），**默认不读**。

**④ `/usage` / `/cost` / `/stats` 命令**：TUI 内展示 Session token 用量、估算成本、Plan 用量条、活动统计；`/cost` 与 `/stats` 是 `/usage` 别名。机器不可直接解析（无 JSON 输出）；文档说明请求失败时显示“最近 60 分钟内加载过的 last-known 数据”，说明它**只在内存/UI 层缓存**，未承诺落盘。`/insights` 会把报告写到 `~/.claude/usage-data/report.html`（可读文件，但为 HTML 报告）。

### 7.4 官方 OTel（推荐的“可编程用量”通道）

Claude Code 支持官方 OpenTelemetry 导出（[monitoring-usage](https://code.claude.com/docs/en/monitoring-usage)），可由用户环境变量启用，指向**本地 OTLP collector**（例如 AgentDeck 内置 `127.0.0.1:4318`）：

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
# 隐私：不要开启会记录 prompt/工具细节的开关
```

| 类型 | 名称 | 关键属性 |
|---|---|---|
| Metric | `claude_code.token.usage` | `type=input/output/cacheRead/cacheCreation`、model、user、session… |
| Metric | `claude_code.cost.usage` | USD、model、session… |
| Metric | `claude_code.session.count`、`lines_of_code.count`、`commit.count`、`pull_request.count`、`active_time.total`、`code_edit_tool.decision` | — |
| Event | `claude_code.api_request` | `model`、`cost_usd`、tokens（input/output/cache_read/cache_creation）、`duration_ms`、`request_id`、`query_source`、`effort`、`agent.name` 等 |
| Event | `claude_code.api_error` / `api_refusal` | 错误、status_code、attempt、request_id |
| Event | `claude_code.user_prompt` / `tool_result` | 事件级（prompt 正文默认不放宽采集） |

- 这是**官方文档化**的结构化用量通道，适合精确成本对账；但要求 Claude Code 以带环境变量的方式启动——仅对 AgentDeck 自己拉起的会话，或用户明确同意写入 `settings.json` 的 `env` 时可行。
- OTel **同样没有配额百分比**；不要期望从这里拿 5h/周限额。

### 7.5 非公开端点 `/api/oauth/usage`（只记录，不建议依赖）

2.1.332 二进制中存在（B 级证据）：

```text
/api/oauth/usage
/api/oauth/usage?skip_spend=1
/api/oauth/usage?cedar_ember=1&skip_spend=1
/api/oauth/usage?at_wall=1&...
"GET /api/oauth/usage: spend store read failed: ..."
```

- 它看起来就是 `/usage` 拉取 Plan 用量条的服务端点；另有响应头 `anthropic-ratelimit-unified-5h-reset`、`anthropic-ratelimit-unified-7d-reset`、`anthropic-ratelimit-unified-status`（`allowed/allowed_warning/rejected`）等，说明额度数据来自 API 响应头。
- **风险**：无公开契约、字段/路径随时变；需要用户 OAuth 凭据（`.credentials.json`/Keychain），直接调用涉及凭据安全与 Anthropic 服务条款；可能被限流。**生产版不要用**；若要试验，必须显式 opt-in、只读、不存 token、失败静默降级，并在 UI 标注“实验性、非官方”。更稳妥的替代是让用户运行 `/usage` 自己看，或用 statusLine 快照。

### 7.6 估算方案（没有 statusLine 时的降级）

```text
estimated_5h_pct ≈ (过去 5 小时本机 Claude Code 的“加权用量” / 该账号 5h 限额权重) × 100
```

可计算部分：从 transcript 累加 tokens（区分 model、cache 读写）；可参考官方价格表做加权。
不可知部分：账号限额的精确 token 权重、是否与其他 Claude 入口（Web/Desktop 等）共享“unified”额度、缓存写入/读取的折算、overage 策略。
→ 结论：**只能给出“本机近 5h/7d 用量”趋势，不能给出真实额度百分比**；UI 必须标 `estimated`，并且当 statusLine 快照存在时以快照为准。

### 7.7 企业/管理员侧（仅当目标用户是团队管理员）

- **Claude Code Analytics API**（Admin API key；面向 API/Console 客户）：按天返回每用户指标（会话、代码行、成本等）；不含个人订阅 5h/周额度。
- **Enterprise Analytics API**（`read:analytics` scope）：跨 Claude 表面的 per-user usage/cost 报告。
- 团队/企业版另有 spend report CSV、组织 spend limit（管理员设置），属于组织账单视角，不是本机“额度条”。

---

## 8. 控制能力：可行性与风险

> 总原则：**能走官方 CLI 的能力（resume/后台会话管理/审批 hook）优先；信号杀进程、inbox socket 注入、UI 自动化都属于半内部手段，默认关闭、需明确告知。**

### 8.1 能力矩阵

| 能力 | 官方方式 | 可行性 | 风险/边界 | AgentDeck 字段 |
|---|---|---|---|---|
| 打开项目/新会话 | 在目标目录启动 `claude`（App 用 PTY 拉起，或 `open -a Terminal` 后 cd）；macOS 可用 `claude --desktop` 让 Claude Desktop 打开当前目录/会话（v2.1.285+，需订阅） | ✅ 高 | 需要终端/PTY 或自动化权限；`--desktop` 仅 macOS/Windows x64 + 订阅 | `capabilities.openFolder`、新会话按钮 |
| 恢复会话 | `claude --resume <session-id \| name \| /abs/transcript.jsonl>`；`claude -c/--continue`（最近一个）；`--fork-session` 新 session ID；`--session-id` 指定 UUID | ✅ 官方稳定 | 恢复会重放历史、首请求可能重新写 cache（SessionStart 给出 `context_tokens`/`estimated_cache_write_usd` 可提示）；30 天保留期 | `resumeCommand = claude --resume <uuid>`、`capabilities.resume` |
| 打开后台会话/看输出 | `claude attach <id>`、`claude logs <id>`、`claude respawn <id>`、`claude rm <id>` | ✅ 官方稳定（后台会话） | 短 ID 来自 `claude agents --json`；attach 需要交互终端 | `capabilities.focus`（部分） |
| 终止：后台会话 | `claude stop <id>`（`claude kill` 同义）、`claude daemon stop --any`（可选 `--keep-workers`） | ✅ 官方安全 | 需要短 ID；`daemon stop` 影响所有后台会话 | `capabilities.stop` |
| 终止：前台交互会话 | **无官方 API**。可对 PID 发 `SIGINT`（等价 Ctrl-C，中断当前 turn）或 `SIGTERM`（退出，可能丢失未 flush 状态、SessionEnd 不一定触发） | ⚠️ 中高风险 | 建议默认只允许“中断当前 turn”；强杀需二次确认；绝不自动杀 | `capabilities.stop`（标注受限） |
| 审批拦截/代答 | `PermissionRequest` hook（allow/deny + `updatedInput` + `updatedPermissions`）；`PreToolUse` allow/deny/ask/defer | ✅ 官方 hook（交互场景有竞态） | 不能绕过 deny/ask 规则；hook 失败默认放行（需 `onFailure:"block"` 才 fail-closed）；代答有安全责任 | `capabilities.approve`、Approval 队列 |
| 发送消息/注入 prompt：后台会话 | `claude --resume <id> "prompt"` 把 prompt 作为下一 turn 发给运行中的后台会话并 attach（官方）；`claude -p --resume <id> "prompt"` headless | ✅ 官方（后台） | 需要会话 ID；会 attach/占用终端 | `capabilities.message`（后台） |
| 发送消息：前台交互会话 | **无官方 API**。会话 inbox 是 Unix domain socket / Windows 命名管道，文档允许“脚本或 hook 向会话投递消息”，路径见 `/status` 的 `Peer address` 或 hook env `CLAUDE_CODE_MESSAGING_SOCKET`，token 为 `CLAUDE_CODE_MESSAGING_TOKEN`；macOS/Linux 首行 auth 可选、Windows 必填；收件方 `crossSessionInbound` 可能 hold/refuse | ⚠️ 半内部/实验 | 消息是“来自另一个 session 的文本”，不是用户输入；不能代替审批；wire 细节未完整文档化；同机限制 | `capabilities.message = false/实验` |
| 跨设备继续会话 | `claude remote-control` / `claude --remote-control` + claude.ai / Claude App | ✅ 官方（订阅+网络） | 依赖 Anthropic 云、非本地控制；不适用于 API key | 不做进本地控制面 |
| 聚焦窗口/标签页 | 无官方；macOS 可用 AppleScript/System Events 或点击；`claude --desktop` 可打开 Desktop | ⚠️ 低可行 | 需要 Automation/Accessibility 权限；版本/窗口标题脆弱 | `capabilities.focus = false` 或 best-effort |
| 切换模型/权限模式 | 启动参数 `--model`、`--permission-mode`；会话内 `/model`、`Shift+Tab` 仅交互；可被 `PreModelSwitch` hook 阻止 | ⚠️ 只能“新起会话”或“阻止切换” | 不能从外部主动切换运行中会话的模式（除非 hook 的 `setMode` 命中其自身决策） | 不承诺 |

### 8.2 审批拦截落地细节

**推荐形态（阶段 2，默认关闭）**：

```text
CC 触发 PermissionRequest
 → AgentDeck HTTP hook（长轮询 /permission，timeout 590s，onFailure:"block"）
 → App 弹审批卡片（工具/参数摘要/风险/cwd/来源）
 → 用户 allow/deny（可勾选 remember）
 → App 返回 hook JSON：allow 或 deny + updatedPermissions(可选)
 → CC 执行/拒绝
```

- **必须有的安全开关**：本功能默认关闭；开启时明确提示“AgentDeck 将代替你回答 Claude Code 的权限请求”；`onFailure:"block"` 时 App 不可用会阻塞所有需要审批的工具（宁可阻塞不可放行），需要在 UI 显著提示并提供“临时绕过/关闭”入口。
- **风险分级**：`Bash`（`rm -rf`、`git push --force`、`sudo`、`curl|sh`、DDL/DML、`chmod/chown`、写系统目录）= high；`Edit/Write` 项目外/敏感路径 = high；项目内编辑 = medium；`Read/Glob/Grep/WebFetch` = low。
- **remember 慎用**：`updatedPermissions` 的 `localSettings` 会写 `.claude/settings.local.json`，`userSettings` 写用户全局；必须展示将写入什么规则，默认不持久化。
- **做不到的**：不能推翻显式 deny 规则；不能替用户完成 `AskUserQuestion` 的交互（除非 hook 用 `updatedInput` 注入 answers，属高级用法且有风险）；MCP 的 `requiresUserInteraction` 类工具不允许 hook 跳过。
- **headless 场景**：`claude -p` 可用 `--permission-prompt-tool` 或 `PreToolUse` 的 `defer`（单工具调用）把审批外包给 AgentDeck，`deferred_tool_use` 会出现在结果 JSON 中；这是“AgentDeck 发起并托管会话”时最干净的审批方案。

---

## 9. AgentDeck 集成方案（对齐 `src/types.ts`）

### 9.1 架构（Rust/Tauri 侧）

```text
┌──────────────────────── AgentDeck（Tauri/Rust 后端） ───────────────────────┐
│ claude_adapter                                                             │
│  ├─ discovery        探测 claude 可执行文件 / ~/.claude / 版本 / 能力位      │
│  ├─ installer        安装/卸载/校验 hook 与 statusLine（幂等、备份、diff）     │
│  ├─ hook_receiver    axum 127.0.0.1:39271  POST /hooks/claude（bearer token）│
│  ├─ status_receiver  POST /statusline/claude（tee 快照，按 session 覆盖）      │
│  ├─ approval_gate    POST /permission（阶段 2，长轮询）                      │
│  ├─ transcript_tail  notify + 轮询；按文件 offset 增量解析；只取元数据        │
│  ├─ registry_poll    spawn `claude agents --json --all`（2–15s 自适应）       │
│  ├─ state_engine     状态机/去重/对账 → Agent/DeckEvent/Approval/Quota        │
│  └─ control           resume/open/stop/interrupt（受 capability 位约束）      │
│ 本地存储（SQLite/JSON）：claude_sessions / claude_events / claude_snapshots /  │
│  claude_tasks / claude_approvals / claude_file_offsets / claude_installer     │
└─────────────────────────────────────────────────────────────────────────────┘
        ↑ hooks HTTP            ↑ statusLine tee        ↑ JSONL 只读          ↑ CLI 子进程
   ~/.claude/settings.json  ~/.claude/agentdeck/*.sh  ~/.claude/projects/**  claude agents --json
```

- 前端通过现有 `src/lib/deckClient.ts` 的通道拿 `DashboardSnapshot`，`provider: "claude"` 的 Agent/DeckEvent/Approval/Integration 全部由该 adapter 产出。
- **不引入新的事实来源给 UI**：UI 只认 `AgentStatus`/`EventKind`/`QuotaWindow`，不知道 Claude 特有字段。

### 9.2 推荐 hook 配置（监控用，默认安装）

写入 `~/.claude/settings.json`（合并，不覆盖）；HTTP hook 直连 AgentDeck，不落脚本文件。token 由 AgentDeck 生成并注入 Claude Code 环境（安装器在 settings 的 `env` 中写 `AGENTDECK_CLAUDE_TOKEN`，或由启动器注入；HTTP hook 的 `headers` 用 `$AGENTDECK_CLAUDE_TOKEN` 插值，必须列入 `allowedEnvVars`）。

```json
{
  "env": {
    "AGENTDECK_CLAUDE_TOKEN": "<由 AgentDeck 生成的随机 token>"
  },
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 3 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PostToolUseFailure": [{ "matcher": "*", "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "Notification": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "Stop": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 3 }] }],
    "StopFailure": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "SubagentStart": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "SubagentStop": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 3 }] }],
    "PreCompact": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PostCompact": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "TaskCreated": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "TaskCompleted": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PreModelSwitch": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "PostModelSwitch": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 2 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:39271/hooks/claude", "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" }, "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"], "timeout": 1 }] }]
  },
  "statusLine": {
    "type": "command",
    "command": "~/.claude/agentdeck/statusline-wrapper.sh",
    "refreshInterval": 5
  }
}
```

安装/卸载要求：

- **token 传递兜底**：优先用 `env` + `allowedEnvVars` 插值；若目标版本的 hook 进程拿不到 settings 的 `env`（需实测），退化为把一次性随机 token 作为 URL 路径段（`http://127.0.0.1:39271/hooks/claude/<token>`），仅存于本机 `settings.json`（该文件一般 0600）与 AgentDeck 的 0600 token 文件。
- **幂等**：以 URL 中 `/hooks/claude` 作为 marker；安装时读取现有数组并 append；已存在则跳过。卸载时只删除自己 URL 的 handler，保留用户其他 hooks。
- **备份**：写前复制 `settings.json` 到 `~/.claude/agentdeck/backup/settings-<ts>.json`；保留最近 5 份。
- **不写项目级配置**，不改 `permissions`，不改 `env` 中用户的键（只加 `AGENTDECK_CLAUDE_TOKEN`，若已存在则拒绝安装并提示冲突）。
- **`onFailure` 不设**（默认 continue）：监控 hook 失败不能阻塞用户会话；只有阶段 2 的审批 hook 才设 `"onFailure": "block"`。
- **版本/策略冲突**：`allowManagedHooksOnly` 等企业策略可能禁止用户 hooks；安装前读 `~/.claude/settings.json`/managed 状态做探测，失败时把 Integration 标为 `unsupported` 并给出说明。

审批阶段（单独开关，默认不装）：

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "http",
            "url": "http://127.0.0.1:39271/permission",
            "headers": { "Authorization": "Bearer $AGENTDECK_CLAUDE_TOKEN" },
            "allowedEnvVars": ["AGENTDECK_CLAUDE_TOKEN"],
            "timeout": 590,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

### 9.3 字段映射：Claude → AgentDeck `Agent`

| AgentDeck 字段 | Claude 来源 | 规则/降级 |
|---|---|---|
| `id` | `sessionId` | `claude:<sessionId>` |
| `provider` | 常量 | `"claude"` |
| `sessionId` | hook/statusLine/transcript/sessions | UUID |
| `name` | `statusLine.session_name` → `agents[].name` → 会话标题 → `basename(project)` + 短 id | 缺失时生成展示名，不伪造 |
| `status` | 状态机（§9.5） | 见映射表 |
| `activity` | 最新 `PreToolUse`（工具+描述）/ Notification message / `waitingFor` / 最新 assistant 文本首行（opt-in，截断脱敏） | 无数据时 “空闲/未知” |
| `project` / `projectPath` | `workspace.project_dir` / transcript 最新 `cwd` / `sessions[].cwd` / `agents[].cwd` | 路径以真实 cwd 为准 |
| `model` | statusLine `model.display_name` → 最新 assistant `.message.model` → `agents` 不可得 | 切换后以最新为准 |
| `startedAt` / `updatedAt` | statusLine 首快照/transcript 首行 / 最新事件本地接收时间 | ISO 8601 UTC |
| `tokens` | transcript `message.usage` 按 `message.id` 去重累加；`cached = cache_read + cache_creation`；`total = input + output + cached` | 无 transcript → 0 | 
| `context` | statusLine `context_window`（`usedPct`、`total_input_tokens`、`context_window_size`）；否则最后 assistant usage 的 input+cache | 无数据 `usedPct=0` 并标注未知 |
| `costUsd` | statusLine `cost.total_cost_usd`；否则 OTel；否则 null | **不伪造估算值**（或标注 estimated） |
| `quota` | statusLine `rate_limits` → `QuotaWindow[]`（§6.3） | 缺失 → `[]` |
| `todos` | `tasks/` 目录 + `TaskCreated/TaskCompleted`；旧版 TodoWrite 工具输入 | `status` 枚举天然兼容 |
| `progressPct` | 任务完成比（`completed/total`）；无任务时按 0 且 UI 隐藏 | 只在有任务时展示 |
| `toolCalls` / `lastTool` | transcript `tool_use` 去重计数 / 最新工具名 | 子代理单独统计 |
| `lastResult` | `Stop.last_assistant_message`（首选，官方推荐）→ `SubagentStop.last_assistant_message` → 最后 assistant 文本 | 截断 240 字符、默认不展示全文 |
| `pid` | `agents[].pid` → `sessions/<pid>.json` 文件名 | null = 未知 |
| `source` | `live`（进程/注册表在）/ `history`（仅 transcript）/ `demo` | — |
| `capabilities` | `stop`：后台 true / 前台 “interrupt-only”；`approve`：审批 hook 已装；`openFolder` true；`resume` true；`message`：后台 true、前台 false；`focus` false | 由 discovery 结果计算 |
| `muted` | App 侧状态 | — |
| `error` | `StopFailure.error` / API error 行 / 工具 `is_error` 聚合 | 分类字符串 |
| `transcriptPath` | hook/statusLine `transcript_path` 或扫描得到 | — |
| `resumeCommand` | `claude --resume <sessionId>`（如有 name 可附注释） | — |

### 9.4 事件归一化（DeckEvent）

| DeckEvent.kind | Claude 触发 | `level` |
|---|---|---|
| `status` | SessionStart/Stop/SessionEnd/PreCompact/PostCompact/PreModelSwitch/PostModelSwitch/ConfigChange；agents `state` 变化 | info/success |
| `tool` | PreToolUse（开始）/ PostToolUse（成功结束，可用 `duration_ms`）/ PostToolUseFailure（失败）/ transcript tool_use+tool_result | info/success/error |
| `message` | UserPromptSubmit（turn 开始，正文 opt-in）/ 最新 assistant text（opt-in） | info |
| `result` | Stop/SubagentStop 的 `last_assistant_message`；后台任务 `<task-notification>` 完成 | success |
| `error` | StopFailure（error 类型：rate_limit/auth/billing/…）、API error 行、工具失败 | error/warn |
| `quota` | statusLine `rate_limits` 变化（仅当 used% 变化 ≥1 或 resets_at 变化时发，避免每 300ms 刷屏） | info/warn（>80% warn、>95% error） |
| `approval` | PermissionRequest 进入待审批 / 用户决定 / 超时；Notification(permission_prompt) 仅作提醒 | warn/success |
| `system` | 安装/卸载 hook、statusLine 恢复、版本变化、能力降级、文件解析异常 | info/warn |

### 9.5 统一状态机（映射到 `AgentStatus`）

| AgentDeck 状态 | 进入条件（按优先级） | 数据源 |
|---|---|---|
| `approval` | 收到 PermissionRequest 且未决；或 `agents.waitingFor == "permission prompt"`；或 Notification `permission_prompt`（延迟 6s，仅兜底） | hook / agents |
| `waiting` | `PreToolUse` 的 `tool_name == "AskUserQuestion"`；或 `agents.waitingFor == "input needed"`；或 Notification `agent_needs_input` | hook / agents |
| `working` | UserPromptSubmit 之后未收 Stop；或 `agents.state == "working"`；或 sessions `status ∈ {busy, shell}`；或 statusLine 在 turn 中持续更新 | hook / agents / sessions |
| `error` | StopFailure（记录 error）；或 agents `state == "failed"`；或 API error 行 | hook / agents / transcript |
| `idle` | SessionStart（无 prompt）；或 Stop/SubagentStop 后（`background_tasks` 为空）；或 agents `state == "done"` 且进程存活 | hook / agents |
| `offline` | SessionEnd；或 agents `state ∈ {stopped, done}` 且进程已退出；或 sessions 文件消失且 PID 死亡 | hook / agents / sessions |
| `paused` | App 用户主动暂停该 Agent 的监控/通知（不改变 CC 状态） | App 内部 |

补充规则：

- **不要用 statusLine 快照单独把状态从 working 改成 idle**：statusline 在权限模式/刷新定时器变化时也会触发，**只有 Stop/agents.state/done 能确认 turn 结束**。
- **审批子状态**：approval 未决超过 hook timeout → 标 `expired`（对应 Approval.status），状态回落到 `working`（若 CC 继续等待用户则 `waiting`）。
- **中断**：前台会话被 SIGINT → 收不到 Stop 时，以 transcript 最后一行是否为 assistant/`[Request interrupted]` 判断 `idle/error`；并在事件流标注 `interrupted`。
- **并发**：同一 session 同时来自 hook 和 tail 的信息冲突时，**hook 决定状态，tail 决定事实字段**；状态时间戳以本地接收时间为准。
- **心跳**：`working` 120s 无任何事件（无 statusline/hook/tail 新行）→ 标 `unknown`（UI 显示“可能已结束”），不要直接 offline。

### 9.6 去重、顺序与一致性

- **事件 ID**：`claude:<session_id>:<hook_event>:<prompt_id|tool_use_id|uuid>`；JSONL 事件用行 uuid；statusLine 快照用 `<session>:<prompt_id>:<total_cost_usd>:<used_pct>`。
- **hook 无 timestamp**：hook 输入没有时间字段，App 收到即盖接收时间；与 transcript 行 `timestamp` 对账时允许 ±2s 偏差。
- **并行 hooks 可能乱序**：PreToolUse/PostToolUse 可能几乎同时到达；用 tool_use_id 配对，不依赖到达顺序。
- **transcript 落后**：hook 已到、tail 还没写完是常态；Stop 事件不要依赖 transcript 读最后一条（用 `last_assistant_message`），tail 随后补全事实。
- **fork 拷贝重复**：按 `uuid` 全局去重；同一 message.id 的 usage 只计一次。
- **重放**：App 重启后从 SQLite offset 续读；hooks 无离线补发（错过就错过），所以必须用 agents/sessions/transcript 对账重建状态。

### 9.7 版本与能力探测

| 能力 | 探测方式 | 旧版降级 |
|---|---|---|
| CLI 存在/版本 | `which claude`、`claude --version` | 无 → Integration `not_installed` |
| hooks | 安装后看事件是否到达；`/hooks` 菜单无法自动读 | 失败 → 只用 JSONL/sessions 弱观测 |
| statusLine | 配置存在 + 收到 `/statusline/claude` 推送 | 无 → 成本/额度未知 |
| `sessions/` | 目录存在 | 无 → 只用 agents --json / mtime |
| `agents --json` | 执行 `claude agents --json` 是否 0 退出 | 无 → 仅 sessions/tail |
| `rate_limits` | 快照中字段是否存在 | 无 → `quota=[]`，标注“未知/不支持” |
| 审批 hook | 独立开关 + 安装后自检 | 无 → `capabilities.approve=false` |

### 9.8 隐私、安全与合规实现清单

- [ ] HTTP 服务只 bind `127.0.0.1`，随机端口 + 每次安装生成 bearer token；token 存 0600 文件，不写日志。
- [ ] 默认仅持久化：session id、项目路径、模型、token 计数、状态、工具名、时间；**不存 prompt/回复/命令参数正文**（如需展示，运行时内存态 + 用户 opt-in）。
- [ ] `transcriptPath`、`cwd` 只在本地展示；不联网上报（除非用户显式开启）。
- [ ] 不读 `.credentials.json` / `~/.claude.json` 凭据字段 / `ide/*.lock` 的 authToken / `file-history/` / `session-env/` / `paste-cache/`。
- [ ] 安装前展示将写入 `settings.json` 的 diff；提供“暂停监控/卸载/恢复 statusLine”三个入口；写前备份。
- [ ] 审批功能默认关闭；开启时显示风险提示与 fail-closed 行为；所有代答记录审计日志（本地）。
- [ ] 解析异常只降级并计数，不弹错误；UI 显示数据来源与置信度（live/estimated/unknown）。

### 9.9 真机验收清单（落地前必做）

| # | 场景 | 验收 |
|---|---|---|
| 1 | 安装 hooks/statusLine | settings 合并正确、原状态栏不变、卸载可完全恢复 |
| 2 | 新交互会话 | SessionStart 到达；`sessions/<pid>.json` 出现；agents --json 出现该会话；statusLine 首快照到达 |
| 3 | 普通 turn | UserPromptSubmit→PreToolUse/PostToolUse→Stop 顺序可重建；token/context 与 `/usage` 近似 |
| 4 | 权限弹窗 | PermissionRequest 到达；审批卡出现；allow/deny 生效；deny 规则仍优先 |
| 5 | 子代理 | SubagentStart/Stop 到达；子 transcript 可解析；父子归属正确 |
| 6 | compact | PreCompact/PostCompact 到达；context 归零后恢复 |
| 7 | 后台会话 | `claude --bg` 后 agents --json 可见；`claude stop` 可终止；`--resume` 可 attach |
| 8 | 恢复 | 关闭终端后 `claude --resume <uuid>` 成功；`--fork-session` 新会话不重复计数 |
| 9 | 崩溃 | `kill -9` 后 sessions 残留 → App 显示已结束/异常，不误报 running |
| 10 | App 退出 | CC 不被 hook 阻塞（timeout 内失败放行）；恢复 App 后对账正确 |
| 11 | API key 用户 | `rate_limits` 缺失 → UI 显示“未知”，无报错 |
| 12 | 旧版本 CLI | 缺 `agents --json`/`sessions/` → 自动降级并提示能力受限 |
| 13 | 多配置根/多用户 | `CLAUDE_CONFIG_DIR` 生效；其他用户目录不可读时不崩溃 |
| 14 | Windows/Linux | 路径大小写/命名管道/行尾；`claude` 可执行文件发现 |

---

## 10. 风险总表与最终建议

### 10.1 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| transcript 行格式内部且易变 | L2 解析失效 | 防御式解析；版本门控；解析失败仅降级；CI 多版本 fixture |
| `sessions/<pid>.json` schema 未文档化 | 运行判定失效/PID 误判 | agents --json 为主、sessions 交叉校验；procStart 校验；不确定显示 unknown |
| `claude agents --json` 版本/路径依赖 | 无注册表 | 探测 + 多路径查找 + 用户配置；失败降级 |
| hook 同步超时拖慢会话 | 用户体验受损 | 本地 HTTP 极快响应；timeout 2–3s；监控 hook 不设 onFailure block；必要时用 async command hook |
| 审批代答的安全责任 | 放行危险命令 | 默认关闭；fail-closed；风险分级；审计；remember 需确认 |
| statusLine 与用户状态栏冲突 | 用户 UI 被破坏 | wrapper 委托原命令；安装/卸载 diff；可恢复 |
| 额度字段缺失/误读 | 误导用户 | 只显示官方快照；缺失显示未知；估算明确标注 |
| 凭据/明文隐私 | 泄露风险 | 不读敏感文件；不存正文；本地 token；权限 0600 |
| 企业策略（managed hooks/statusLine） | 安装失败 | 探测并提示 unsupported，不反复重试 |
| 30 天保留期/文件消失 | 历史丢失 | 本地缓存已解析的聚合数据（不存正文）；UI 标注 retention |

### 10.2 最终建议（给 Lead）

1. **Claude 适配器作为 AgentDeck 的“一等公民”先做**：hook + statusLine + agents --json + JSONL tail 四件套在 2.1.x 都可用，字段覆盖最全，可作其他 provider 的 schema 基准。
2. **分三期交付**：
   - P0：发现/状态/事件（hooks + agents --json + sessions）+ JSONL 历史 + 成本/上下文/额度（statusLine tee）；控制只做 resume/open/后台 stop。
   - P1：任务/todo、子代理树、失败/中断、额度趋势、UI 数据来源标注。
   - P2：审批代答（默认关闭）、前台 interrupt、inbox 消息实验。
3. **UI 诚实原则**：每个数字带来源与时间；估算与官方快照必须可区分；“未知”优于猜测。
4. 本机无 Claude Code，**P0 验收必须在装有 Claude Code 的真机上完成**（§9.9）；本机上的 demo 数据不要当真实证据。

---

## 11. 附录

### A. 真机只读审计脚本（在安装 Claude Code 的机器运行；不打印正文）

```bash
#!/bin/bash
# claude-audit.sh — prints structure/counts only, never message/prompt content
set -euo pipefail
CFG="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
echo "== claude =="; command -v claude && claude --version || echo "not installed"
echo "== config =="; ls -la "$CFG" 2>&1 | sed -n '1,40p'
echo "== dir sizes =="; du -sh "$CFG"/{projects,sessions,tasks,history.jsonl,stats-cache.json,ide,usage-data,plans,debug,shell-snapshots} 2>/dev/null || true
echo "== sessions (pid/kind/status only) =="
python3 - "$CFG" <<'PY'
import json,os,sys
cfg=sys.argv[1]; d=os.path.join(cfg,'sessions')
if os.path.isdir(d):
    for f in sorted(os.listdir(d))[:50]:
        p=os.path.join(d,f)
        try: o=json.load(open(p))
        except Exception: continue
        print(f, {k:o.get(k) for k in ('kind','status','sessionId','startedAt','cwd') if k in o})
else: print("no sessions dir")
PY
echo "== latest transcript shape (no values) =="
python3 - "$CFG" <<'PY'
import glob,json,os,sys,collections
cfg=sys.argv[1]
fs=sorted(glob.glob(os.path.join(cfg,'projects','**','*.jsonl'),recursive=True),key=os.path.getmtime,reverse=True)[:1]
if not fs: print("no transcript"); raise SystemExit
f=fs[0]; types=collections.Counter(); keys=set(); usage=0; n=0
for line in open(f,encoding='utf-8',errors='replace'):
    n+=1
    try: o=json.loads(line)
    except Exception: continue
    types[o.get('type')]+=1; keys.update(o.keys())
    m=o.get('message') or {}
    if o.get('type')=='assistant' and isinstance(m.get('usage'),dict): usage+=1
print("file",os.path.basename(f),"lines",n,"types",dict(types))
print("top-level keys",sorted(keys))
print("assistant lines with usage",usage)
PY
echo "== stats-cache keys =="
python3 - "$CFG" <<'PY'
import json,os,sys
p=os.path.join(sys.argv[1],'stats-cache.json')
print(sorted(json.load(open(p)).keys()) if os.path.exists(p) else "absent")
PY
echo "== agents registry =="
claude agents --json --all 2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d), "sessions");print(sorted({k for x in d for k in x}))' 2>/dev/null || echo "unavailable"
```

> 注意：不要 `cat` transcript / `history.jsonl` / `.credentials.json` / `session-env/`；脚本只输出字段名/计数/枚举值。

### B. 官方证据链接

**核心文档**
- Hooks 参考（34 事件、输入/输出、决策控制）：<https://code.claude.com/docs/en/hooks>
- Hooks 指南：<https://code.claude.com/docs/en/hooks-guide>
- statusLine（全量 JSON、`rate_limits`、更新时机）：<https://code.claude.com/docs/en/statusline>
- Sessions / transcript 位置与脚本访问：<https://code.claude.com/docs/en/sessions>
- Claude 目录（`~/.claude`、保留期、明文存储、`sessions/`、`stats-cache.json`、`history.jsonl`）：<https://code.claude.com/docs/en/claude-directory>
- Agent view / `claude agents --json`：<https://code.claude.com/docs/en/agent-view>
- CLI reference（`--resume/--continue/--fork-session/--session-id/--bg/--permission-mode` 等）：<https://code.claude.com/docs/en/cli-reference>
- Commands（`/usage`、`/cost`、`/status`、`/export`、`/resume`）：<https://code.claude.com/docs/en/commands>
- Headless / `-p --output-format stream-json`：<https://code.claude.com/docs/en/headless>
- Costs / `/usage` 语义：<https://code.claude.com/docs/en/costs>
- 官方 OTel 指标与事件：<https://code.claude.com/docs/en/monitoring-usage>
- Permissions 优先级（hooks 不能绕过 deny/ask）：<https://code.claude.com/docs/en/permissions>
- Permission modes：<https://code.claude.com/docs/en/permission-modes>
- Settings / settings reference：<https://code.claude.com/docs/en/settings>、<https://code.claude.com/docs/en/settings-reference>
- Cross-session messaging（inbox socket/token）：<https://code.claude.com/docs/en/cross-session-messaging>
- Remote Control：<https://code.claude.com/docs/en/remote-control>
- 数据使用与隐私：<https://code.claude.com/docs/en/data-usage>

**包与社区验证**
- npm `@anthropic-ai/claude-code@2.1.332`（本次取证版本）：<https://www.npmjs.com/package/@anthropic-ai/claude-code>
- Claude Code 官方 issue/仓库：<https://github.com/anthropics/claude-code>
- proof-of-done transcript 格式（2.1.281 实测）：<https://github.com/B0yko/proof-of-done/blob/e83be632fd29dc37517a60d6c34aa302e73e9801/docs/transcript-format.md>
- 社区解析器（交叉印证 usage/计费口径）：ccusage <https://github.com/ryoppippi/ccusage>、claude-code-log <https://github.com/daaain/claude-code-log>

### C. 二进制取证片段（2.1.332，B 级）

> 复现：`npm pack @anthropic-ai/claude-code-darwin-arm64@2.1.332` → 解包 → `strings -a -n 5 package/claude > strings.txt`。以下为压缩代码原文节选（变量名已混淆，仅作字段/路径证据）。

**C1. `sessions/<pid>.json` 读取校验（对应 §4.1）**

```js
import{readFile as r,readlink as s}from"fs/promises";import{hostname as i}from"os";import{join as u}from"path";
function PJl(n){return u(n,"sessions")}
function IJl(n){let e=n.replace(/\.json$/,""),t=parseInt(e,10);if(isNaN(t))return null;return{pid:t,canonical:String(t)===e}}
var d=["interactive","bg","daemon","daemon-worker"];
var p=["busy","shell","idle","waiting"];
function MJl(n){let e=typeof n==="object"&&n!==null?n:{};return{cwd:typeof e.cwd==="string"?e.cwd:"?",startedAt:qjo(e.startedAt)??0,procStart:typeof e.procStart==="string"?e.procStart:void 0,...typeof e.procStartFt==="string"&&{procStartFt:e.procStartFt},kind:a(e.kind),sessionId:typeof e.sessionId==="string"?e.sessionId:void 0,status:c(e.status),entrypoint:typeof e.entrypoint==="string"?e.entrypoint:void 0,...typeof e.pidDomain==="string"&&{pidDomain:e.pidDomain}}}
function Zd(n){if(n<=1)return!1;try{return process.kill(n,0),!0}catch{return!1}}
```

**C2. `stats-cache.json` 默认结构（对应 §7.3）**

```js
var ln=5,Am="stats-cache.json";
function rn(){return{version:ln,lastComputedDate:null,dailyActivity:[],dailyModelTokens:[],dailyModelTokensVersion:fs,modelUsage:{},totalSessions:0,totalMessages:0,longestSession:null,firstSessionDate:null,hourCounts:{}}}
// dailyActivity 项：{date,messageCount,sessionCount,toolCallCount}
// dailyModelTokens 项：{date,tokensByModel:{model:count}}
// longestSession：{sessionId,timestamp,duration,messageCount}
```

**C3. `history.jsonl` 行校验（对应 §7.3）**

```js
function Kn(e){try{let n=ii(e);
 if(Oe(n)&&typeof n.display==="string"&&typeof n.timestamp==="number"&&Number.isFinite(n.timestamp)&&typeof n.project==="string"&&typeof n.sessionId==="string"&&Oe(n.pastedContents)&&Object.keys(n.pastedContents).length===0){
   let{display:d,timestamp:l,project:f,sessionId:g}=n;
   return{entry:{display:d,pastedContents:{},timestamp:l,project:f,sessionId:g},...}}...}
```

**C4. `tasks/` 任务对象（对应 §5 Task hooks / §9 Agent.todos）**

```js
var lve=p(()=>U(["pending","in_progress","completed"]));
var He=p(()=>u({id:o(),subject:o(),description:o(),activeForm:o().optional(),owner:o().optional(),status:lve(),blocks:P(o()),blockedBy:P(o()),metadata:Te(o(),de()).optional()}));
// 目录 ~/.claude/tasks/<taskListId>/<taskId>.json，另有 .highwatermark 文件；
// 可用 CLAUDE_CODE_TASK_LIST_ID 指定任务列表
```

**C5. `ide/<port>.lock`（对应 §2.1）**

```js
// 读取 ~/.claude/ide/*.lock；文件名中解析 port
let Y=Z(n); // JSON
r=Y.workspaceFolders; g=Y.pid; h=Y.ideName; y=Y.transport==="ws"; k=Y.runningInWindows===!0; A=Y.authToken;
// 字段：workspaceFolders[], pid, ideName, transport, runningInWindows, authToken
```

**C6. 额度响应头与 usage 端点（对应 §7.4/§7.5）**

```js
kt(e,"anthropic-ratelimit-unified-5h-reset",n)
kt(e,"anthropic-ratelimit-unified-7d-reset",n)
e.get("anthropic-ratelimit-unified-status")==="rejected"
// /api/oauth/usage、/api/oauth/usage?skip_spend=1 等
```

### D. 交叉验证表（关键结论 × 证据）

| 结论 | 官方文档 | 官方二进制/包 | 社区/实测 | 置信度 |
|---|---|---|---|---|
| transcript 路径与 30 天保留 | A3 | — | D1 | 高 |
| JSONL 行类型/字段（user/assistant/attachment/system） | 仅“内部格式”警告 | 行类型注册表 | D1（2.1.281 实测） | 中高 |
| assistant usage 四类 token | statusLine 口径可佐证 | usage 字段字符串 | D1/D2 | 高 |
| `sessions/<pid>.json` 字段/枚举 | 目录用途 | 读取校验代码 | — | 中高 |
| `claude agents --json` 字段/语义 | A4 | — | — | 高 |
| statusLine `rate_limits` 5h/7d | A2 | 响应头 | — | 高（订阅用户） |
| 本地无配额文件 | A3 目录清单 | 未发现落盘 | — | 高 |
| `/api/oauth/usage` 存在 | 未文档化 | 字符串 | — | 中（仅存在性） |
| hooks 34 事件/不可绕过 deny 规则 | A1/A7 | — | — | 高 |
| 后台会话控制命令 | A4/A5 | — | — | 高 |
| 前台会话无官方终止/注入 API | 未提供 | — | — | 高（负结论） |

### E. 与 AgentDeck 现有文件的接口约定

- 类型定义：`src/types.ts`（`ProviderId` 已含 `"claude"`；`AgentStatus`、`EventKind`、`QuotaWindow`、`Approval`、`AgentCapabilities` 可直接复用）。
- Provider 元数据：`src/lib/providers.ts` 的 `claude` 配色/名称已就绪。
- 演示数据：`src/demo/demoSnapshot.ts` 中 Claude 卡片为手写，**建议用 §3.7 合成 fixture 替换/校验**，避免误导为真实数据。
- 集成状态建议：本机 `Integration.status = "not_installed"`；安装 hook/statusLine 后 `needs_setup → connected`；企业策略禁止或版本过旧为 `unsupported`。

---

*本文档为调研产出，不包含任何真实用户 prompt/回复/凭据。若在装有 Claude Code 的真机上补测，请遵循 §11.A 的只读原则并回填 §9.9 验收结果。*


