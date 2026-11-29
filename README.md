# AgentDeck

> 一块屏幕，掌握所有 AI Agent 的状态、额度、任务与结果。  
> 跨平台 · 本地优先 · 无需硬件，也无需老款 Mac。

![AgentDeck 指挥中心](docs/screenshots/overview.png)

AgentDeck 是一个面向「多平台、多 Agent、多任务」场景的本地监控与控制台。它把 Claude Code、Codex CLI、DeepSeek Harness、OpenCode、ZCode、Gemini CLI 以及任意自研 Agent 的本地会话，聚合成一条统一事件流：

- **状态**：执行中 / 待审批 / 等待输入 / 空闲 / 异常 / 离线
- **额度**：5 小时窗口、周额度、上下文占用、成本估算
- **进度**：任务清单、todo 完成度、当前工具调用
- **结果**：最近一轮回复、错误、最终输出
- **控制**：审批敏感操作、停止异常会话、打开项目、恢复命令

它不依赖开源硬件和 Apple Touch Bar，用浏览器或跨平台桌面 App 就能获得类似「状态监视器」的体验。

---

## 为什么做 AgentDeck

Agent 越来越多，工具越来越分散：

- 同一个项目里，Claude Code 在改代码、Codex 在跑契约测试、DSH 在拆任务；
- 想看看谁卡住了，需要分别切到多个终端；
- 敏感命令等待审批时，人可能已经切到别的窗口；
- 额度快用完、上下文快爆了、任务失败了，没有统一提醒；
- 硬件监视器（小屏、状态灯、Touch Bar）好看，但门槛高、不可移植。

AgentDeck 的目标是把这些信息收进一个本地控制台：**只读发现优先，官方 hooks 增强，所有控制动作都留痕**。

---

## 功能

### 指挥中心

- 活跃 Agent、任务完成度、待审批、Token 用量四组实时 KPI
- Agent 卡片：状态、当前任务、任务进度、上下文、额度、成本、PID、模型
- 跨 Agent 实时活动流
- 额度雷达、接入源状态
- 空状态引导：第一次打开时手把手接入

![会话列表](docs/screenshots/sessions.png)

### 会话与详情

- 跨平台会话统一列表，支持状态、来源、关键词筛选
- 详情抽屉：任务清单、上下文/额度、token 明细、审批、最近事件、Session ID、恢复命令
- 一键打开项目目录、复制恢复命令、停止会话

![Agent 详情](docs/screenshots/agent-detail.png)

### 审批中心

- Claude Code 敏感工具调用可在执行前暂停，等待人工批准
- 风险分级：低 / 中 / 高；高风险命令给出额外提示
- 键盘快捷操作：`A` 批准、`D` 拒绝
- 远程脚本也可通过本地 HTTP API 处理审批

![审批中心](docs/screenshots/approvals.png)

### 活动事件流

- 状态变化、工具调用、任务完成、额度告警、异常、审批统一成一条时间线
- 按类型/关键词筛选，按日期分组
- 事件类型分布与最活跃会话

![活动流](docs/screenshots/activity.png)

### 接入管理

- 8 个适配器：Claude Code、Codex CLI、DSH、OpenCode、ZCode、Gemini CLI、Cursor、通用 HTTP
- 自动检测本地数据源；Claude Code 支持一键安装 hooks + statusLine
- 通用事件 API：任何 Agent 都能通过 `POST /api/v1/events` 接入

![接入管理](docs/screenshots/integrations.png)

### 本地设置

- 审批模式：逐项审批 / 自动放行 / 关闭
- 网关端口、演示模式、数据目录
- 快捷键与版本信息（通知、自启为规划中能力，界面已明确标注）

![设置](docs/screenshots/settings.png)

---

## 快速开始

### 环境要求

| 依赖 | 版本 |
| --- | --- |
| Node.js | ≥ 22 |
| pnpm | ≥ 10 |
| Rust | ≥ 1.95（stable） |
| 桌面端构建 | macOS / Windows / Linux 的 Tauri 2 依赖 |

### 浏览器体验（演示数据，最快）

```bash
pnpm install
pnpm dev
# 打开 http://localhost:1420
```

默认使用内置演示数据，不需要任何 Agent。  
如果桌面端已在运行，也可以用浏览器查看真实数据：

```text
http://localhost:1420/?source=live
```

> `?source=live` 通过 Vite 开发代理访问本机网关，仅用于开发调试；真实使用请启动桌面 App。

### 桌面 App

```bash
pnpm install
pnpm desktop        # tauri dev
pnpm desktop:build  # 构建当前平台安装包
# macOS .app: src-tauri/target/release/bundle/macos/AgentDeck.app
```

首次启动时如果本机没有任何 Agent，会显示接入引导。点击「接入第一个 Agent」进入接入页。

### 一键接入 Claude Code

1. 安装 Claude Code 并至少运行过一个会话（可选）。
2. 打开 AgentDeck → 接入 → Claude Code → **安装接入**。
3. 安装器会：
   - 备份现有 `~/.claude/settings.json` 到 `~/.agentdeck/backups/`；
   - 写入 hook 转发脚本到 `~/.agentdeck/bin/agentdeck-hook`；
   - 在 `settings.json` 中合并 10 类 hooks；
   - 如果没有已有 statusLine，安装 AgentDeck 的 statusLine wrapper（用于采集官方额度/成本/上下文）。
4. 重启正在运行的 Claude Code 会话，让 hooks 生效。

> 已有 statusLine 时不会覆盖用户配置，额度采集会被跳过；状态与任务仍可通过 hooks + transcript 获取。  
> 卸载会移除 AgentDeck 安装的 hooks/statusLine，保留备份。

其他平台无需安装：AgentDeck 只读监听其本地数据目录。

---

## 支持矩阵

| Agent | 接入方式 | 状态 | 额度/成本 | 任务进度 | 控制 |
| --- | --- | --- | --- | --- | --- |
| Claude Code | hooks + transcript + statusLine | 实时 | statusLine（Pro/Max/GPU 网关） | TodoWrite / hooks | 审批、停止、打开目录、resume |
| Codex CLI | rollout JSONL（`~/.codex/sessions`） | 准实时 | `rate_limits`（5h/7d） | `update_plan` | 打开目录、resume |
| DeepSeek Harness | session_projcache + 会话日志 | 实时 | 无（仅 token） | todos / agentTeam | 打开目录 |
| OpenCode | 只读 SQLite + service 文件 | 准实时 | session cost / token（视本地数据） | todo 表 | 打开目录、resume |
| ZCode | 只读 SQLite | 实时 | 无（仅 token） | todo 表 | 打开目录 |
| Gemini CLI | append-only JSONL | 准实时 | 不落盘 | tool 事件 | 打开目录 |
| Cursor | hooks（实验性） | 仅检测 | — | — | — |
| 通用 Agent | HTTP / Hook | 实时 | 自定义 | 自定义 | 自定义 state |

> 支持程度以本机实际数据源为准。很多平台没有官方本地事件 API，AgentDeck 会退回到「文件尾随 + 状态推断」，并在界面/文档中明确标注。

---

## 架构

```text
┌─────────────────────────────────────────────────────────────┐
│                        Tauri 2 Desktop                      │
│  React + TypeScript UI  ←─ Tauri events / invoke ─┐         │
│                                                   │         │
│  ┌────────────────────────────────────────────────────────┐ │
│  │ Rust backend                                           │ │
│  │  adapters: Claude / Codex / DSH / OpenCode / ZCode ... │ │
│  │  scanner loop (3s) → unified Agent model → event diff  │ │
│  │  approvals: oneshot waiters + risk assessment          │ │
│  │  local HTTP gateway: 127.0.0.1:47823                   │ │
│  │    /hooks/{provider}   /api/v1/events                  │ │
│  │    /statusline/claude  /api/v1/state /api/health       │ │
│  └────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
              │ read-only                         ▲
              ▼                                   │ HTTP hooks
   ~/.claude  ~/.codex  ~/.dsh  ~/.zcode  ...   any agent
```

- **本地优先**：不登录、不上传、无云端依赖；所有适配器只读本机数据。
- **官方事件优先**：能用 hooks/本地 API 的，不靠猜；文件解析仅做补充。
- **统一模型**：`Agent`、`DeckEvent`、`Approval`、`Integration`、`DashboardSnapshot` 由 Rust 定义，前端只消费同一份 schema。
- **轻量控制**：停止进程前会校验 PID 与进程名；DSH/ZCode 等共享 Host 不提供停止，避免误杀。
- **失联降级**：适配器损坏、目录消失、DB 被占用都只影响单个数据源，不阻塞整个面板。

更细的设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 通用 Agent 接入（HTTP）

任何脚本都可以向本地网关上报：

```bash
curl -X POST http://127.0.0.1:47823/api/v1/events \
  -H 'Content-Type: application/json' \
  -d '{
    "provider": "generic",
    "sessionId": "build-42",
    "title": "运行测试套件",
    "status": "working",
    "project": "my-agent",
    "cwd": "/Users/me/projects/my-agent",
    "event": "tool",
    "tokens": {"input": 1200, "output": 340, "cached": 0, "total": 1540},
    "todos": [
      {"id": "t1", "text": "编译", "status": "completed"},
      {"id": "t2", "text": "跑测试", "status": "in_progress"}
    ]
  }'
```

查询当前状态：

```bash
curl http://127.0.0.1:47823/api/v1/state
curl http://127.0.0.1:47823/api/health
```

处理审批（Claude hook 正在等待时）：

```bash
curl -X POST http://127.0.0.1:47823/api/v1/approvals/<approval-id>/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"approved"}'
```

完整字段与 hook 协议见 [docs/API.md](docs/API.md)。

---

## 安全与隐私

- 服务只绑定 `127.0.0.1`，设计上不暴露到局域网/公网；请勿自行端口转发。
- 不读取云端数据、不上传会话内容；transcript 只在本地按需解析。
- 会话记录、prompt、工具输出属于用户隐私；AgentDeck 只在 UI 中展示必要的状态、任务和结果摘要。
- 停止进程前会校验 PID；Claude 额外校验进程名，避免 PID 复用误杀。
- 审批 hook 在 AgentDeck 未运行时**快速失败并放行**（不阻塞 Agent），这是可用性取舍；如果组织要求「监控挂了必须拦截」，请把 hook 改为 `onFailure: "block"` 并自行承担风险。
- 自动安装 hooks 只支持 macOS/Linux；Windows 请手动转发 hook（见 docs/API.md）。

---

## 已知限制 / Roadmap

**当前版本限制**

- 通知、开机自启、活动持久化仍为规划中，界面上已明确标注。
- Claude Code / Codex CLI 的解析基于官方文档、上游源码与合成样本，开发机未安装这两个工具；真实机器上仍建议先观察一轮。
- 不同版本的文件格式可能变化；适配器全部采用防御式解析，失败时降级为「未检测到/部分可用」，不会崩溃。
- Gemini CLI 官方已宣布迁移到 Antigravity CLI；适配器保留存量支持。
- Cursor 仅做安装检测，未读取 IDE 数据库。
- 无硬件外设输出；设计上可扩展。

**Roadmap**

- 原生系统通知、开机自启、活动持久化
- 托盘常驻与迷你悬浮窗
- 小屏 / e-ink / 状态灯 / Touch Bar 输出桥
- 移动端只读 Web UI（局域网配对）
- 简单任务下发与多 Agent 编排
- 更多 Agent 适配器（Kimi CLI、Qwen Code、Aider、Amp…）
- Windows 一键 hook 安装器
- 团队共享的只读看板（可选，默认不做云同步）

---

## 开发

```bash
pnpm install
pnpm typecheck          # TypeScript 类型检查
pnpm build              # 前端生产构建
pnpm test               # Vitest（如需）
cd src-tauri
cargo test --lib        # Rust 适配器/状态机测试
cargo clippy --all-targets
```

目录：

```text
src/                     React UI（views/components/lib/demo）
src-tauri/src/
  model.rs               统一数据模型
  adapter.rs             Adapter trait / ScanContext
  adapters/              Claude / Codex / DSH / OpenCode / ZCode / Gemini / Cursor
  state.rs               聚合状态、审批等待、事件 diff
  ingest.rs              本地 HTTP 网关 / hooks / statusline
  scanner.rs             3s 轮询调度
  control.rs             停止/打开目录等轻量控制
  integrations.rs        Claude hooks 安装/卸载、备份、端口同步
  commands.rs            Tauri 命令
docs/                    架构、API、截图
research/                各 Agent 数据格式调研（含证据与边界）
```

---

## License

MIT（可自行修改，保留来源说明即可）。
