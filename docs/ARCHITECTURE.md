# AgentDeck 架构

## 目标

用一个本地进程把多个 AI Agent 的会话状态统一起来，对 UI 暴露一份稳定的数据模型，同时保持对每个 Agent 数据格式的容错。

核心设计原则：

1. **官方事件优先，文件解析兜底**：有 hooks / 本地 API 的工具优先走事件；没有的才尾随本地文件。
2. **读取与展示分离**：适配器只产出 `Agent`，状态机与事件 diff 在聚合层完成，UI 不关心数据来源。
3. **失败隔离**：单个适配器损坏只让该来源显示「不可用」，不影响其它 Agent。
4. **控制有边界**：只做「打开目录、停止进程、复制恢复命令、审批」这类轻量动作；共享 Host 不提供停止。
5. **本地优先**：不需要 AgentDeck 账号，HTTP 网关只绑回环地址；出站请求只来自账号池额度查询与代理、DSH 余额、检查更新与模型目录，以及可选的端到端加密 GitHub Gist 同步。

---

## 窗口形态

AgentDeck 管理主窗口、Agent 浮窗、菜单栏图标、按需出现的限额 popover，以及 GitHub 登录窗口：

| 窗口 | 生命周期 | 用途 |
| --- | --- | --- |
| `main` | 配置为默认隐藏 | 完整控制台；打开时临时显示任务栏按钮（`skipTaskbar=false`），关闭或返回小组件时再次隐藏；关闭时拦截 close，隐藏自己并恢复小组件 |
| `widget` | 启动时创建，默认可见 | 贴边/顶部悬浮小组件；展开 260×360，左右收起为 18×150，顶部收起为 240×24；环形进度卡片、置顶、跨工作区、可拖动停靠 |
| `github-login` | 按需创建，已存在时直接显示并聚焦 | 应用内加载 GitHub Device Flow 授权页（560×760）；同步后台任务见下文「GitHub 同步」 |
| `quota` | 按需创建，失焦或再次点击托盘图标隐藏 | 330×420 的菜单栏/托盘限额 popover（高度随内容收缩）；点击托盘图标展开，内容为订阅额度卡片 |

- 启动默认只显示小组件，不抢焦点；收起后的贴边条只显示状态计数/告警点，不显示品牌 Logo。托盘图标、悬浮小组件和限额面板都保持 `skipTaskbar=true`，只有完整控制台打开时显示任务栏按钮，控制台隐藏后恢复托盘-only 状态。
- 浮窗只投影 `working / waiting / approval / error` 状态的 Agent；`idle / offline / paused` 被视为已完成或已结束，不在浮窗出现（完整控制台仍保留）。但若某个已结束父会话仍有进行中的子 Agent，父会话会作为分组标题保留，避免子任务散落成多个顶层条目。
- ZCode 的 subagent_child 没有 `session_runtime_presence` 记录。适配器对「`last_outcome` 为空且最近 30 分钟仍更新」的子会话推断为运行中；因此父会话结束后仍在跑的子 Agent 会继续进入浮窗。
- ZCode 的 `session.title` 对子会话只保存首条指令的前 60 字，通常会在任务名中间截断。适配器额外读取首条非 synthetic 文本 part，优先提取「」中的任务名（如 `包 B｜前端：…`）作为显示标题；读取失败时退回数据库标题。
- DSH 日志中的 transport/tool 失败会在后续成功 assistant 消息或成功 `turn/end` 时清除；已完成且带最终回答的任务即使残留旧的 projection 错误，也按 `idle` 处理而不是红色 `error`。
- 小组件窗口通过 Tauri capability 单独授权 `core:window:allow-set-size` / `allow-set-position`，前端可动态展开/收起并保持贴右边缘。`quota` popover 加入 capability；托盘图标始终创建，点击切换 popover。popover 以托盘图标 rect 为锚点，并按所在显示器的工作区（排除任务栏/Dock）定位：图标在任务栏里时面板放在图标上方，面板随内容改变高度后重新定位，底边始终留在工作区内，不会盖住托盘。popover 取得焦点后一旦失焦即隐藏（点击其他位置收起）；取得焦点后 300ms 内的失焦忽略，避免托盘点击引起的立刻失焦把刚弹出的面板关掉。打开 380ms 后再检查一次：面板可见但没有焦点时，若是控制台等自家窗口拿了焦点就收起，否则把焦点补回一次（每次打开最多补一次），保证之后点击别处仍能收起。设置中的 `widgetEnabled` 独立控制 Agent 浮窗显隐；macOS 始终使用 Accessory（无 Dock 图标）。
- macOS 不会向未激活的 always-on-top 窗口稳定派发 `pointerenter`，因此 Rust 侧每 120ms 轮询全局光标位置：光标进入贴边区域时推送 `deck://expand`，离开展开区域 900ms 后推送 `deck://collapse`。这确保「不点击、不聚焦也能悬浮展开」，并获得真实的悬浮体验。
- 轮询器只收起由「悬浮」触发的展开；审批通知触发的 8 秒自动展开由前端计时器负责，避免鼠标不在窗口上时被 900ms 的离场逻辑提前打断。
- 有新的待审批时自动短暂展开（8s，鼠标进入即取消自动收起），并发送原生通知。
- 通知的批准/拒绝按钮通过 notification action 映射回 approval id（内存映射，重启后失效）。
- 拖动 header 停靠：拖到左/右边缘收起为竖向 rail，拖到顶部收起为横向顶栏；位置保存在前端 localStorage，启动和从控制台返回时恢复。
- 左右/顶部尺寸与停靠坐标由前端 `applyWindowLayout` 按显示器工作区计算：收起时完全贴边，展开时留 6px 圆角间距；硬件/快捷键可以通过 `POST /api/v1/ui/dock/{left|right|top}` 直接切换。
- Windows 控制台使用深色沉浸式标题栏，并通过 DWM 的 caption/text/border 颜色匹配控制台的 `#06080c` / `#e9eef7` / `#1d2634`；Windows 10 只支持深色模式，颜色参数会被忽略。
- 开机自启：macOS 13 及以上用 `SMAppService.mainApp` 注册**应用本身**，系统会把它列在 设置 → 通用 → 登录项 → 登录时打开（名称和图标来自 App 包）；macOS 12 及更早回退到 `tauri-plugin-autostart` 的 LaunchAgent，Windows / Linux 用插件对应的系统机制。旧版本写的 `~/Library/LaunchAgents/agentdeck.plist` 会在启动时删除并 `launchctl bootout`，否则它会一直以「agentdeck」的小写名字留在 后台 App 活动 里。设置保存在本地并在开关变化时同步系统登录项，入口有 设置 → 通用 和托盘右键菜单两处；托盘菜单项带勾选状态，点一下立即生效，登录项更新失败时保持原来的状态。注册后如果系统要求批准，保存设置会提示去「登录项」里允许一次。
- 原生通知使用 `tauri-plugin-notification`；批准/拒绝动作注册为 notification action，点击后通过内存中的 notification→approval 映射回传决策。

## 分层

```text
┌───────────────────────────────────────────────────────────┐
│ React UI                                                   │
│  views/ + components/  ← Zustand-free local state          │
│  deckClient: Tauri invoke / HTTP polling / demo            │
└──────────────────────────▲────────────────────────────────┘
                           │ Tauri events (deck://snapshot)
┌──────────────────────────┴────────────────────────────────┐
│ AppState (Rust, tokio Mutex)                              │
│  agents / events / approvals / integrations / settings     │
│  previous map → event diff → 活动流                        │
│  oneshot waiters → 审批决策回传                            │
└──────────▲───────────────────────────────┬────────────────┘
           │ scan every 3s                  │ axum HTTP
┌──────────┴────────────────┐   ┌───────────┴──────────────┐
│ Adapter trait             │   │ Local gateway            │
│  Claude / Codex / DSH ... │   │  /hooks/{provider}       │
│  read-only file/SQLite    │   │  /api/v1/events          │
└──────────▲────────────────┘   │  /statusline/claude      │
           │                    │  /api/v1/approvals/...   │
           │                    │  account-pool proxies    │
   ~/.claude / ~/.codex / ...   └──────────────────────────┘
```

## 数据模型

定义在 `src-tauri/src/model.rs`，前端镜像位于 `src/types.ts`：

- `Agent`：一个可观察的 Agent 会话，包含状态、项目、模型、token、上下文、额度、todo、结果、PID、能力边界，以及 `parentId` / `isSubagent` 子智能体关系。
- `DeckEvent`：统一活动事件，类型为 status/tool/todo/message/result/error/quota/approval/system。
- `Approval`：需要人工决策的请求，包含风险等级、命令、过期时间。
- `Integration`：适配器状态与统计。
- `DashboardSnapshot`：一次完整推送，UI 不需要增量协议。

所有枚举序列化为 snake_case/lowercase，与 TypeScript 联合类型一一对应。

## 扫描循环

`scanner.rs` 每 3 秒（扫描耗时 > 2s 时退避到 4s）：

1. 构造 `ScanContext`（home、app_home、当前时间、settings）。
2. 依次调用每个 `Adapter::scan`；适配器内部维护文件缓存/增量 offset。
3. 合并 generic HTTP 事件产生的会话。
4. 应用 hook overlay（Claude 的实时事件状态优先于文件推断）。
5. 合并为 `agents`；把适配器返回的裸 parent session id 规范化为 `provider:session`，按状态优先级与更新时间排序。
6. 与上一轮 `previous` diff，生成状态/工具/todo/结果/额度事件；去重后进入活动流（最多 240 条）。
7. 重新计算 `Integration` 统计，向 Tauri 前端 emit `deck://snapshot`。

适配器失败不会 panic：所有解析层均跳过非法行或返回空结果。

## Claude Code 的实时增强

只有 Claude Code 支持自动安装：

- `~/.agentdeck/bin/agentdeck-hook`：把 hooks stdin 转发到 `POST /hooks/claude`。
- `settings.json` 合并 10 类事件：SessionStart、UserPromptSubmit、PreToolUse、PostToolUse、PostToolUseFailure、Notification、Stop、SubagentStop、StopFailure、SessionEnd。
- `~/.agentdeck/bin/agentdeck-statusline`：如果用户没有 statusLine，安装 wrapper，把官方状态栏 JSON 转发至 `/statusline/claude`，提供 cost、context、5h/7d 额度。
- 安装前备份 settings 到 `~/.agentdeck/backups/`；卸载时只移除带 `agentdeck-hook` / `agentdeck-statusline` 标记的条目。
- 端口修改后，下次启动会自动重写脚本中的网关端口（`integrations::sync_ports`）。

## 审批流程

```text
Claude PreToolUse hook
        │ stdin JSON
        ▼
agentdeck-hook ──POST──▶ /hooks/claude
                              │
                     approval_mode == ask?
                     敏感工具（Bash/Write/Edit...）
                              │
                              ▼
                    创建 Approval + oneshot waiter
                    等待最多 55 秒 ◀──── UI / HTTP resolve
                              │
                     allow/deny JSON 回传 hook
```

- 55 秒超时或 App 退出 → hook 快速失败，Claude 回退到自己的权限流程（fail-open）。
- 高风险命令（`rm -rf`、`sudo`、force push 等）单独标红。
- 批准/拒绝都会写活动事件，方便审计。
- 审批逻辑也可以由脚本或原生通知按钮通过本地接口完成，便于自动化。

## 额度与余额

| 来源 | 采集方式 | 展示 |
| --- | --- | --- |
| Claude Code | statusLine 的 `rate_limits.five_hour/seven_day` | 5h / 周额度百分比 |
| Codex CLI | rollout `token_count.rate_limits` | 5h / 周额度百分比 |
| DSH | 读取本机 `.credentials.yaml` 中的平台 token，后台线程请求 `platform.deepseek.com` 余额接口 | `kind=balance`，直接展示 `¥` / `$` 余额 |
| ZCode | 解析 `~/.zcode/v2/logs` 最近一条 `billing/balance` 结构化日志 | 计划 token 余额（日/活动额度） |
| OpenCode | 只读 SQLite 的 cost / token | 有数据时展示 |
| 通用 Agent | HTTP `quota` 字段 | 自定义 |

DSH 余额请求在独立 OS 线程执行，避免阻塞 3s 扫描循环；结果缓存 2 分钟，失败静默降级。ZCode 余额缓存 60 秒，不发起外部请求。

### 额度告警

- 5h/周/credits 窗口：已用 ≥85% 为「注意」，≥95% 为「紧急」；ZCode 计划剩余 token ≤2 万为注意、≤5 千为紧急。
- 账户余额：CNY ≤20 / USD ≤3 为注意，CNY ≤5 / USD ≤1 为紧急。
- 新告警会打开浮窗的额度提醒条并自动展开 10 秒，同时通过 Tauri command 请求系统通知；同一额度 6 小时内不重复通知。
- 告警条和导航栏警示点会一直保留到额度恢复或手动关闭。

## 子智能体

- 适配器输出的 `Agent.parent_id` 是原始父 session id；聚合层统一转成 `provider:parent-session`，与前端 `Agent.id` 对齐。
- 前端 `groupAgents()` 把子代理挂到父会话下；父会话卡片、会话表、详情抽屉和悬浮小组件都使用同一分组逻辑。浮窗取数时会保留仍在运行子代理的父会话（即使父会话已 idle），确保分组标题不会因子代理活跃而消失。
- Claude 扫描 `projects/<project>/<parent-session>/subagents/agent-*.jsonl`；DSH 读取会话日志 header 的 `parentSession`；ZCode 扫描 `subagent_child`；OpenCode 使用 session 表的 `parent_id`。
- 已完成子代理只保留最近一段时间，避免历史子任务刷屏。

## 控制边界

| 动作 | 实现 | 安全策略 |
| --- | --- | --- |
| 打开目录 | `open` crate（macOS `open` / Windows explorer / Linux xdg-open） | 只打开本地已存在路径 |
| 停止 | `sysinfo` 终止进程 | 仅对 `capabilities.stop=true` 的会话；要求 PID 存活；Claude 额外校验进程名 |
| 审批 | oneshot 回传 | 仅 hook 等待中的请求；过期/已处理不会重复响应 |
| 恢复 | 生成恢复命令复制到剪贴板 | 不自动注入终端 |
| 暂停/恢复 | 当前版本不注入 PTY，返回不支持 | 避免误杀或冻结共享进程 |


## ZCode 账号池与本地代理

ZCode 只支持单登录身份，因此多账号通过 **自定义供应商 + 本地代理** 实现，而不是修改 ZCode 的 OAuth 凭据：

```text
ZCode session
  → http://127.0.0.1:<port>/zcode-pool/v1/messages
  → AgentDeck proxy（校验本地 proxy key）
  → 选中账号的 BigModel Coding Plan API Key
  → https://open.bigmodel.cn/api/anthropic/v1/messages
```

- 账号配置和 API Key 保存在 `~/.agentdeck/zcode-pool.json`（权限 0600）；快照只暴露 `hasKey`，不返回真实 Key。
- 额度通过 `GET /api/monitor/usage/quota/limit` 获取，解析 5 小时池（`unit=3,number=5`）、周池（`unit=6,number=1`）、套餐等级和重置时间。
- `ZcodePool::pick` 在请求开始时选择账号；失败时标记冷却并尝试下一个账号。已在流式传输的响应不能中途换号。
- 全部不可用时：只剩短暂冷却（限流、上游抖动）就返回 503，交给 ZCode 自己的重试接上；1113、额度用尽、订阅到期这类等不出结果的，直接返回不可重试的 400，并列出每个账号的原因和恢复时间。
- 1113 与鉴权失败（401/403）的冷却不会被额度轮询清除，因为额度接口对被模型端点拒绝的 Key 仍可能照常应答；换 Key、换 host 或手动「刷新额度」才会立即解除。
- 智能策略：当前账号有足够余量时保持；切换时优先消耗最早重置且有安全余量的额度，减少过期浪费。
- 代理只绑定回环地址，并使用随机代理 Key；真实 Key 只在上游请求的 `Authorization: Bearer` 中短暂使用。

## DeepSeek 与其他 API Key 账号池

和 ZCode 账号池同一套机制，但面向余额充值 / 普通 API Key，没有 5h/周订阅窗口：

- `deepseek_pool.rs`：每 60 秒请求 `GET /user/balance` 刷新 CNY / USD 余额，每组 Key 可单独设置低余额预警阈值；`/deepseek-pool/{*path}` 是 OpenAI 兼容代理，策略为 `smart` / `sticky` / `balance`。
- `provider_pool.rs`：Kimi / MiniMax / OpenAI / Claude 四个相互独立的 Key 池，共用 `/provider-pool/{provider}/{*path}`；Claude 走 Anthropic Messages（注入 `x-api-key`），其余走 OpenAI 兼容（注入 `Authorization: Bearer`）。只有 Kimi 会读取余额。
- 三个代理共用同一套规则：只接受代理 Key；上游返回 `400/404/422` 时原样返回、不换号；`401/402/403` 冷却 60 分钟、`429` 冷却 60 秒、其他失败冷却 30 秒后切到下一个账号；流式响应开始后不换号；空闲 5 分钟后重新选号。
- 配置保存在 `~/.agentdeck/deepseek-pool.json` 和 `provider-pools.json`（权限 0600）。接口细节见 [API.md](API.md#账号池本地代理)。

## GitHub 同步

可选功能，**仅 macOS**：GitHub Token 和 PIN 派生密钥通过 `security` 命令写入 macOS 钥匙串（服务名 `com.agentdeck.sync`），其他平台在保存令牌时直接报「同步仅支持 macOS 钥匙串」。

- 登录走 Device Flow（`github.com/login/device/code`），只申请 `gist` 权限；授权页在应用内的 `github-login` 窗口里打开。
- 同步范围是 `settings.json`、`zcode-pool.json`、`deepseek-pool.json`、`provider-pools.json` 四个文件，整体加密后上传到同一个 secret Gist（文件名 `agentdeck-config.enc`）。
- `settings.json` 里的 `display` 段（外接监视屏的配置和配对令牌）例外：上传前被移除，应用远端配置时保留本机的那一段。配对只对本机的局域网有意义，换一台机器的令牌没有用。
- 加密为 Argon2id（64 MiB、3 次迭代）派生密钥 + XChaCha20-Poly1305；盐值、Gist id 等元数据存放在 `~/.agentdeck/sync.json`（权限 0600）。
- 后台循环（`sync::run`，每 2 秒一轮）：本地文件变化后 2 秒防抖上传；没有本地变化时每 90 秒检查一次远端，有更新就拉取并从磁盘重新加载配置。只读模式下暂停。
- PIN 为 6 位数字，挡不住离线暴力破解，只适合同步低价值账号的 Key。

## 外接监视屏

`display.rs`：给局域网里一块硬件屏幕用的只读状态端点。屏幕的固件在 `firmware/`，是一块 ESP8266 驱动 240×240 ST7789 屏的板子。

- **另起一个监听。** 本地网关只绑定回环地址且无鉴权，状态推送不能走它。所以设置里启用后，`display::run` 在 `0.0.0.0:47824`（`DisplaySettings.port`）上另起一个 axum 监听，只有一个路由 `GET /device/state`；不启用就没有这个 socket。
- **发现与配对。** 屏幕连上 WiFi 后向 UDP `47824` 广播 `AGD1 DISCOVER <设备名>`；同一个 `display::run` 还在固定端口 `47824` 上开一个 UDP socket，单播回应 `AGD1 OFFER <本机局域网地址> <端口> <令牌> <电脑名>`。回应的令牌来自这块屏幕自己的配对记录（`display.devices`，每块屏一条、令牌独立）；没见过的屏幕只有在「还没有任何配对」或「允许自动配对」或「配对窗口开着」时才会被配对，否则不回应。发现端口固定，状态端口可改，改端口不会让未配对的屏幕找不到入口。屏幕收到多份回应时不再抢第一份，而是在配网页里列出候选电脑让用户选。
- **令牌鉴权。** 每个请求带 `Authorization: Bearer <token>`，令牌是 16 位 URL 安全字符（96 位随机），启用时为空会自动生成，并随发现回应下发。比较之前两侧都先做 SHA-256，耗时和差异出现在哪一位无关。
- **按需投影。** 不另外维护一份状态：每次轮询由 `build_state` 从 `AppState` 现算一帧，包括未结束的会话（子智能体收进在列的父会话）、各账号池的余额和 5h/周额度窗口、待审批的请求。阈值和写法与 `src/lib/quotaAlerts.ts`、`src/lib/format.ts` 保持一致。各列表有上限（8、12、3 条），键名是单字母，一次轮询只有几 KB。帧的字段见 [API.md](API.md#外接监视屏状态端点)。
- **配置随帧下发。** `cfg` 带着页面、顺序、停留时长和固定页，`rev` 是它们的 FNV-1a 哈希。屏幕每次轮询都拿到最新配置，所以保存设置之后不需要重新配对。
- **热更新。** `display::run` 等在 `tokio::sync::watch`（`AppCtx::display_reload`）上。保存设置或同步落盘之后监听会重新绑定，启用、停用、改端口都不用重启 App。端口被占用时把错误写进 `DisplayStatus.error`，等下一次设置变化再试，不会空转。
- **运行状态。** `DashboardSnapshot.displayStatus` 报告端点是否在运行、局域网地址、错误和最近一次轮询的时间。局域网地址由 `lan_ip()` 得到：让一个 UDP socket 选出站路由，不真的发包；没有默认路由时为空，设置页只显示「启动后识别」。
- **固件的分层。** 页面、帧解析、设备设置的存储格式、字体和轮播是纯 C++，`firmware/tools/preview.py` 能在主机上渲染每一屏并做冒烟测试。ST7789 驱动用随附的 TFT_eSPI 最小副本（与原厂固件同一套 ST7789_2 初始化），WiFi、HTTP 轮询和配网门户用 ESP8266 核心库。整帧放不进 ESP8266 的内存，所以按 8 行一条的横带逐带绘制，直接写进屏幕；字体表放在闪存里，通过 32 位读取访问。

## 更新检查

- 控制台启动时和之后每 6 小时调用一次 `check_update`：请求 `https://api.github.com/repos/xumengoliver/AgentDeck/releases/latest`，逐段按数值比较版本号；有新版本时只弹一条提示。
- 设置页「关于 AgentDeck」可手动检查并下载：按平台挑选安装包（macOS：`-macOS-arm64.dmg`；Windows：`-windows-x64-setup.exe`，其次 `.msi`；Linux：`.AppImage`，其次 `.deb`），保存到下载目录并保留 Release 里的文件名，然后调用系统安装器打开。
- 下载地址只接受 `https://github.com/xumengoliver/AgentDeck/releases/download/` 前缀。目前只发布 macOS arm64 包，没有 Intel 构建。

## 模型目录

- 内置表是 `src/modelCatalog.json`，独立于 App 发版更新，提供每个模型的上下文、建议输入、最大输出和推理深度；未命中模型时先回退到 Provider 默认值，再到全局默认值，用户自定义项优先级最高。
- `src/lib/modelCatalog.ts` 在启动时及之后每 6 小时尝试刷新一次，但距上次检查不足 24 小时会跳过；远端是本仓库 `main` 分支上的同一个文件。失败时静默回退到本地缓存或内置表。
- 远端表、自定义项和上次检查时间都保存在 webview 的 `localStorage`（`agentdeck:model-catalog`、`agentdeck:model-overrides`、`agentdeck:model-catalog-check`），不写 `~/.agentdeck`。
- 这些只是参考配置，不会改写 ZCode / Claude Code / Codex 的客户端设置。

## 数据位置

| 路径 | 内容 |
| --- | --- |
| `~/.agentdeck/settings.json` | 本地设置，含外接监视屏的配对令牌 |
| `~/.agentdeck/zcode-pool.json` | ZCode 账号池配置（含 API Key，权限 600） |
| `~/.agentdeck/deepseek-pool.json` | DeepSeek 账号池配置（含 API Key，权限 600） |
| `~/.agentdeck/provider-pools.json` | Kimi / MiniMax / GPT / Claude 账号池配置（含 API Key，权限 600） |
| `~/.agentdeck/sync.json` | GitHub 同步元数据：登录名、Gist id、盐值、上次同步时间（权限 600） |
| `~/.agentdeck/bin/` | 自动生成的 hook/statusline 脚本 |
| `~/.agentdeck/backups/` | Claude settings 备份 |
| `~/.agentdeck/statusline/claude/` | 最近一次 statusLine 快照 |
| `~/.agentdeck/integrations/claude.json` | 安装元数据 |

各 Agent 的原始数据始终保持在其原位置，AgentDeck 只读。

AgentDeck 没有自己的任务/会话数据库：Agent 快照、事件（最多 240 条）、审批（最多 30 条）都在内存中，App 重启后重新扫描；已完成任务只保存在各 Agent 自己的历史记录里。上述文件只是设置、接入元数据、备份和 statusLine 缓存。真实 API Key 只出现在账号池配置文件和后端内存里；代理 Key 和外接监视屏的配对令牌则会随无鉴权的 `GET /api/v1/state` 明文返回。

## 新增适配器

1. 在 `src-tauri/src/adapters/` 新建模块，实现 `Adapter`：
   ```rust
   fn provider(&self) -> ProviderId;
   fn scan(&mut self, ctx: &ScanContext) -> AdapterOutput;
   ```
2. 返回 `AdapterOutput { agents, status, note }`；`Agent` 的 `id` 使用 `provider:session_id`（聚合层会兜底重写）。
3. 防御式解析，缺失目录返回 `NotInstalled`，不要 panic。
4. 在 `adapters/mod.rs` 注册；补 2-3 个解析/状态单测。
5. 在 `ProviderId`、`PROVIDERS`（前端）与支持矩阵文档中补名称、颜色和说明。

## 测试策略

- Rust：每个适配器至少覆盖「正常解析 + 防御式空数据 + 缺失目录」；`cargo test --lib`。
- 聚合层：事件 diff、风险判断、generic 接入、审批状态。
- 前端：`pnpm typecheck` + `pnpm build`；UI 以演示数据做回归截图（`docs/screenshots`）。
- 外接监视屏：Rust 侧有令牌校验、真实 HTTP 请求、投影与排序的单测；固件里与硬件无关的部分由 `firmware/tools/preview.py` 在主机上渲染并自检。
- 端到端：本地网关真实 HTTP 请求验证事件接入、审批等待与放行（开发时已手动验收）。
