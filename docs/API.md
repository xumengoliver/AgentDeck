# AgentDeck 本地 HTTP API

AgentDeck 桌面 App 启动时会在 `127.0.0.1:47823`（可在设置中修改端口）启动一个本地网关，用于：

- 接收通用 Agent 上报的事件；
- 接收 Claude Code hooks / statusLine 的转发；
- 让外部脚本查询统一状态、处理审批。

> 网关只绑定回环地址，没有鉴权。不要把它暴露到局域网或公网，也不要在共享机器上允许不可信用户访问。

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
  "version": "0.10.0",
  "running": true,
  "port": 47823,
  "approvalsPending": 0,
  "agents": 3,
  "uptimeSec": 342
}
```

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
      "resumeCommand": null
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
    "sound": false,
    "launchAtLogin": false,
    "demoMode": false,
    "retentionDays": 30
  },
  "server": {
    "running": true,
    "host": "127.0.0.1",
    "port": 47823,
    "version": "0.10.0",
    "uptimeSec": 342
  },
  "updatedAt": "2026-11-29T08:00:03.000Z",
  "demo": false
}
```

字段定义以 `src-tauri/src/model.rs` 为准。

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

响应：

```json
{
  "ok": true,
  "id": "generic:build-42",
  "provider": "generic"
}
```

同一 `provider + sessionId` 的后续事件会更新同一 Agent。

---

## 处理审批

当 Claude Code hook 正在等待审批时：

```http
POST /api/v1/approvals/{approvalId}/resolve
Content-Type: application/json

{ "decision": "approved" }
```

`decision` 可为 `approved` / `denied`（也接受 `allow` / `deny`）。响应：

```json
{
  "ok": true,
  "id": "019a...",
  "status": "approved",
  "decision": "approved"
}
```

错误：

- `400`：decision 非法
- `404`：审批不存在或已过期

审批等待最长 55 秒；超时后 hook 会回退到 Claude Code 自己的权限流程。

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

支持的 hook 事件：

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

- 请求体上限 12 MB。
- 非法 JSON：`400`。
- 审批不存在：`404`。
- 无鉴权、无速率限制；仅建议本机使用。
- CORS 未开启：浏览器页面不能跨端口直接调用；Web 预览模式通过 Vite 代理访问。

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

## 版本

当前 API 版本为 v1（`/api/v1/*`）。后续若发生不兼容变更，会引入 `/api/v2`，旧的 v1 至少保留一个 minor 版本。

---

## ZCode 账号池本地代理

AgentDeck 在同一个本地网关暴露一个仅供 ZCode 自定义供应商使用的 Anthropic Messages 兼容端点：

```text
POST http://127.0.0.1:47823/zcode-pool/v1/messages
x-api-key: <AgentDeck 设置页中的代理 API Key>
```

代理会在账号池中选择一个可用 Coding Plan 账号，并将真实 API Key 注入上游的 BigModel Anthropic 端点。真实 Key 不会出现在响应中。

账号池的只读状态包含在 `GET /api/v1/state` 的 `zcodePool` 字段中（不包含 API Key）。
