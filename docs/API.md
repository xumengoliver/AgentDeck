# AgentDeck 本地 HTTP API

AgentDeck 桌面 App 启动时会在 `127.0.0.1:47823`（可在设置中修改端口）启动一个本地网关，用于：

- 接收通用 Agent 上报的事件；
- 接收 Claude Code hooks / statusLine 的转发；
- 让外部脚本查询统一状态、处理审批。

> 网关只绑定回环地址。`/api/*`、`/hooks/*`、`/statusline/*` 没有鉴权；三个账号池代理（`/zcode-pool`、`/deepseek-pool`、`/provider-pool`）会校验设置页里的代理 Key。不要把网关暴露到局域网或公网，也不要在共享机器上允许不可信用户访问。

Base URL：`http://127.0.0.1:47823`

---

## 健康检查

```http
GET /api/health
```

```json
{
  "ok": true,
  "app": "AgentDeck",
  "version": "1.0.0",
  "running": true,
  "port": 47823,
  "approvalsPending": 0,
  "agents": 3,
  "uptimeSec": 342,
  "snapshotReads": 12
}
```

`snapshotReads` 是启动以来生成快照的次数。

---

## 查询完整状态

```http
GET /api/v1/state
```

返回与桌面 UI 相同的 `DashboardSnapshot`：

```json
{
  "agents": [
    {
      "id": "dsh:session-8e21a4",
      "provider": "dsh",
      "sessionId": "session-8e21a4",
      "name": "AgentDeck 采集内核",
      "status": "working",
      "activity": "实现 Hook 解析与状态机",
      "project": "agentdeck",
      "projectPath": "/Users/me/agentdeck",
      "model": "deepseek-flash",
      "startedAt": "2026-11-29T08:00:00.000Z",
      "updatedAt": "2026-11-29T08:12:31.000Z",
      "tokens": { "input": 71400, "output": 18900, "cached": 242000, "total": 332300 },
      "context": { "usedPct": 47.0, "usedTokens": 90000, "window": 192000 },
      "costUsd": null,
      "quota": [],
      "todos": [],
      "progressPct": 0,
      "toolCalls": 28,
      "lastTool": "apply_patch",
      "lastResult": null,
      "pid": 88702,
      "source": "live",
      "capabilities": {
        "stop": false, "approve": false, "openFolder": true,
        "resume": false, "message": false, "focus": false
      },
      "muted": false,
      "error": null,
      "transcriptPath": "…",
      "resumeCommand": null,
      "parentId": null,
      "isSubagent": false
    }
  ],
  "events": [
    {
      "id": "019a…",
      "agentId": "dsh:session-8e21a4",
      "provider": "dsh",
      "kind": "tool",
      "title": "工具调用 · apply_patch",
      "detail": "编辑 src/adapters/codex.rs",
      "at": "2026-11-29T08:00:00.000Z",
      "level": "info"
    }
  ],
  "approvals": [],
  "integrations": [],
  "settings": {
    "port": 47823,
    "approvalMode": "ask",
    "notifications": true,
    "completionNotifications": true,
    "subagentCompletionNotifications": true,
    "sound": false,
    "launchAtLogin": false,
    "demoMode": false,
    "retentionDays": 30,
    "widgetEnabled": true,
    "readOnly": false,
    "display": {
      "enabled": false,
      "port": 47824,
      "devices": [],
      "autoPair": false,
      "pages": ["overview", "progress", "balance", "tasks", "approvals", "clock"],
      "intervalSecs": 5,
      "pinned": null,
      "skipEmptyPages": false,
      "weatherCity": ""
    }
  },
  "server": {
    "running": true,
    "host": "127.0.0.1",
    "port": 47823,
    "version": "1.0.0",
    "uptimeSec": 342
  },
  "zcodePool": {
    "enabled": false,
    "strategy": "smart",
    "proxyUrl": "http://127.0.0.1:47823/zcode-pool",
    "proxyKey": "<代理 Key>",
    "currentAccountId": null,
    "accounts": [],
    "updatedAt": "2026-11-29T08:00:03.000Z"
  },
  "deepseekPool": {
    "enabled": false,
    "strategy": "smart",
    "proxyUrl": "http://127.0.0.1:47823/deepseek-pool",
    "proxyKey": "<代理 Key>",
    "currentAccountId": null,
    "accounts": [],
    "updatedAt": "2026-11-29T08:00:03.000Z"
  },
  "providerPools": {
    "providers": [
      {
        "provider": "kimi",
        "title": "Kimi / Moonshot",
        "protocol": "openai",
        "supportsBalance": true,
        "enabled": false,
        "strategy": "smart",
        "proxyUrl": "http://127.0.0.1:47823/provider-pool/kimi",
        "proxyKey": "<代理 Key>",
        "currentAccountId": null,
        "accounts": []
      }
    ],
    "updatedAt": "2026-11-29T08:00:03.000Z"
  },
  "sync": {
    "authenticated": false,
    "login": null,
    "gistId": null,
    "hasKey": false,
    "status": "signed_out",
    "error": null,
    "device": null,
    "lastSync": null,
    "autoSync": true
  },
  "updatedAt": "2026-11-29T08:00:03.000Z",
  "demo": false
}
```

字段定义以 `src-tauri/src/model.rs` 为准。

账号池与同步相关的四个字段（都不含真实上游 API Key）：

- `zcodePool` / `deepseekPool`：`enabled`、`strategy`（`smart` / `sticky`，ZCode 另有 `drain`，DeepSeek 另有 `balance`）、`proxyUrl`、`proxyKey`、`currentAccountId`、`accounts[]`、`updatedAt`。账号条目用 `hasKey` 表示是否已填 Key，并带额度或余额、状态和最近使用时间（ZCode 账号另有冷却截止时间）。
- `providerPools.providers`：**数组**，不是对象 map。固定 4 项，`provider` 依次为 `kimi`、`minimax`、`openai`、`claude`，每项是一份同构的池状态；`protocol` 为 `openai` 或 `anthropic`，`supportsBalance` 目前只有 `kimi` 为 `true`。按数组遍历、用 `provider` 字段匹配，不要按对象键读取。
- `sync`：GitHub 同步状态；Device Flow 进行中时 `device` 带 `userCode` / `verificationUri` / `expiresAt`。

> 注意：`proxyKey` 是账号池代理的 Key，会明文出现在这个无鉴权的接口里，详见[账号池本地代理](#账号池本地代理)。

---

## 通用事件上报

任何 Agent/脚本都可以把自己报告成一个会话：

```http
POST /api/v1/events
Content-Type: application/json
```

```json
{
  "provider": "generic",
  "sessionId": "build-42",
  "title": "运行测试套件",
  "status": "working",
  "project": "my-agent",
  "cwd": "/Users/me/projects/my-agent",
  "event": "tool",
  "detail": "pytest tests/ -q",
  "model": "my-local-agent",
  "pid": 12345,
  "tokens": {
    "input": 1200,
    "output": 340,
    "cached": 0,
    "total": 1540
  },
  "context": { "usedPct": 12.5, "usedTokens": 25000, "window": 200000 },
  "todos": [
    { "id": "t1", "text": "编译", "status": "completed" },
    { "id": "t2", "text": "跑测试", "status": "in_progress" }
  ],
  "lastResult": null,
  "error": null,
  "costUsd": 0.03
}
```

### 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `provider` | 否 | `generic` / `claude` / `codex` / `dsh` / `opencode` / `gemini` / `zcode` / `cursor` |
| `sessionId` | 建议 | 同一来源内稳定；缺省 `main` |
| `title` | 建议 | 事件/任务标题，同时作为会话显示名候选 |
| `status` | 否 | `working` / `approval` / `waiting` / `idle` / `error` / `paused` / `offline`；缺省 `working` |
| `project` / `cwd` | 否 | 项目名/路径 |
| `event` | 否 | `status` / `tool` / `todo` / `message` / `result` / `error` / `quota` / `approval` / `system` 等；会映射为活动流类型 |
| `detail` | 否 | 事件详情 |
| `model` | 否 | 模型名 |
| `pid` | 否 | 进程 PID；仅用于展示，generic 会话不支持停止 |
| `tokens` | 否 | 累计 token 用量 |
| `context` | 否 | 上下文占用 |
| `todos` | 否 | 任务清单；`status` 为 `pending` / `in_progress` / `completed` |
| `quota` | 否 | 额度窗口数组（字段同 `QuotaWindow`）；`kind=balance` 表示账户余额，`detail` 可直接展示 |
| `lastResult` | 否 | 最近结果摘要 |
| `error` | 否 | 错误文本；出现时状态会变为 `error` |
| `costUsd` | 否 | 成本估算 |

响应（`202 Accepted`）：

```json
{
  "ok": true,
  "id": "generic:build-42",
  "provider": "generic"
}
```

同一 `provider + sessionId` 的后续事件会更新同一 Agent。`sessionId` 和 `title` 至少要提供一个，两者都为空时返回 `400`。

---

## 处理审批

当 Claude Code hook 正在等待审批时：

```http
POST /api/v1/approvals/{approvalId}/resolve
Content-Type: application/json

{ "decision": "approved" }
```

`decision` 可为 `approved` / `denied`（也接受 `approve` / `allow` / `deny` / `reject`）。响应：

```json
{
  "ok": true,
  "id": "019a...",
  "status": "approved",
  "decision": "approved"
}
```

`status` 是审批当前的真实状态：`pending` / `approved` / `denied` / `expired`。对**已处理或已过期**的审批再次调用不会报错，也不会重复生效：返回 `200`，`status` 保持当前状态（已过期的返回 `"expired"`）。「已过期」不是「已拒绝」，两者状态不同。

错误：

- `400`：decision 非法
- `403`：只读模式已开启。HTTP 审批与界面内的审批共用同一道只读守卫，响应体与 IPC 一致（`{"ok":false,"message":"只读模式已开启，审批操作已禁用"}`)
- `404`：审批 ID 不存在（从未创建或已被清理）；已过期的审批**不**返回 404

审批等待最长 55 秒；超时后 hook 会回退到 Claude Code 自己的权限流程。审批到期未决时，桌面 UI 显示「已过期」。

---

## 切换小组件 / 控制台

用于 Stream Deck、快捷键或本地硬件按钮：

```http
POST /api/v1/ui/dashboard
POST /api/v1/ui/widget
POST /api/v1/ui/dock/left
POST /api/v1/ui/dock/right
POST /api/v1/ui/dock/top
```

`dock/*` 会让悬浮小组件停靠到指定边并收起；`left/right` 为竖向贴边，`top` 为横向顶栏。

响应：

```json
{ "ok": true, "target": "dashboard" }
```

无鉴权、仅本机回环地址可用。

---

## Claude Code Hooks

安装器会写入以下脚本：

```sh
#!/bin/sh
curl -sS --max-time 55 -X POST \
  -H 'Content-Type: application/json' \
  --data-binary @- \
  'http://127.0.0.1:47823/hooks/claude' 2>/dev/null
exit 0
```

把 Claude Code hook 的 `command` 指向该脚本即可。手写配置示例：

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "\"/Users/me/.agentdeck/bin/agentdeck-hook\"",
            "timeout": 60,
            "statusMessage": "AgentDeck 同步中"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit",
        "hooks": [
          {
            "type": "command",
            "command": "\"/Users/me/.agentdeck/bin/agentdeck-hook\"",
            "timeout": 60
          }
        ]
      }
    ]
  }
}
```

网关可识别的 hook 事件（一键安装器只合并其中 10 类，不含 `PermissionRequest` 和 `PreCompact`）：

`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Notification`、`Stop`、`SubagentStop`、`StopFailure`、`SessionEnd`、`PreCompact`。

当 `approvalMode=ask` 且工具属于 `Bash`、`Write`、`Edit`、`MultiEdit`、`NotebookEdit`、`WebFetch` 时，`PreToolUse` 会创建审批并阻塞；决定通过 `hookSpecificOutput` 回传：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "permissionDecisionReason": "AgentDeck 已批准"
  }
}
```

其它事件返回 `204`（空响应），不干扰 Claude Code 原有流程。

安装器写入的 `PreToolUse` matcher 是 `Bash|Write|Edit|MultiEdit|NotebookEdit`，不含 `WebFetch`；要让 `WebFetch` 也进入审批，需要手写 hook 并把它加进 matcher。

### Windows 手动接入

当前版本不自动安装 Windows hooks。可在 PowerShell 中转发：

```powershell
$input | curl.exe -sS --max-time 55 -X POST `
  -H "Content-Type: application/json" --data-binary "@-" `
  "http://127.0.0.1:47823/hooks/claude"
```

并相应调整 hook 命令。Windows 的路径/进程模型仍受各 Agent 自身限制。

---

## Claude Code statusLine

安装器在用户没有 statusLine 时写入：

```sh
#!/bin/sh
input=$(cat)
(printf '%s' "$input" | curl -sS --max-time 0.3 \
  -X POST -H 'Content-Type: application/json' \
  --data-binary @- 'http://127.0.0.1:47823/statusline/claude' >/dev/null 2>&1 &)
printf 'AgentDeck · 状态已同步'
```

网关会保存最近一次快照到 `~/.agentdeck/statusline/claude/<session_id>.json`，并提取：

- `cost.total_cost_usd`
- `context_window.*`（上下文占用）
- `rate_limits.five_hour` / `seven_day` / `spend_limit`（官方额度）

该数据仅对交互式 Claude Code 会话可用；`-p`/SDK 不运行 statusLine。

---

## 其它 provider 的 hooks

`POST /hooks/{provider}` 接受任意 JSON，并把它映射为通用事件/overlay。支持的 provider 路径：

`claude`、`codex`、`dsh`、`opencode`、`gemini`、`zcode`、`cursor`、`generic`。

可识别字段：

- session：`session_id` / `sessionId` / `thread-id` / `thread_id`
- event：`hook_event_name` / `event` / `type` / `notification_type`
- title：`title` / `message`
- detail：`last-assistant-message` / `last_assistant_message` / `message` / `detail`

适合把 Codex 的 `notify`、Gemini hooks 或自研 Agent 的生命周期事件转进来。

---

## 错误与限流

- 请求体上限 32 MB。
- 非法 JSON：`400`。
- 审批不存在：`404`。
- 除账号池代理外无鉴权，无速率限制；仅建议本机使用。
- CORS 未开启：浏览器页面不能跨端口直接调用；Web 预览模式通过 Vite 代理访问。

---

## 外接监视屏状态端点

在设置 → **外接监视屏** 里启用后，AgentDeck 另开一个监听 `0.0.0.0:47824`（端口可改）的端点，给局域网里的硬件屏幕轮询。它和上面的本地网关相互独立：不启用就没有这个监听，启用后也只有这一个路径。固件见 [`firmware/`](../firmware/)。

屏幕不保存固定地址：连上 WiFi 后，它向 `255.255.255.255:47824` 和所在子网的广播地址发 UDP 探测，AgentDeck 在启用状态推送、且这块屏幕已配对（或是第一块屏、或配对窗口开着、或开启了自动配对）时，向来源地址单播回应：

```text
AGD1 DISCOVER AgentDeck-699C
AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe olivers-mac
```

第四段（电脑名）可选，用来在同一局域网里有多台电脑时区分回应；老固件只读前三段，多出来的部分会被忽略。

端口 `47824` 固定用于发现，`OFFER` 里的端口才是状态端点的端口（设置里可改）。屏幕存下回应的地址和令牌后按下面的 HTTP 协议轮询；解除配对、令牌失效或电脑换了 IP，屏幕会重新发现，不需要人工改地址。

屏幕只在以下情况才会收到含有令牌的回应：

- 它已经配过对（同名屏幕有记录）：直接拿回自己那条记录的令牌；
- 还没有任何屏幕配过对：第一块屏自动配对；
- 设置里打开了「允许新屏幕自动配对」；
- 用户刚点了「开放配对 2 分钟」。

都不满足时不回应，屏幕继续显示「正在查找 AgentDeck」。这样同一局域网里放多台 AgentDeck 时，只有被点名的那台会接收新屏幕。屏幕上没有输入设备，听到多份回应时它会在自己的配网页面列出这些电脑（名字 + 地址），用手机选一台。

```http
GET /device/state
Authorization: Bearer <配对令牌>
```

- 令牌是 16 位 URL 安全字符，每块屏幕一条，在配对时生成并随发现回应交给屏幕；设置页可以看到、解除这块屏幕的配对。请求不带令牌或令牌不对（例如已被解除配对）时返回 `401` 和 `{"ok":false,"error":"invalid token"}`。
- 返回的是为小内存设备裁剪过的只读摘要。键名很短，是为了压低每次轮询的体积：

```json
{
  "rev": 492102107,
  "now": 1796709012,
  "tz": 480,
  "cfg": { "pages": ["overview", "progress", "balance"], "interval": 5, "pinned": null },
  "summary": {
    "working": 2, "approval": 1, "waiting": 0, "error": 0, "paused": 1,
    "progress": 33, "tokensText": "2.3M", "costText": "$5.29"
  },
  "agents": [
    { "n": "多语言文档站", "p": "agentdeck", "s": "working", "t": "写入 12 条风控规则", "g": 60, "sub": false }
  ],
  "quota": [
    { "l": "Claude Code", "v": "60%", "u": 60.0, "r": 1795408780000, "level": 0,
      "v2": "4%", "u2": 4.0, "r2": 1796000000000, "level2": 2 },
    { "l": "DeepSeek · 主账号", "v": "¥12.50", "u": null, "r": null, "level": 1 }
  ],
  "approvals": [
    { "t": "Bash", "p": "docs-site", "c": "rm -rf .next/cache && pnpm build", "a": 1795407820, "r": "high" }
  ],
  "weather": { "c": "上海", "t": 24, "w": 3 }
}
```

| 字段 | 含义 |
| --- | --- |
| `rev` | 显示配置（页面、顺序、停留时长、固定页）的哈希。它变了，说明屏幕该按新配置重新开始轮播 |
| `now`、`tz` | AgentDeck 所在机器的 Unix 秒时间，以及相对 UTC 的分钟偏移（含夏令时） |
| `cfg.pages`、`cfg.interval`、`cfg.pinned`、`cfg.skipEmpty` | 轮播的页面及其顺序、每一屏停留的秒数（长列表会自动分屏）、固定显示的页面（`null` 表示不固定；固定页必须出现在 `cfg.pages` 里，关闭的页面不会被固定显示）、是否跳过没有数据的页面 |
| `summary` | 各状态的未结束会话数、todo 完成度百分比，以及 token 和成本的缩写文本 |
| `agents[]` | 未结束的会话，最多 8 条。`n` 名称（24 字内）、`p` 项目（24 字内）、`s` 状态、`t` 当前任务（48 字内，取进行中的 todo，没有则取最近一条活动）、`g` 进度百分比、`sub` 是否子智能体。父会话在列表里时，它的子智能体不单列 |
| `quota[]` | 余额和额度窗口，最紧急的在前，最多 12 条（按行计，不是按窗口）。`l` 标签、`v` 数值文本（百分比窗口是**剩余**百分比，例如 `1%`；余额是金额文本）、`u` 剩余百分比（能画进度条时才有，否则为 `null`；与 `v` 的百分比一致）、`r` 重置时间（毫秒时间戳，未知为 `null`）、`level` 告警级别（0 正常、1 偏低、2 将尽，按已用份额 85%/95% 推导）。同一订阅同时有 5 小时和本周窗口时**合并为一行**：`l` 是账号或 provider 名称、不带窗口后缀，`v/u/r/level` 是 5 小时（主）窗口，可选的 `v2`、`u2`、`r2`、`level2` 是本周（次）窗口，`v2/u2` 同样是**剩余**份额，`r2` 是本周重置时间（未知时整个字段不出现）；排序按两个窗口中更紧急的一个 `level`。只有一种窗口时仍是单独一行，`l` 带 `· 5 小时` / `· 本周` 后缀，且不出现 `v2/u2/r2/level2` 字段 |
| `approvals[]` | 待审批的请求，风险高的在前，最多 3 条。`t` 工具（16 字内）、`p` 项目（16 字内）、`c` 命令（80 字内，压成一行）、`a` 到达时间（Unix 秒）、`r` 风险 |
| `weather` | 可选，当前天气。没配置城市或还没有缓存到读数时整个字段不出现（不是 `null`）。`c` 城市显示名（UTF-8，24 字内）、`t` 当前气温 °C（四舍五入后的 i16）、`w` WMO 天气代码（u8） |

天气来自 [Open-Meteo](https://open-meteo.com/)（先按城市名地理编码，再读当前气温和天气代码），不需要 API Key；Open-Meteo 查不到的县/镇名会用 [Photon](https://photon.komoot.io/)（Komoot 的 OpenStreetMap 地理编码服务）再查一次坐标（例如 `武义`）。在设置 → **外接监视屏** 的「天气城市」里填城市名（例如 `上海`、`武义`）后才会显示；留空则不请求、帧里也没有 `weather` 字段。城市名只保存在本机 `settings.json` 的 `display` 配置里，不参与 GitHub 同步；查询天气时会把城市名发给这两个公共服务。读数缓存 10 分钟，之后由后台任务刷新；网络失败时最多每 2 分钟重试一次，失败期间帧里没有 `weather` 字段，但其余字段照常返回——轮询本身不做网络请求，也不会因为天气接口失败而失败。

配置随每一帧下发，所以在设置页保存之后，屏幕在下一次轮询时就按新配置显示，不需要重新配对。

> 这个端点对局域网开放，返回会话名称、项目、当前任务、余额和待审批命令的摘要，只在可信的网络里启用。配对令牌保存在 `settings.json`，会随无鉴权的 `GET /api/v1/state` 返回；发现协议也会把令牌交给发问的屏幕，同网段设备可以用同一协议拿到，所以不要把本地网关暴露给不可信的本机进程，也不要在不可信的网络上启用。

---

## 最小 Python 示例

```python
import requests, time

BASE = "http://127.0.0.1:47823"

def report(session, status, title, todos=None, result=None):
    requests.post(f"{BASE}/api/v1/events", json={
        "provider": "generic",
        "sessionId": session,
        "status": status,
        "title": title,
        "project": "my-agent",
        "cwd": "/Users/me/projects/my-agent",
        "todos": todos or [],
        "lastResult": result,
    }, timeout=3)

report("job-1", "working", "开始分析日志")
time.sleep(2)
report("job-1", "idle", "分析完成", result="发现 3 个异常，已生成报告")
```

---

## 版本与兼容性

当前 API 版本为 v1（`/api/v1/*`）。**API v1 自 1.0.0 起冻结：1.x 内只做向后兼容的增量**（新增字段、新增端点、新增枚举值），不删除已有字段、不改变已有字段的含义与类型；不兼容变更会引入 `/api/v2`，v1 至少保留一个 minor 版本。

客户端请按「忽略未知字段、容忍未知枚举值」实现，不要对 `GET /api/v1/state` 做严格的结构校验；字段定义始终以 `src-tauri/src/model.rs` 为准。

---

## 账号池本地代理

AgentDeck 在同一个本地网关暴露三个账号池代理。客户端只拿到设置页里显示的**代理 Key**（放在 `x-api-key` 或 `Authorization: Bearer`），代理在请求边界选择账号，把真实 API Key 注入发往上游的请求；真实 Key 不会出现在任何响应里。

| 账号池 | 本地 Base URL | 上游 | 注入上游的鉴权 |
| --- | --- | --- | --- |
| ZCode | `http://127.0.0.1:47823/zcode-pool` | BigModel `https://open.bigmodel.cn/api/anthropic` 或 Z.ai `https://api.z.ai/api/anthropic` | `Authorization: Bearer <Key>` |
| DeepSeek | `http://127.0.0.1:47823/deepseek-pool` | 账号的 `baseUrl`，默认 `https://api.deepseek.com` | `Authorization: Bearer <Key>` |
| Kimi / MiniMax / OpenAI / Claude | `http://127.0.0.1:47823/provider-pool/{provider}` | 账号的 `baseUrl`，默认依次为 `https://api.moonshot.cn/v1`、`https://api.minimax.chat/v1`、`https://api.openai.com/v1`、`https://api.anthropic.com` | OpenAI 兼容：`Authorization: Bearer <Key>`；Claude：`x-api-key` + `anthropic-version: 2023-06-01` |

路径会原样接在上游地址后面，所以把客户端的 Base URL 指向上表地址即可，例如：

```text
POST /zcode-pool/v1/messages                  → https://open.bigmodel.cn/api/anthropic/v1/messages
POST /deepseek-pool/chat/completions          → https://api.deepseek.com/chat/completions
POST /provider-pool/openai/chat/completions   → https://api.openai.com/v1/chat/completions
```

共同行为：

- 代理 Key 不正确返回 `401`；账号池未启用返回 `503`；`{provider}` 不是 `kimi` / `minimax` / `openai` / `claude` 时返回 `404`。
- 上游返回 `400` / `404` / `422` 时原样转给客户端，不换 Key，便于定位请求本身的问题。
- 其他失败会让该 Key 进入冷却并尝试下一个账号：`401/402/403` 冷却 60 分钟，`429` 冷却 60 秒，其余 30 秒。流式响应一旦开始输出就不会再换号。
- 启动时或距离上次请求超过 5 分钟，代理会重新评估最佳账号，而不是继续粘在上一个账号。
- 余额/额度每 60 秒刷新一次：ZCode 走 BigModel 官方额度接口，DeepSeek 请求 `GET /user/balance`，Kimi 请求 `GET /users/me/balance`；其余 Provider 没有余额接口。

ZCode 账号池的特例：

- 代理会在账号池中选择一个可用的 Coding Plan 账号，支持 `smart` / `sticky` / `drain` 三种策略（见 README）。
- 全部账号都不可用时：只剩短暂冷却（限流、上游抖动）就返回 `503`，交给 ZCode 自己的重试接上；`1113`（无可用 Coding Plan 包）、额度用尽、订阅到期这类等不出结果的，直接返回不可重试的 `400`，并在响应里列出每个账号的原因和恢复时间。`1113` 的冷却持续 30 分钟，换 Key 或在设置里「刷新额度」可立即解除。

账号池的只读状态包含在 `GET /api/v1/state` 的 `zcodePool`、`deepseekPool`、`providerPools` 字段中：账号条目只有 `hasKey`，不含真实 API Key；但 `proxyKey`（代理 Key）是明文返回的。这个接口没有鉴权，请不要把网关暴露给不可信的本机进程。
