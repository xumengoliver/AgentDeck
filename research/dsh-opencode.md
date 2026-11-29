# DSH × OpenCode 本地可观测性与控制接口调研

> **调研目标**：为「跨平台多 Agent 监控桌面应用」摸清 DeepSeek Harness（DSH，本机运行中）与 OpenCode（本机未安装，基于官方文档 + 官方仓库源码）的本地可观测面与控制面。
>
> **调研时间**：2026-11-29（Asia/Shanghai）
> **方法**：① 本机真实数据只读检查（`~/.dsh`、进程、端口、锁文件）；② 读取 DSH 安装包内 `app.asar/dsh` 的官方文档、包 README、TypeScript 源码与生成清单；③ 官方文档/官方仓库源码核对 OpenCode。两路交叉验证。
> **隐私**：本文所有示例均做了字段级脱敏（提示词/回复/任务文本替换为 `…`），不含用户原文；账号凭据、密钥一律不落文。
> **结论先行**：**DSH 没有对外的公开 HTTP API，但有一个"内部 `/api` Typert RPC + 内置插件/事件总线"（最可靠的是写一个 DSH 插件桥）；OpenCode 有完整的官方 OpenAPI/SSE 接口与本地 SQLite，直接对接 HTTP 即可。**

---

## 0. 结论速览

| 维度 | DeepSeek Harness（0.2.2-rc.5 Desktop） | OpenCode（当前版本线；本机未装） |
|---|---|---|
| 官方实时事件 | ✅ 有，但**仅进程内**：Cordis Event Bus（`session/event`、`agent/status`、`job/*`…） | ✅ 有，**HTTP SSE**：`GET /api/event`（v1 为 `GET /event`） |
| 对外 HTTP API | ⚠️ 内部 `/api` Typert RPC（`POST /api/<ns>/<method>`、WS `/api/remote.mux`），需浏览器 cookie（launch token 换签），非公开稳定契约 | ✅ 官方 OpenAPI 3.1（195 operations / 560 schemas），本地 server 默认可连 |
| 本地数据 | `~/.dsh/sessions/**/session.v4.jsonl.zstd`（append-only 事件流）+ `~/.dsh/storages/session_projcache/sessions/<id>.json`（秒级投影快照，**最适合轮询**） | `~/.local/share/opencode/opencode.db`（SQLite：session/message/part/todo…）；旧版为 `storage/` JSON 树 |
| 运行态判定 / PID | 进程级：`ps`/`lsof`；会话级：`session.lock` 的 `flock(2)` 持有者 = 写会话的 DSH Host PID；投影 `turnBoundary.openTurnStartSeq != null` = turn 打开 | 进程级：state 目录 `service*.json` 内 `{url,pid,version,password}`；接口级：`GET /api/info` 返回 `pid`；`GET /api/session/active` = 正在跑 |
| 配额/额度 | 账户钱包余额（CNY/USD，normal + bonus），需登录态；**无 per-session 金额**，只有 token 计量 | `Session.Info.cost`（USD）+ tokens；`GET /api/experimental/usage/limits`（Go 滚动/周/月额度 + Console budgets）；`opencode stats --json` |
| 控制（prompt/abort/审批） | 插件内可直接调 Agent/Approval 服务；内部 RPC 有 `session.prompt/cancel/updateQueue`；ACP 可对**新进程**做 prompt/cancel | HTTP：`/api/session/{id}/prompt`、`/interrupt`、`/permission/{requestID}/reply`；ACP（`opencode acp`） |
| 最佳方案 | **DSH 插件桥**（Host 内订阅事件 → 本地 SSE/JSON 文件），文件 tail 作为兜底；内部 HTTP 不建议依赖 | **官方 HTTP/SSE**（发现 → 认证 → 订阅），SQLite 只读兜底 |
| 主要风险 | 内部 API 无版本承诺；插件在 Host 进程内崩溃会影响主程序；会话日志为 zstd 多帧，tail 需按帧解码 | V1 与当前版本 API 不兼容（`/event` vs `/api/event`）；默认开启密码鉴权；SQLite WAL 必须只读打开 |

**一句话选型**：监控端为每个工具实现一个 Adapter：OpenCode 用「官方 HTTP/SSE Adapter」，DSH 用「DSH 插件桥 Adapter（没有插件时降级为文件 Adapter）」，二者归一化成同一份事件/状态模型。

---

## 1. 环境与验证对象

| 项目 | 值（本机实测） |
|---|---|
| OS | macOS（arm64 / darwin） |
| DSH 应用 | `/Applications/DeepSeek Harness.app`，Electron 包装；Desktop 版本 `0.2.2-rc.5`（`~/.dsh/dsh-runtimes/dsh-primary-runtime/runtime.json` 的 `desktopVersion`） |
| DSH CLI 包 | `@deepseek-ai/dsh@0.2.2-rc.5`，安装目录 `$DSH_INSTALL_DIR` = `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`（asar 内虚拟路径，需用 DSH 文件读取/Electron Node 访问） |
| DSH Profile | `desktop`（`$DSH_PROFILE_DIR` = `/Users/me/.dsh/profiles/desktop`），bundles = `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` |
| DSH Home | `/Users/me/.dsh` |
| DSH GUI | `http://127.0.0.1:56703`（`DSH_WEB_URL`，进程 PID 75739 监听；带浏览器鉴权） |
| 运行进程 | Electron main `DeepSeek Harness`（PID 75723）+ Node 模式 Host `.../dsh-desktop-host/lib/index.js`（PID 75739，持有会话写锁与 HTTP 端口） |
| OpenCode | **本机未安装**：`which opencode` → exit 127；`~/.local/share/opencode`、`~/.config/opencode`、`~/.local/state/opencode` 均不存在 |

> DSH 是"当前运行环境本身"，因此本文对 DSH 的很多结论来自**运行中的真实数据**（当前会话即证据）；OpenCode 结论来自官方文档与官方仓库源码，**均标注未本机实测**，落地前需做一次真机验证清单（见 §8.D）。

---

## 2. DSH 篇

### 2.1 数据目录结构（`~/.dsh`，实测）

```
~/.dsh/
├── .credentials.yaml            # 凭据存储（含 client-connection/browser-session 签名密钥、deepseek-account 登录凭据；切勿外传）
├── AGENTS.md                    # 全局规则
├── sessions/                    # 会话日志（durable source of truth）
│   └── --<normalized-cwd>--/    # 按 cwd 归一化命名的项目目录（中文会转义为 ~XX 形式）
│       └── <session-id>/        # session id 目录（根会话常带 session- 前缀，子代理为裸 UUID）
│           ├── session.v4.jsonl.zstd   # 当前格式：zstd 多帧的 JSONL 事件流
│           └── session.lock            # 0 字节，flock(2) 跨进程写锁
├── storages/
│   ├── workspace.json           # 工作区表 + 会话归属 + 归档/pin（见下方样例）
│   └── session_projcache/
│       └── sessions/<session-id>.json  # 每个会话一份**投影缓存**（实时状态快照，秒级更新）
├── profiles/desktop/            # profile：package.json(bundles) + cordis.yml + cordis.patch.yml
├── dsh-runtimes/dsh-primary-runtime/runtime.json  # 运行时版本清单（desktopVersion/node/python/pnpm 等）
├── attachments/  cache/  llm-deepseek/  office-kit/
```

**没有 SQLite、没有会话索引数据库**：DSH 的会话元数据 = 日志首行 header + `workspace.json` + 投影缓存；这决定了文件集成必须"目录扫描 + header 轻读"。

`workspace.json` 真实样例（字段级，脱敏）：

```json
{
  "unit": { "name": "workspace", "version": 2 },
  "global": {
    "initialized": true,
    "defaultWorkspaceId": "df8b…",
    "workspaceIds": ["fc4e…", "63d2…", "…"],
    "archivedSessionIds": ["session-9019…", "…"],
    "pinnedSessionIds": []
  },
  "tables": {
    "workspaces": {
      "fc4e3fad-…": {
        "path": "/Users/me/Desktop/AgentsAssistant",
        "title": "AgentsAssistant",
        "sessionIds": ["session-d8a592c6-…"],
        "createdAt": "2026-11-29T07:24:23.898Z",
        "updatedAt": "2026-11-29T07:24:23.949Z"
      }
    }
  }
}
```

> 用途：**项目路径 ↔ 会话**的权威映射；`archivedSessionIds`/`pinnedSessionIds` 直接映射 UI 过滤。

### 2.2 会话日志：`session.v4.jsonl.zstd` 事件流

- 物理格式：Zstandard **多帧**拼接（每次 flush 一帧），解压后为每行一个 JSON 的 JSONL；每行=1 个 durable 事件。
- 首行是会话 header（不是事件）：

```json
{"type":"session","version":4,"id":"d2e79273-…","createdAt":1795937315515,
 "cwd":"/Users/me/Desktop/AgentsAssistant","parentSession":"session-d8a592c6-…",
 "isSeeded":false,"origin":"subagent","delegationDepth":1,"agentPreset":"standard"}
```

- 事件 envelope：`type` / `seq`（会话内单调递增，从 0 开始）/ `time`（Unix ms）/ `data`；surface 事件还带 `surfaceOp`（`append` 或 `replace{startSeq,endSeq}`）与 `sourceEventSeqs`（压缩替换用）。
- **拒绝谣言式解析**：目录名只是目录名；真正的会话 id 以 header 为准（子代理为裸 UUID，普通会话常为 `session-<uuid>`）。

**DSH durable 事件目录**（来源：`app.asar/dsh/node_modules/@deepseek-ai/dsh/docs/persistence-catalog.md`；本机 46 个会话日志聚合验证）：

| 事件 | 监控用途 | 关键字段（实测/文档） |
|---|---|---|
| `session`（header 行） | 会话身份 | `id,version,createdAt,cwd,parentSession,isSeeded,origin,delegationDepth,agentPreset` |
| `turn/start` / `turn/end` | 轮次边界 / 运行态 | `turn`；`turn/end.reason` = `completed \| aborted \| blocked \| error{error,code} \| max-tokens \| interrupted \| forked`（`TurnEndReasonMap`） |
| `step/start` / `step/end` | 步进进度 | `turn,step` |
| `assistant/message` | 模型回复 + token | `message{role,content,source{provider,model},id}`、`usage{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens}`、`stream[]`（体积大，监控忽略） |
| `assistant/attempt` | 失败/被重试的调用 | 同上有 `usage`，无 surface message |
| `tool/call` | 工具调用开始 | `turn,step,callId,name,arguments`（JSON 字符串） |
| `tool/result` | 工具结果/错误 | `toolCallId`、`message.content[*].text`、`message.isError`、`meta.cwd` |
| `user/message` | 用户输入 | `content[]{type,text}`、`source{kind:'user',rpcId,clientTimeZone}`、`role,id` |
| `system/message` / `developer/message` | 系统/开发者消息 | `content`（重建历史用，监控可跳过） |
| `request/header` / `request/context` | 模型路由快照 | `header.config{provider,model,reasoningEffort,maxTokens}` + `tools[]`（**工具 schema 很大**，监控只取 config） |
| `session/title` | 标题 | `title`、`source{kind:'fallback'|'provider',model}` |
| `todo/write` | 任务清单 | `todos[]{content,status:'pending'|'in_progress'|'completed',…}` |
| `plan/mode` | plan 模式 | 计划状态 |
| `goal/change` | 长任务目标 | 目标/自动续跑状态 |
| `job/registered` / `job/settled` | 后台 job 生命周期 | `jobId,owner,kind,label,startedAt,toolCall{callId,rootCallId}`；settled 加 `finishedAt,status,cause,producerReported,detail` |
| `approval/asked` / `approval/decided` / `approval/policy` | **审批审计对**（log-only） | 配对 id；`toolName`；决策结果 |
| `user-question-reply`（attribution 事件） | 用户问答回执 | `callId`、`outcome` |
| `agent/inbox/spliced` | 队列变更（含注入消息） | `target:'next-turn'|'next-step'`、`start`、`inserted[]`（完整消息） |
| `subagent/descriptor` | 子代理身份 | `mode:'continuable'|…`、`label`、`provider`、`agentProvider/agentModel/agentReasoningEffort` |
| `subagent/catalog` / `subagent/model-selection-policy` | 子代理编制 | 目录/模型策略 |
| `team/mode` / `team/member` / `team/task` / `team/message/queued|delivered` | 多 Agent 团队 | 任务快照/成员/邮箱 |
| `workspace/changes` / `deliverables/presented` | 产物 | 交付物列表（present 工具） |
| `llm/retry` / `llm/retry-started` | 重试 | 重试时机/原因 |
| `compaction/start|prune|summary|end` | 上下文压缩 | 压缩进度（可作为"整理中"状态） |
| `sandbox/mode` / `permission/preset` / `model/selection` / `agent-preset/selected` | 策略/模型切换 | 枚举值 |
| `working-directory/change` / `schedule/change` / `feedback/*` / `command/run|done` / `hook/invoked|result` / `image/offload` / `session-log-deepseek/delivery-accepted` | 其他 | 按需订阅 |
| `agent/assistant-stream`（**非 durable**） | 实时 token 流 | 仅进程内事件，不落盘（体积原因），文件集成无法获取 |

**日志采集注意**：
1. 全文件解压成本低（本机单会话日志约 46 KB–数 MB，46 个会话合计 ~11 MB 压缩），推荐"文件变化 → 重新 `zstdcat` 全量解码 → 按 `(sessionId, seq)` 去重"，简单可靠；不必自己实现帧边界 tail。
2. 必须丢弃/截断 `assistant/message.data.stream`（逐 token 累积，占日志体积 90%+）。
3. `seq` 单调递增可做断点：只处理 `seq > lastSeq` 的行。

### 2.3 投影缓存：最适合轮询的实时状态快照

路径：`~/.dsh/storages/session_projcache/sessions/<session-id>.json`（**每会话一文件、整文件原子替换**，本机实测在事件后 ~1–6 秒内更新）。文件结构：

```jsonc
{
  "version": 7,
  "record": {
    "identity": { "formatVersion": 4, "createdAt": 1795746516874, "cwd": "…", "isSeeded": false, "inheritedEventCount": 0 },
    "rows": {
      "<rowName>": { "ver": <n>, "seq": <最近事件序号>, "val": <值> }
    }
  }
}
```

**rows 全量清单与监控语义**（本机实测 + 源码类型）：

| row | 内容 | 监控价值 |
|---|---|---|
| `turnBoundary` | `{openTurnStartSeq,lastStepStartSeq,lastStepBoundary,lastTurn}` | **运行态核心**：`openTurnStartSeq != null` = 有一个打开的 turn（正在跑/等待中） |
| `approvalState` | `{policy:'ask'|'never', turnOpen:boolean}` | 审批策略 + turn 是否打开 |
| `permissions` | `{preset,sandbox,approval,seeded}` | 当前权限档位（read-only/workspace-write/danger-full-access） |
| `modelSelection` | `{lastUsed:{provider,model,reasoningEffort}, pending}` | 当前模型/推理强度 |
| `tokenUsage` | `{totals:{uncachedInputTokens,outputTokens,cacheReadTokens,cacheWriteTokens}, last:{turn,step,buckets}}` | 会话累计/最近一步 token |
| `sessionStats` | `{turns,steps,llmMs,toolMs,ttftMs,ttftSteps,decodeMs,decodeTokens,lastTurn,openStep,pendingCalls}` | 进度、耗时、**openStep 非空=正在执行某一步**、pendingCalls=未完成工具调用 |
| `contextPressure` / `contextBreakdown` | `{surfaceTokens}` / `{systemTokens,toolsTokens,messageTokens}` | 上下文压力（接近上限=即将压缩） |
| `todos` | `[{content,status}]` | **任务/todo 进度**（可直接给 UI） |
| `plan` | `{active,wanted,running,activeAtLastHeader,entered}` | 计划模式 |
| `goal` | `{current,seenGoalIds,failure}` | 长目标/自动续跑 |
| `title` | `string \| null` | 会话标题 |
| `agentTeam` | `{id,tasks[TeamTaskSnapshot],nextTaskNumber,enabled}`；TeamTaskSnapshot=`{id,revision,subject,description,status,ownerId,ownerName,blockedBy[],writeScopes[],ready}` | **多 Agent 任务板** |
| `userQuestions` | `{inheritedEventCount,timed,questions:{active[],settled[]}}` | 待用户回答的问题（**等待用户**状态） |
| `inbox` | `{ 'next-turn': [], 'next-step': [] }` | 待投递消息（排队/被 steer 的消息，带完整 content） |
| `subagent` | `{identity:{mode,label,seq}}` | 子代理身份标签 |
| `subagentCatalog` / `subagentTiming` | 子代理清单/耗时 | 子代理树 |
| `sessionListMetadata` | `{blank,lastPromptAt}` | 空会话判定 / 最近提示时间 |
| `llmRetry` | `{}` / 重试状态 | 重试中 |
| `permission/preset` 等 | 见上 | — |

**真实样例（根会话运行中，字段级脱敏）**：

```json
{
  "turnBoundary": {"openTurnStartSeq": 5, "lastStepStartSeq": 109, "lastStepBoundary": {"kind":"start","seq":109}, "lastTurn": 1},
  "approvalState": {"policy":"never","turnOpen":true},
  "permissions": {"preset":"danger-full-access","sandbox":"danger-full-access","approval":"never","seeded":false},
  "modelSelection": {"lastUsed":{"provider":"deepseek-account","model":"deepseek-flash","reasoningEffort":"max"},"pending":null},
  "title": "…（标题略）",
  "sessionStats": {"turns":1,"steps":8,"llmMs":156690,"toolMs":72326,"ttftMs":29612,"ttftSteps":46,"decodeMs":127078,"decodeTokens":29155,"lastTurn":1,"openStep":null,"pendingCalls":{}},
  "tokenUsage": {"totals":{"uncachedInputTokens":199958,"outputTokens":29155,"cacheReadTokens":5354496,"cacheWriteTokens":0},"last":{"turn":1,"step":46,"buckets":{"uncachedInputTokens":823,"outputTokens":74,"cacheReadTokens":235136,"cacheWriteTokens":0}}},
  "inbox": {"next-turn":[], "next-step":[{"content":[{"type":"text","text":"…"}],"source":{"kind":"subagent-settled","form":"notice"},"role":"user","id":"…"}]},
  "agentTeam": {"inheritedEventCount":0,"id":"session-d8a592c6-…","tasks":[],"nextTaskNumber":1,"enabled":true}
}
```

> 注意：投影缓存是**派生数据**（可重建、可能滞后）；DSH 存储层允许派生域 `backup-and-skip` 损坏记录，因此监控应以日志为最终事实，投影缓存只做"低延迟状态快照"。读文件时按 JSON 解析失败重试一次即可。

### 2.4 DSH 可提取字段清单（结论表）

| 需求 | 单会话可提取 | 来源（优先级） |
|---|---|---|
| 状态（idle/running/等待审批/等待用户/压缩中/失败） | ✅ | 投影 `turnBoundary` + `sessionStats.openStep` + `userQuestions` + `llmRetry` + 日志 `turn/end.reason` / `approval/*` / `compaction/*`；插件事件更实时 |
| 模型 | ✅ | 投影 `modelSelection.lastUsed`；日志 `request/header.header.config`；日志 header `agentPreset` |
| token/用量 | ✅ | 日志 `assistant/message.data.usage`；投影 `tokenUsage`（累计 + 最近一步） |
| 额度（账户余额） | ✅（登录态） | `ctx.deepseekAccount.getBalance()` → `{normalWallets,bonusWallets}`，见 §2.6 |
| 任务/todo 进度 | ✅ | 投影 `todos`；日志 `todo/write` |
| 多 Agent 任务板 | ✅ | 投影 `agentTeam.tasks`；日志 `team/task` |
| 结果/交付物 | ✅ | 日志 `assistant/message`、`deliverables/presented`、`tool/result`；`present` 工具事件 |
| 项目路径 | ✅ | header `cwd`；`workspace.json` workspaces[].path；投影 `identity.cwd` |
| 工具调用 | ✅ | 日志 `tool/call`/`tool/result`（含 `isError`、`meta.cwd`、`job/*` 关联 `callId`） |
| 错误 | ✅ | `turn/end.reason{kind:'error',error}`、`tool/result.isError`、`assistant/attempt`、`llm/retry*`、插件 `agent/request-error` 瀑布 |
| 审批/提问 | ✅（durable 审计对） | `approval/asked`→`approval/decided`；投影 `userQuestions.active`；插件可挂 answerer |
| 子代理树 | ✅ | 各会话 header `parentSession/delegationDepth/origin`；投影 `subagent.identity`；`subagent/descriptor` |
| 运行 PID | ⚠️ 数据里没有 | OS：`ps` / `lsof`（见 §2.5） |

### 2.5 运行中判定与 PID（可靠做法）

**进程级（谁在跑）**：

```bash
ps -Ao pid,ppid,comm,args | grep -E 'DeepSeek Harness' | grep -v grep
# 实测：Electron main (PID 75723) + Node-mode Host (PID 75739，参数含 dsh-desktop-host/lib/index.js)
lsof -nP -iTCP -sTCP:LISTEN | grep -E 'DeepSeek|node'   # 56703 = GUI；55038/19876/19877 是其他工具
```

**会话级（哪个会话在跑）**——两层证据：

1. **写锁**（最权威的"已加载/活写者"）：`session.lock` 是 0 字节文件，JSONL 持久化后端用**非阻塞 `flock(2)`** 抢占写所有权（见 `dsh-session-persistence-jsonl/README.md` "One live writer per session"）。任何进程都能用 `lsof` 看到持有者 PID：

```bash
lsof -n ~/.dsh/sessions/*/*/session.lock
# 实测输出（节选）：DeepSeek 75739 me 29w REG … session.lock
```

> 未持有锁的会话 = 冷会话（不在内存）；持有锁 = 已被 Host 加载（可能 idle）。
2. **turn/step 边界（是否正在执行）**：
   - 投影 `turnBoundary.openTurnStartSeq != null` → 有一个打开 turn（正在跑或等待审批/回答）；
   - 投影 `sessionStats.openStep != null` → 当前正在某一步；
   - `sessionStats.openStep == null && openTurnStartSeq != null` → 处于步间/等待（例如等待审批或等待 steer）；
   - 日志最后一条 `turn/start` 无对应 `turn/end` 也是打开 turn，但**崩溃残留**时同样成立；正常恢复时 agent-loop 会补 `turn/end{reason:'interrupted'}`，因此要配合 mtime/锁判断。
3. **新鲜度**：`session_projcache` 与日志文件的 mtime 在活跃时秒级变化；静默 > N 分钟视为 idle。

**插件内（最准确）**：`ctx.get('agents').list()` → 每个 Agent 有 `{id, status:'idle'|'running', inbox:{nextTurn[],nextStep[]}, header, session}`；`agent/status` 事件（`{agent,status}`）在每次翻转时 emit。文档明确：`running` 从唤醒输入开始、直到 driver 排空/关闭 turn。

### 2.6 额度与用量

- **会话级用量**：DSH 记录 token（input/output/cacheRead/cacheWrite），**不记录美元金额**。位置：日志 `assistant/message.data.usage` 与投影 `tokenUsage.totals`。上下文压力见 `contextPressure.surfaceTokens`。
- **账户余额/额度**：来自 DeepSeek Platform 账户服务（`@deepseek-ai/dsh-deepseek-account`）：
  - Host 服务：`ctx.deepseekAccount.getBalance(clientMetadata)` / `getProfile()` / `getState()` / `getNotifications...`；Remote 命名空间 `account`（`getBalance` 等，客户端可经内部 RPC 调用）。
  - 类型：`AccountDetails.balance = {status:'ready', value: AccountWallet[], bonusWallets: AccountWallet[]} | {status:'failed'}`；`AccountWallet = {currency:'CNY'|'USD', balance:string(十进制字符串)}`。
  - 数据源：Platform `GET /api/v0/users/get_user_summary`（`normal_wallets`/`bonus_wallets`），凭据在 `~/.dsh/.credentials.yaml`（登录态）。
- 结论：**应用能做到"账户余额 + 每会话 token 用量"；做"每会话先后余额差"需要监控端自己采样余额并做差**（注意并发会话共享账户，差值会混叠）。

### 2.7 DSH 官方接口（四条，按推荐度排序）

#### A. 插件 / Cordis 事件总线（推荐，唯一"既实时又可控"的进程内方案）

DSH Desktop Host 本身就是一个 Cordis 容器（`~/.dsh/profiles/desktop/package.json` 挂 `dsh-base` + `dsh-web-app`）。第三方插件（bundle）安装进 profile 后运行在 **Host 进程内**，可直接：

- 订阅事件：`ctx.on('session/event', ({session,event}) => …)`、`ctx.on('agent/status', …)`、`ctx.on('job/registered'/'job/settled', …)`、`ctx.on('approval/asked'…)` 等（durable 与 live 事件均在 Cordis Event Bus 上；`agent/assistant-stream` 是唯一不落盘的实时 token 流）。
- 读取服务：`ctx.get('agents')`（roster/status/inbox）、`ctx.get('jobs')`、`ctx.get('sessions')`、`ctx.sessionProjections`（按会话的投影单元，`stateOf`/`view`）、`ctx.get('deepseekAccount')`、`ctx.get('approval')`、`ctx.get('userQuestions')`。
- **提供本地接口**：`ctx.webServer.register({ kind:'exact', path:'/agent-monitor/events', handler })` 返回 SSE；或 `register` 一个 JSON 快照路由。关键事实：Connection 只为 `/api` 和 `/connect` 做鉴权（`dsh-client-connection/src/index.ts` 的 `apply()`），**其他插件路由默认不做鉴权**——所以本地监控端点应显式只绑 loopback 或自行校验 `ctx.connection.requestRejection(req)`。
- 可选：`ctx.connection.authenticatedUrl(baseUrl)` 生成带 launch token 的 GUI URL；`ctx.connection.createPeer({principal})` 创建独立 Peer。

插件骨架（最小示例，`bundle` 形态；详见技能 `dsh-doc` 的 `references/host-plugin.md` / `plugin-development.md`）：

```js
// index.js —— Host 侧监控桥（示意）
export const inject = ['agents', 'sessions', 'webServer', 'sessionProjections']
export function apply(ctx) {
  const clients = new Set()
  const send = (obj) => { const line = `data: ${JSON.stringify(obj)}\n\n`; for (const res of clients) res.write(line) }

  ctx.on('session/event', ({ session, event }) => {
    if (event.type === 'assistant/message') {
      const { usage } = event.data
      send({ kind: 'usage', sessionId: session.id, seq: event.seq, usage })
    } else if (event.type === 'turn/start' || event.type === 'turn/end') {
      send({ kind: 'turn', sessionId: session.id, seq: event.seq, type: event.type, reason: event.data?.reason })
    } else if (event.type === 'tool/call' || event.type === 'tool/result') {
      send({ kind: 'tool', sessionId: session.id, seq: event.seq, type: event.type,
             callId: event.data?.callId ?? event.data?.message?.toolCallId,
             name: event.data?.name, isError: event.data?.message?.isError })
    }
  })
  ctx.on('agent/status', ({ agent, status }) =>
    send({ kind: 'agent', sessionId: agent.id, status, queued: agent.inbox.nextTurn.length + agent.inbox.nextStep.length }))

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/agent-monitor/events', handler: (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.write('retry: 2000\n\n')
    clients.add(res)
    req.on('close', () => clients.delete(res))
  } }), 'agent-monitor: sse')
}
```

> 文档依据：`dsh/docs/subsystems/web-server.md`（`WebRoute.handler` 独占总响应生命周期，可挂 SSE）、`dsh-client-connection/README.md`（只有 `/api` 与浏览器鉴权由 Connection 拥有）、`dsh/docs/agent-lifecycle.md`（`agent/status`、`session/event` 分工）。

#### B. 文件 tail / 轮询（兜底，跨版本最稳）

- 会话日志：解码 `session.v4.jsonl.zstd`（zstd 多帧；`zstdcat`/`zstd -d` 支持拼接帧），按 `seq` 增量。
- 投影缓存：轮询 `session_projcache/sessions/*.json`（1–2 s 一次足够，总大小 < 1 MB）。
- 锁 + 进程：`lsof` 判断活跃与 PID。
- 工作区：`workspace.json` 映射项目。
- 优点：无需改 DSH、天然只读；缺点：无实时 token 流、`agent/status` 不可得（只能推断）、有秒级延迟。

#### C. 内部 HTTP `/api`（Typert RPC；不建议作为长期依赖）

实测 `http://127.0.0.1:56703/` 返回：

```
HTTP/1.1 401 Unauthorized
cache-control: no-store
content-type: text/plain; charset=utf-8

dsh web authentication required; reopen the URL printed by dsh web.
```

机制（源码 `dsh-client-connection/src/browser-auth.ts` + `src/index.ts`）：

- 服务端为每进程生成 **launch token**；浏览器访问 `GET /?token=<launchToken>` 会换签 cookie（303 → `./`）；`GET /connect?token=…&interactions=none|answer` 可换取**独立 API operator** 的签名 cookie（302 → `./api/remote.mux`），`answer` 表示该 operator 可参与审批/提问应答。
- `/api` 前缀的所有请求走 Connection 鉴权后进入 Typert Gateway：`POST /api/<namespace>/<method>`，body `{"args": {...}}`（严格 schema 校验）；流式方法走 WebSocket `/api/remote.mux`。
- 可用 Remote 命名空间与方法（源码实测，`dsh-api-*/src/index.ts`）：
  - `session`: `list/search/create/selectModel/modelCatalog/rename/fork/prompt/attachment/updateQueue/cancel/page/events/observeEvent/observeProjections/state/observeState/wait/follow/projections/control`（`control` 为 stream：一次完整 baseline + 每个 committed event 的投影变化，最适合监控）
  - `workspace`: `create/initializeDefault/rename/delete/insertBefore/insertSessionBefore/archiveSession/unarchiveSession/pinSession/unpinSession` + 目录选择流
  - `job`: 全局/会话 job 流 + `kill`；`schedule`: `create/list/view/edit/run/...`；`account`: `getState/getProfile/getBalance/.../watch`
  - `terminal`: 终端流（会话内 PTY）
- **为什么不去接**：launch token 在 Desktop 里只经 Electron IPC 传给渲染进程（`dsh-desktop-host/lib/index.js` 用 `ctx.connection.authenticatedUrl(...)` 后 `send({type:'ready',url})`），**不打印、不落盘**；外部程序拿不到。虽然同一用户可读 `~/.dsh/.credentials.yaml` 的 cookie 签名密钥，理论上可自签 cookie，但这属于绕过内部鉴权、随版本即碎，且会放大安全面（见 §7）。**除非**配套的 DSH 插件帮你把 `authenticatedUrl` 暴露出来，否则不要走这条路。

#### D. ACP / SDK（标准协议，但只覆盖"新起的 Agent"）

- **ACP**：`dsh --profile acp` 启动 stdio JSON-RPC 的 [Agent Client Protocol](https://agentclientprotocol.com) server。方法：`initialize`、`authenticate`、`session/new`、`session/list`、`session/resume`、`session/close`、`session/set_config_option`、`session/prompt`、`session/cancel`、`session/update`（notifications）。**优点**：标准、可持久化、可 list/resume、可 prompt/cancel；**限制**：explicitly automation-only，**不能 attach 桌面 App 正在跑的会话**，也不提供 DSH 特有展示数据（plan/todo/title/terminal 等）。适合"监控端自己拉起的新 Agent"。
- **SDK JSON-RPC**：`@deepseek-ai/dsh-sdk-jsonrpc-server` 通过 stdio 提供 SDK wire protocol；配 `dsh-sdk-app` / `sdk-minimal` profile、官方 Python SDK（`pip install deepseek-harness-sdk`，自带 dsh 运行时）。能力：`initialize`（可开 `approval/request` 服务端→客户端审批）、`session/resume`（恢复持久会话）、`session/query`（prompt，支持 `/compact`、`/permission`、`/plan`、`/goal`）、事件流与状态通知。**同样只覆盖它自己管理的进程**。
- 结论：ACP/SDK 是"控制新 Agent"的官方稳定面，不是"观察桌面现有 Agent"的面；可作为监控产品的「托管运行」模式。

### 2.8 DSH 控制能力与风险

| 能力 | 接口 | 风险/约束 |
|---|---|---|
| 发送 prompt/指令 | 内部 RPC `session.prompt`（`{sessionId, content, delivery?}`，源码见 `dsh-api-session-controller/src/index.ts`）；插件内 `agent.followup()/agent.steer()/agent.inject()`；ACP `session/prompt`；SDK `session/query` | RPC 需 cookie；插件内调用最稳。prompt 是"入队"语义：返回 ≠ 完成，需等 `turn/end`/`agent/status=idle` |
| abort/中断 | 内部 RPC `session.cancel`（保留队列）；插件 `agent.cancel(cause,{keepInbox})`；ACP `session/cancel` | 竞态：cancel 与自然结束同时发生时以自己的 turn/end reason 为准；`keepInbox=false` 会丢队列 |
| 队列修改 | `session.updateQueue`；插件 `agent.inbox` | 只对尚未 claim 的输入有效 |
| 审批应答 | 插件注册 `approval/request` answerer（waterfall，返回 `allowed-once`/`rejected`/`cancelled`/`unavailable`）；API operator `interactions=answer` 可代答 | 服务端 `never` 策略会在 waterfall 之前直接拒绝，插件无法绕过；失败必须 fail-closed |
| 用户提问应答 | 插件注册 `user-questions/request` answerer（返回 `AskUserQuestionAnswer`） | 同上；需处理超时/取消 |
| 模型/预设切换 | `session.selectModel`、RPC `modelCatalog`；插件 `ctx.agentDefaultModel` / `agent.model` | 影响下一次请求，非当前请求 |
| 恢复/重开 | 内部 RPC `session.list/state/events`（冷读不激活 Agent）；`session.follow`/`control` 流；`agent.resume()`（Host 服务）；ACP `session/resume` | 冷读会激活/占用写句柄；API 的 `session` lookup 会自动 resume 普通会话，但对子代理会以 `session/agent-busy` 拒绝 |
| 审批策略/沙箱 | `permission/preset`、`sandbox/mode` 事件；插件 `ctx.get('permissionPresets')` | 改策略属于高风险动作，需用户显式确认 |

---

## 3. OpenCode 篇（本机未安装；官方文档 + 官方仓库源码）

### 3.1 本机状态证据

```bash
$ which opencode            # → 无输出，exit 127
$ ls ~/.local/share/opencode ~/.config/opencode ~/.local/state/opencode
# → 均不存在
```
因此本节所有"实测样例"均来自官方文档/官方源码/第三方对真实 `opencode.db` 的逆向观察，**未在本机运行验证**。落地前按 §8.D 的清单执行。

### 3.2 版本代际（必须先判断，API 不兼容）

| 代际 | 判定 | 服务端 | 客户端/接口 |
|---|---|---|---|
| **V1（经典）** | `opencode --version` < 1.18.29 或使用 `opencode serve` 经典 REST | `opencode serve`，默认 `127.0.0.1:4096`；`--hostname/--port/--cors/--mdns`；`OPENCODE_SERVER_PASSWORD` 开 HTTP Basic（用户 `opencode`，`OPENCODE_SERVER_USERNAME` 可改）；OpenAPI 在 `/doc` | `@opencode-ai/sdk`、`GET /event` SSE、`/session/:id/message|prompt_async|abort|...` |
| **当前（V2 时代，2026）** | 新版 CLI 为 Rust（`opencode` 含 `service`/`pair`/`api` 子命令） | **每用户共享后台 server**（默认 localhost，macOS/Linux/WSL 端口 `49374`，Windows `28894`；`opencode service status` 打印 URL） | `@opencode/client`、`@opencode/sdk`（可进程内嵌 server）、`GET /api/event` SSE、`/api/session/*`（195 ops 的 OpenAPI 3.1） |

> 监控产品必须做 **版本探测 + 双 Adapter**：`/api/info` 存在 → 当前版；`/global/health` 存在 → V1；否则只读 DB。V2 插件还保留 V1 兼容形态（`opencode 1.18.29` 起同一插件可同时实现 `server()` 与 `setup()`）。

### 3.3 本地数据存储

**路径（XDG）**：`packages/util/src/global-roots.ts` 实测源码：

```
data   = $XDG_DATA_HOME/opencode    # macOS: ~/.local/share/opencode
config = $XDG_CONFIG_HOME/opencode  # macOS: ~/.config/opencode
state  = $XDG_STATE_HOME/opencode   # macOS: ~/.local/state/opencode  ← 后台服务注册文件在这
cache  = $XDG_CACHE_HOME/opencode   # macOS: ~/.cache/opencode
tmp    = $TMPDIR/opencode
log    = <data>/log                 # opencode.log
```

可用 `opencode debug paths`（打印全部）或 `opencode debug paths db`（只打印 DB 路径，不启动 server）。

**当前版：SQLite `opencode.db`**（`~/.local/share/opencode/opencode.db`，WAL 模式，存在 `-wal/-shm`；支持 `OPENCODE_DB` 覆盖）。

官方迁移源码（`packages/core/src/database/migration/20260127222353_familiar_lady_ursula.ts`）的建表（节选）：

```sql
CREATE TABLE `project` (id, worktree, vcs, name, icon_url, icon_color,
                        time_created, time_updated, time_initialized, sandboxes);
CREATE TABLE `session` (id, project_id, parent_id, slug, directory, title, version,
                        share_url, summary_additions, summary_deletions, summary_files,
                        summary_diffs, revert, permission, time_created, time_updated,
                        time_compacting, time_archived);
CREATE TABLE `message` (id, session_id, time_created, time_updated, data /*JSON*/);
CREATE TABLE `part`    (id, message_id, session_id, time_created, time_updated, data /*JSON*/);
CREATE TABLE `permission` (project_id, time_created, time_updated, data);
CREATE TABLE `todo`    (session_id, content, status, priority, position,
                        time_created, time_updated, PRIMARY KEY(session_id, position));
CREATE TABLE `session_share` (session_id, id, secret, url, time_created, time_updated);
```

后续迁移追加了 session 用量列（`20260510033149_session_usage.ts`）：

```sql
ALTER TABLE `session` ADD `cost` real DEFAULT 0 NOT NULL;
ALTER TABLE `session` ADD `tokens_input` / `tokens_output` / `tokens_reasoning` /
                        `tokens_cache_read` / `tokens_cache_write` integer DEFAULT 0 NOT NULL;
```

`message.data`（JSON）真实形状（第三方对真实 DB 的观察，`skiplevel/docs/schema-notes-opencode.md`）：

```json
// user
{"role":"user","time":{"created":1780398431744},"…":"…"}
// assistant
{"role":"assistant","mode":"build","agent":"build","path":{"cwd":"…","root":"…"},
 "cost":0,"tokens":{"total":4117,"input":4096,"output":21,"reasoning":0,"cache":{"write":0,"read":0}},
 "modelID":"qwen2.5-coder:7b","providerID":"ollama",
 "time":{"created":1780398431744,"completed":1780398480810},"finish":"stop"}
```

`part.data`（JSON）：`type` ∈ `text|reasoning|tool|step-start|step-finish|patch`；tool part：

```json
{"type":"tool","tool":"read","callID":"call_…",
 "state":{"status":"completed","input":{"filePath":"…"},"output":"…","time":{"start":…,"end":…}}}
```
`state.status` ∈ `pending|running|completed|error`；错误时 `state.error` 替代 `output`。

> **只读要求**：WAL 数据库必须 `file:…?mode=ro` + `PRAGMA query_only=ON` 打开；绝不能写（会破坏 OpenCode 的并发/迁移）。

**旧版（pre-1.2）：JSON 树**，官方 V1 troubleshooting 文档已改称 `opencode.db`；旧目录结构为：

```
~/.local/share/opencode/storage/
  session/<projectID>/ses_*.json           # 会话 info
  message/<sessionID>/msg_*.json           # 消息
  part/<sessionID>/<messageID>/prt_*.json  # part
```
（另有更老的 `storage/session/info/ses_*.json` + parts inline 形态。迁移不会删除旧树；**如果 db 存在只读 db，避免重复计数**。）

**服务发现文件（关键！monitor 用它找 server）**：`<state>/service.json`（或 `service-<channel>.json`），结构见官方 Rust 源码 `packages/cli-rs/crates/local/src/registration.rs`：

```json
{"id":"…","version":"…","url":"http://127.0.0.1:49374","pid":12345,"password":"…"}
```
文件权限 0600（含私密 password）；`packages/cli-rs/crates/service/src/discover.rs`：先看 `OPENCODE_CHANNEL`，再 client 默认 channel，扫描 `paths.state` 下所有 `service*.json` 并通过 HTTP 探测可用性，优先 executable 匹配/最新。

### 3.4 HTTP / SSE 接口

**发现 → 认证 → 订阅**：

1. 找 server：读 `<state>/service*.json`（`url`/`pid`/`password`/`version`），或 `opencode service status`；也可 `lsof -nP -iTCP -sTCP:LISTEN` 兜底。
2. 认证：
   - V1：`OPENCODE_SERVER_PASSWORD` 时用 HTTP Basic（username 默认 `opencode`）；未设置时本机直连（默认无鉴权）。
   - 当前版：**默认密码保护**。`opencode pair` 打印一次性（5 分钟）链接（`http://127.0.0.1:<port>/auth/connect/<code>`），浏览器置 session cookie（30 天）；`/auth/connect/{code}` 对接受 JSON 的请求返回 **session token 当 password 用**；另可 `POST /api/pair` 生成配对码。monitor 直接用注册文件里的 password 即可（同用户可读）。
3. 订阅事件：`GET /api/event`（**SSE**，`text/event-stream`；可带 `types=` 过滤，事件为 `V2Event`，首帧无 `server.connected` 是插件视角，客户端会收到）。V1 为 `GET /event`（首事件 `server.connected`）。
4. 拉取状态：会话列表/详情、消息列表（含 parts）。

**当前版关键端点（官方 OpenAPI，`/docs/api` 与 `/docs/openapi.json`）**：

| 用途 | 端点 |
|---|---|
| 服务器信息（**含 pid**） | `GET /api/info` → `ServerInfo{version,pid,hostname,urls[],paths{tmp},capabilities}` |
| 事件流 | `GET /api/event?types=…`（SSE） |
| 会话列表 | `GET /api/session?limit/order/search/parentID/archived/directory/project/subpath/cursor` |
| 运行中会话 | `GET /api/session/active` → `{data:{ses_…:{type:"running"}}}`（缺省即 idle） |
| 会话详情（**cost/tokens/时间/模型/目录**） | `GET /api/session/{id}` → `Session.Info` |
| 消息/part | `GET /api/session/{id}/message?type=…&limit=…&cursor=…` |
| 发送 prompt（不等完成） | `POST /api/session/{id}/prompt` body `{text,files?,agents?,skills?,metadata?,delivery?,resume?,id?}`（`id` 幂等；`resume=false` 只入队不启动） |
| 中断 | `POST /api/session/{id}/interrupt?resume=true|false`（`interrupted=false` 表示没在跑） |
| 等待完成 | `POST /api/experimental/session/{id}/wait`（实验） |
| 审批列表/应答 | `GET /api/permission/request`；`GET /api/session/{id}/permission`；`POST /api/session/{id}/permission/{requestID}/reply` body `{decision:"once"|"always"|"reject", message?}` |
| 用量/额度 | `GET /api/experimental/usage/limits` |
| 统计 | `GET /api/experimental/session/stats?from&to&project&timezone&tools` |
| 日志回放/跟随 | `GET /api/experimental/session/{id}/log?after=<seq>&follow=true`（durable 事件 + live follow） |
| 其他控制 | `POST .../command`、`.../shell`、`.../compact`、`.../model`、`.../agent`、`.../fork`、`.../revert/{stage|commit}`、`.../synthetic` |

**当前版事件类型（节选，完整 80+，来自 `/api/event` 的 `types` 枚举与 OpenAPI schemas）**：

- 生命周期：`session.created`、`session.deleted`、`session.forked`、`session.archived/unarchived`、`session.renamed`、`session.moved`、`session.viewed`
- 执行：`session.execution.started|succeeded|failed|interrupted`、`session.idle`、`session.retry.scheduled`
- 步/流：`session.step.started|first-token|streamed|ended|failed`、`session.text.started|delta|ended`、`session.reasoning.*`
- 工具：`session.tool.input.started|delta|ended`、`session.tool.called|progress|success|failed`
- 用量：`session.usage.updated`（`{sessionID,cost,tokens}`，非 durable）、`session.usage.recorded`（durable，含 `source:'title'|'compaction'|'generate'`）
- 审批：`permission.asked`（`{id,sessionID,action,resources[],save[],metadata,source,message}`）、`permission.replied`
- 压缩：`session.compaction.started|delta|ended|failed`；inbox：`session.inbox.enqueued|delivered|cancelled|delivery.changed`
- 其他：`session.shell.started|ended`、`session.skill.activated`、`session.instructions.updated`、`filesystem.changed`、`worktree.updated`、`provider/model/agent/config.updated`、`pty.*`、`shell.*`、`form.*`、`experimental.job.updated`

**V1 关键端点（旧版兼容 Adapter）**：

| 用途 | 端点 |
|---|---|
| 健康 | `GET /global/health` → `{healthy,version}` |
| 全局事件 | `GET /global/event`（SSE）；`GET /event`（SSE，首帧 `server.connected`） |
| 会话 | `GET/POST /session`、`GET/PATCH/DELETE /session/:id`、`GET /session/:id/children` |
| 运行态 | `GET /session/status` → `{[sessionID]: SessionStatus}`（`idle|retry|busy`） |
| 消息 | `GET/POST /session/:id/message`、`POST /session/:id/prompt_async`（异步，204） |
| 中断 | `POST /session/:id/abort` |
| todo | `GET /session/:id/todo` → `Todo[]` |
| 审批 | `POST /session/:id/permissions/:permissionID` body `{response,remember?}` |
| 其他 | `/session/:id/*`：`fork/summarize/revert/unrevert/init/diff`；`/tui/*`（append-prompt/submit-prompt/...）；`/doc` OpenAPI |

### 3.5 OpenCode 可提取字段清单

| 需求 | 字段 | 来源 |
|---|---|---|
| 状态 | `Session.Message.Idle`、`session.idle`、`session.execution.*`、`SessionStatus(idle/retry/busy)`、`/api/session/active` | 事件 + 接口 |
| 模型 | `Session.Info.model`（providerID/modelID）、assistant message `model`、`modelID/providerID`（DB JSON） | 接口/DB |
| token | `TokenUsage.Info{input,output,reasoning,cache{read,write}}`；`session.tokens_*` 聚合列 | 接口/DB |
| 成本/额度 | `Session.Info.cost`（USD 数值）、message `cost`；`/api/experimental/usage/limits`（Go rolling/weekly/monthly `{percent,limited,resetsAt}` + `budgets[]{limit,spent,scope,per,models,vendors,...}`） | 接口 |
| 任务/todo | V1 `GET /session/:id/todo`；DB `todo` 表（content/status/priority/position）；`todo.updated` 旧事件 | 接口/DB |
| 进度 | `session.step.*`、part `step-start|step-finish`；`session.execution.*` | 事件/DB |
| 结果 | assistant message content（text/reasoning/tool parts）、`finish`（stop/length/tool-calls/error/…）、`error{type,message}` | 接口/DB |
| 项目路径 | `Session.Info.location.directory`、`session.directory`、`project.worktree` | 接口/DB |
| 工具调用 | part `type:"tool"`（`tool,callID,state.status,input,output/error,time`）；`session.tool.*` 事件 | 接口/DB/事件 |
| 错误 | `Session.StructuredError`、`session.execution.failed`、message `error`、tool `state.error` | 事件/DB |
| 审批 | `/api/permission/request`、`permission.asked/replied`、`Permission.Request`、DB `permission` 表（按 project 存规则） | 接口/DB |
| 运行 PID | `service*.json.pid`、`/api/info.pid`、`/api/session/active` | 文件/接口 |
| 子代理 | `session.parent_id` / `Session.Info.parentID`；`session.fork` | 接口/DB |

### 3.6 运行态判定与 PID

1. **服务是否在跑**：读 `<state>/service*.json`（有有效 `pid` 且 `url` 探测通）→ 在跑；`opencode service status` 打印 URL；否则 `ps aux | grep opencode`。
2. **是否有会话在跑**：
   - 当前版：`GET /api/session/active`（直接给 running 集合）；事件 `session.execution.started/interrupted/failed/succeeded` 维护状态机；
   - V1：`GET /session/status`（`busy|retry|idle`）或 `session.idle`/`session.status` 事件。
3. **PID**：注册文件与 `/api/info` 都直接给 PID（可靠，无需 os 推断）；但注意**共享后台 server 的一个 PID 服务所有客户端**，与"哪个 TUI/桌面窗口"无关（窗口不是进程边界）。

### 3.7 额度与成本

- 每会话：`Session.Info.cost`（USD 数值）+ `tokens`；每条 assistant message 也有 `cost`/`tokens`（`opencode` 自算，订阅制/本地模型时可能为 0，需要时用 models.dev 价格表折算）。
- **账户额度**：`GET /api/experimental/usage/limits`（需 Console 登录）→ `UsageLimits.Info{workspace{id,name,usageURL}, go{rolling,weekly,monthly Meter{percent,limited,resetsAt}}, budgets[]}`；无登录返回 `data:null`。
- 报表：`opencode stats --json`（本地统计，含 cost/tokens/models）。
- 结论：**OpenCode 的额度数据比 DSH 更完整**（既有金额也有 Go/Console 限额）；V1 无此端点（只有本地 cost 汇总）。

### 3.8 插件体系（可作为监控桥/扩展点）

**V1（`~/.config/opencode/plugins/`、项目 `.opencode/plugins/`、npm `plugin` 配置）**：插件是 `async (ctx) => hooks`，ctx 含 `{project, client, $, directory, worktree}`。官方列出的 hook/事件：
- 总线事件：`message.updated`、`message.part.updated|removed`、`session.created|updated|deleted|idle|error|status|compacted|diff`、`permission.asked|replied`、`todo.updated`、`file.edited|watcher.updated`、`lsp.*`、`server.connected`、`installation.updated`、`command.executed`、`shell.env`、`tui.*`
- 拦截 hook：`tool.execute.before|after`、`shell.env`、`experimental.session.compacting`，自定义 `tool`；插件内可用 `client`（SDK）主动调 API。

**当前版（V2）**：`.opencode/plugins/<id>/index.ts` 导出 `Plugin.define({id, setup(ctx)})`（可返回清理函数）；ctx 是 server client + 扩展：
- `ctx.event.subscribe({types?, signal})` → `AsyncIterable` 事件；
- 域服务 `ctx.session/agent/model/provider/command/integration/mcp/skill/storage/worktree/websearch`；
- Hooks：`ctx.session.hook("prompt"|"context"|"compaction"|"title"|"fork"|"retry"|"model.request"|"http.request"|"http.response"|"experimental.model.resolve"|…)`、`ctx.permission.hook("evaluate")`、`ctx.tool.hook("execute.before"|"execute.after")`、`ctx.shell.hook("create.before")`；
- 插件可注册 Websearch provider/命令/agent；桌面端还可提供 `gui-experimental` bundle（`GET /api/plugin/gui`）做 GUI 集成。
- 监控场景：插件桥可以直接把 `ctx.event.subscribe` 的事件推到监控端（本地 HTTP/文件），或直接向 OpenCode server 注入一个监控 UI 面板。

### 3.9 OpenCode 控制能力与风险

| 能力 | 接口 | 风险/约束 |
|---|---|---|
| 发送 prompt | `POST /api/session/{id}/prompt`（`id` 幂等、`delivery` steer/queue、`resume=false` 只入队）；V1 `/message`、`/prompt_async` | 返回=已入队；需 `session.execution.*` / `wait` 判断完成 |
| 中断 | `POST /api/session/{id}/interrupt`（`resume` 控制是否继续排队项）；V1 `/abort` | 中断是"停止当前执行"，queued 消息仍保留 |
| 审批 | `POST .../permission/{requestID}/reply {decision: once|always|reject}` | 需 requestID；`always` 会持久化规则（DB permission 表），误放行影响面大 |
| 命令/Shell | `POST .../command`、`.../shell` | shell 直接执行，风险高 |
| 压缩/回滚 | `.../compact`、`.../revert/stage|commit`、`.../fork` | revert 会改工作区（有文件快照机制），需谨慎 |
| ACP | `opencode acp`（stdio ACP agent） | 适合编辑器集成；同样不 attach 已有 server 的会话（它自己起 agent） |
| SDK 内嵌 | `OpenCode.create()`（`@opencode/sdk`，进程内嵌 server，无网络端口） | 监控端可"自带 OpenCode"，但不等于监控用户已有实例 |

---

## 4. 统一状态机映射（跨工具）

建议规范化状态（UI 主状态）：

| 统一状态 | 含义 | DSH 判定 | OpenCode 判定 |
|---|---|---|---|
| `offline` | 工具/服务不在 | 进程不存在；或所有会话锁均无 | `service*.json` 无效且探测失败 |
| `idle` | 已加载，无执行 | `openTurnStartSeq == null` 且无 openStep | `/api/session/active` 不含；`session.idle`；V1 `status=idle` |
| `starting` | 刚唤醒 | `turn/start` 已出现、`step/start` 未出现 | `session.execution.started` 但无 step |
| `thinking` | 模型推理/等待首 token | `step/start` 且无 `tool/call`；`sessionStats.openStep` | `session.step.started`、`session.step.first-token`、`text/reasoning.*` |
| `tool_running` | 工具执行 | `tool/call` 无对应 `tool/result`；或 `job/registered` 未 settled；`sessionStats.pendingCalls` 非空 | `session.tool.called`/`progress`，part `state.status=running`；`session.shell.started` |
| `waiting_approval` | 等待审批 | 日志 `approval/asked` 无 `approval/decided`（且同 turn 打开、无 pending 工具推进）；插件事件更准 | `permission.asked` 未 `permission.replied`；`/api/permission/request` 非空 |
| `waiting_user` | 等待用户回答/选择 | 投影 `userQuestions.questions.active` 非空；`agent/inbox` 有待处理问题事件 | `session.inbox.enqueued`（需人工确认的 problem）、`form.*` 事件（如使用） |
| `retrying` | 失败重试 | `llm/retry` / `llm/retry-started` | `session.retry.scheduled`；V1 `status=retry` |
| `compacting` | 上下文压缩 | `compaction/start` → `compaction/end` | `session.compaction.started/ended` |
| `completed` | 本轮成功结束 | `turn/end.reason.kind == 'completed'` | `session.execution.succeeded`；assistant `finish=stop` |
| `error` | 失败结束 | `turn/end.reason.kind=='error'`、`tool/result.isError`、`assistant/attempt` | `session.execution.failed`（含 `error{type,message,status?}`）；message `error` |
| `interrupted` | 取消/崩溃中断 | `turn/end.reason.kind=='aborted'|'interrupted'` | `session.execution.interrupted`；message `error.name=MessageAbortedError` |

**判定优先级（从高到低）**：`error/interrupted`（终态事件） > `waiting_approval`/`waiting_user` > `tool_running`（pending tool/job） > `thinking` > `starting` > `idle`。**终态事件需要带 turn/step 序号去重**，防止乱序事件把状态打回。

**心跳与超时**：
- DSH：`session/event` 的 `time` + `sessionStats` 更新 mtime；超过 90 s 无事件且 `openStep==null` → 视为 `idle`（防止丢失结束事件）。
- OpenCode：SSE 自带 `server.connected`（V1）；当前版可 30 s 发一次 `GET /api/session/active` 做对账；SSE 断开重连后必须重新拉 `/api/session` + `/api/session/active` 校正。

**跨工具统一 ID**：`{tool:'dsh'|'opencode', sessionId, parentSessionId?, cwd, title}`；事件统一 envelope 建议：

```json
{"schema":"agent-monitor/event@1","source":"dsh","sessionId":"…","seq":123,
 "ts":1795937315515,"kind":"tool","state":"tool_running",
 "model":{"provider":"deepseek-account","model":"deepseek-flash"},
 "usage":{"input":2432,"output":374,"cacheRead":9856,"cacheWrite":0},
 "tool":{"name":"bash","callId":"call_…","isError":false},
 "error":null,"cwd":"/Users/…","meta":{}}
```

---

## 5. 最佳集成方案（跨平台总建议）

### 5.1 分层架构

```
┌──────────── 监控桌面 App（Tauri/Electron） ────────────┐
│ UI（总览/会话/审批/额度）                               │
│ 统一状态机 + 本地时序库（SQLite/JSONL，可放本仓库）       │
│ Adapter 层                                              │
│  ├─ OpenCodeAdapter：HTTP/SSE（主）+ SQLite 只读（兜底） │
│  ├─ DSHPluginAdapter：本地插件桥 HTTP/SSE/JSONL（主）    │
│  └─ DSHFileAdapter：zstd 日志 tail + projcache 轮询（兜底）│
└────────────────────────────────────────────────────────┘
```

### 5.2 按优先级

1. **OpenCode → 官方 HTTP/SSE**：发现（`service*.json`/`opencode service status`）→ 认证（password）→ 订阅 `/api/event` + 轮询 `/api/session/active` + 拉 `Session.Info`。控制用 `/prompt`、`/interrupt`、`/permission/.../reply`。**版本分支**：无 `/api/info` 时降级 V1 `/event` + `/session/status` + `/session/:id/abort`。
2. **DSH → 插件桥**：发布一个 npm bundle 安装到 `~/.dsh/profiles/desktop`，Host 内订阅 `session/event`/`agent/status`/`job/*`，通过本机 SSE（`ctx.webServer.register`）或原子 JSONL 暴露；这是 DSH 唯一同时满足"实时、跨版本隔离（插件内做版本适配）、可控"的方式。**监控 App 安装时自动/半自动写入 profile 依赖与 patch**（需用户确认；DSH profile 变更即时生效，属高风险操作，应提供一键卸载）。
3. **DSH 无插件时 → 文件 Adapter**：轮询 projcache（状态）+ 增量解压日志（事件）+ `lsof session.lock`（活跃/PID）+ `workspace.json`（项目）。
4. **不建议**：直接依赖 DSH 内部 `/api`（launch token 拿不到、无契约）；直接写 OpenCode SQLite（WAL 并发写风险）。

### 5.3 "DSH 内部 API 不稳定" 的通用 hook 适配建议

- **版本闸门**：读取 `@deepseek-ai/dsh/package.json` 的 `version`、`~/.dsh/dsh-runtimes/.../runtime.json` 的 `desktopVersion`、会话 header `version`；把 `(dshVersion, sessionFormatVersion)` 作为 Adapter 能力矩阵的 key，遇到未知格式 → 只展示"文件级只读"并提示升级。
- **事件归一化**：把 `session/event` 的 `{type,seq,time,data}` 直接映射为内部 `Event`；**永不解析 `data.stream`**；对未知 `type` 走 `ignorable` 语义（DSH 文档明确未知持久事件只有 `ignorable:true` 才能重开会话，说明新增类型是常态）。
- **能力探测而非硬编码**：优先检测服务/事件是否存在（`ctx.has('agents')`、事件是否触发、HTTP 端点 404/401），插件侧用 `inject` 可选依赖；文件侧用"文件存在 + 可解压 + seq 连续"。
- **降级链**：插件桥（SSE）→ 文件（projcache+日志）→ 仅进程级（PID/端口）。每一层都保持同一内部状态机，UI 不感知。
- **写入幂等与背压**：按 `(tool,sessionId,seq)` 去重；SSE 断开期间从 `seq` 续传（DSH 日志按 seq；OpenCode 用 `/api/experimental/session/{id}/log?after=seq&follow=true` 或重拉全量）。
- **安全边界**：任何"控制"动作（prompt/审批/abort）都应二次确认 + 审计日志；DSH 的 `approval` 政策为 `never` 时不要伪造审批（服务端会先拒绝，属于无效调用）；OpenCode 的 `decision:"always"` 会写持久规则，默认只允许 `once`。

---

## 6. 风险与限制清单

1. **DSH 内部 API 无稳定契约**：`/api` + Typert Remote 是 Host↔Client 内部协议，版本升级可能改方法/参数；`launch token` 不对外暴露。→ 用插件桥，不要逆向鉴权。
2. **插件在 Host 进程内**：插件异常可能拖垮 DSH 主程序；profile 变更影响所有会话（DSH 文档明示"Live profiles apply changes immediately"）。→ 最小依赖、try/catch、可一键卸载、只读优先。
3. **DSH 日志格式代际**：本机为 `session.v4.jsonl.zstd`，历史有 v0–v3；官方文档当前写 v3（文档略滞后）。→ 以"文件中出现的最高版本"识别，未知版本降级为只读展示；不要写日志。
4. **zstd 多帧 tail**：不能假设"整文件是单帧"；简单做法是变更时整文件重解压（本机量级可接受），大文件场景用支持拼接帧的流式解码器 + `seq` 校验。
5. **OpenCode 未本机验证**：认证细节（Basic vs Bearer/session token）、当前版事件字段、`/api/session/active` 的鉴权行为需真机校验；V1 与当前版 API 完全不兼容，必须双 Adapter。
6. **OpenCode SQLite 只读**：WAL 模式下外部进程打开也要 `mode=ro`；跨版本 schema 会迁移，未知列要容忍。
7. **额度语义不同**：DSH 是"账户钱包余额 + token"；OpenCode 是"USD cost + Go/Console 限额"。两者不能直接相加；统一 UI 应分开展示并标注币种/来源。
8. **隐私**：会话日志/投影含完整用户输入输出、工具参数、文件路径、事件消息。→ 监控端只存结构化字段（状态/usage/工具名/标题），原文默认不落库；日志/DB 路径不进遥测。
9. **审批代答的安全面**：API operator `interactions=answer`/自定义 answerer 能放行工具执行；应默认只读，不允许自动审批，除非用户显式开启并限定动作白名单。
10. **多实例**：OpenCode 当前版是"每用户共享后台 server"（一个 PID 多客户端），DSH 是"每 App 一个 Host"。UI 不能假设 1 会话=1 进程。

---

## 7. 统一字段对照总表（速查）

| 字段 | DSH | OpenCode |
|---|---|---|
| sessionId | header `id`（`session-<uuid>` 或裸 UUID） | `Session.Info.id`（`ses_…`） |
| parentSessionId | header `parentSession` / 投影 `subagent` | `Session.Info.parentID` |
| cwd/项目 | header `cwd`、workspace.json | `Session.Info.location.directory`、`project.worktree` |
| title | 投影 `title` / `session/title` | `Session.Info.title` |
| 模型 | `modelSelection.lastUsed` / `request/header.config` | `Session.Info.model` / assistant `model` |
| 运行态 | `turnBoundary.openTurnStartSeq`、`openStep`、`agent/status` | `/api/session/active`、`session.execution.*`、V1 `/session/status` |
| token | `usage{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens}`、`tokenUsage.totals` | `TokenUsage.Info{input,output,reasoning,cache{read,write}}` |
| 金额/额度 | 账户钱包 `{currency,balance}`（无会话级 cost） | `Session.Info.cost`、`/api/experimental/usage/limits` |
| 任务 | 投影 `todos`、`agentTeam.tasks` | DB `todo` 表、V1 `/session/:id/todo` |
| 工具 | `tool/call`、`tool/result`、`job/*` | part `type:"tool"`、`session.tool.*` |
| 审批 | `approval/asked|decided`、投影 `approvalState` | `permission.asked/replied`、`/api/permission/request` |
| 错误 | `turn/end.reason.error`、`tool/result.isError` | `session.execution.failed`、message `error`/`StructuredError` |
| 运行 PID | `lsof session.lock` / `ps` | `service*.json.pid` / `/api/info.pid` |
| 实时性 | 插件事件（毫秒）；文件（秒级） | SSE（毫秒） |

---

## 8. 附录

### A. 本机证据路径（只读）

- `~/.dsh/sessions/**/session.v4.jsonl.zstd`（当前 format v4；zstd 多帧 JSONL）
- `~/.dsh/sessions/**/session.lock`（flock 写锁）
- `~/.dsh/storages/session_projcache/sessions/*.json`（投影缓存；`version:7`）
- `~/.dsh/storages/workspace.json`（workspace v2）
- `~/.dsh/profiles/desktop/{package.json,cordis.yml,cordis.patch.yml}`
- `~/.dsh/dsh-runtimes/dsh-primary-runtime/runtime.json`（desktopVersion 0.2.2-rc.5）
- `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/docs/`：
  - `persistence-catalog.md`、`persistence.md`、`api-gateway.md`、`agent-lifecycle.md`
  - `subsystems/web-server.md`、`subsystems/session-projection.md`、`subsystems/session-telemetry.md`、`subsystems/approval.md`、`subsystems/user-questions.md`、`subsystems/jobs.md`
  - `packages/.../README.md`（如 `dsh-acp`、`dsh-sdk-jsonrpc-server`、`dsh-client-connection`、`dsh-session-persistence-jsonl`、`dsh-deepseek-account`）
  - `dsh-api-session-controller/src/index.ts`（`@Remote` 方法签名）、`dsh-client-connection/src/browser-auth.ts`（cookie/launch token/`/connect`）

### B. 参考链接

- OpenCode 官方：<https://opencode.ai/docs/api>（OpenAPI 3.1，195 ops）、<https://opencode.ai/docs/cli/>、<https://opencode.ai/docs/cli/web/>（默认端口/配对/密码）、<https://opencode.ai/docs/cli/commands/>（`service/pair/api/serve/acp/session/stats`）、<https://opencode.ai/docs/build/sdk/>、<https://opencode.ai/docs/build/plugins/server/>（V2 hooks）、<https://opencode.ai/docs/build/client/>
- OpenCode V1 旧文档：<https://dev.opencode.ai/v1/docs/server/>（REST/SSE 全表）、<https://dev.opencode.ai/v1/docs/plugins/>（V1 hooks/事件列表）、<https://dev.opencode.ai/v1/docs/troubleshooting/>（存储路径）
- OpenCode 官方仓库源码（`github.com/anomalyco/opencode`，`dev` 分支；本次核对文件）：
  - `packages/core/src/database/migration/20260127222353_familiar_lady_ursula.ts`（SQLite 建表）
  - `packages/core/src/database/migration/20260510033149_session_usage.ts`（cost/tokens 列）
  - `packages/util/src/global-roots.ts`、`packages/util/src/global.ts`（XDG 路径）
  - `packages/cli-rs/crates/local/src/registration.rs`（`service*.json` 结构：url/pid/password）
  - `packages/cli-rs/crates/service/src/discover.rs`（服务发现）
  - `services/site/src/docs/v1/content/server.mdx`、`.../content/cli/commands.mdx`、`.../content/cli/web.mdx`、`.../content/build/plugins/server.mdx`
- 第三方对真实 `opencode.db` 的逆向说明（存储/字段语义）：<https://raw.githubusercontent.com/repowise-dev/skiplevel/refs/heads/main/docs/schema-notes-opencode.md>
- DSH 官方文档（安装包内，见 A）：ACP（`dsh-acp` README）、SDK（`dsh-sdk-jsonrpc-server` README、`docs/user/guide/python-sdk.md`）、插件开发（DSH 技能 `dsh-doc` 的 `references/plugin-development.md`/`host-plugin.md`/`practices.md`）

### C. 采集脚本片段（原型，只读）

```bash
# 1) DSH：活跃会话 + Host PID（flock 持有者）
lsof -n ~/.dsh/sessions/*/*/session.lock 2>/dev/null | awk 'NR>1{print $2, $NF}'

# 2) DSH：解码单会话日志（忽略大字段），按 seq 增量
zstdcat <session.v4.jsonl.zstd> | jq -c '
  select(.type != "assistant/message" or true)
  | {type, seq, time, data: (.data | del(.stream, .message.content, .header.tools))}' \
  | tail -n +<lastSeq+2>

# 3) DSH：投影快照（轮询）
jq -c '{title:.record.rows.title.val,
        running:(.record.rows.turnBoundary.val.openTurnStartSeq != null),
        openStep:.record.rows.sessionStats.val.openStep,
        model:.record.rows.modelSelection.val.lastUsed,
        tokens:.record.rows.tokenUsage.val.totals,
        todos:.record.rows.todos.val,
        waiting:.record.rows.userQuestions.val.questions.active}' \
  ~/.dsh/storages/session_projcache/sessions/<id>.json

# 4) OpenCode：发现 server（state 目录下注册文件；注意 0600）
jq -c '{url,pid,version}' ~/.local/state/opencode/service*.json

# 5) OpenCode：SSE 订阅（密码来自注册文件；Basic 用户 opencode）
curl -N -u "opencode:<password>" "http://127.0.0.1:49374/api/event?types=session.execution.started,session.execution.succeeded,session.execution.failed,session.tool.called,session.tool.success,session.tool.failed,permission.asked,permission.replied"

# 6) OpenCode：只读 SQLite 对账（WAL，不可写）
sqlite3 "file:$HOME/.local/share/opencode/opencode.db?mode=ro" \
  "PRAGMA query_only=ON; SELECT id,title,parent_id,directory,cost,tokens_input,tokens_output,time_updated FROM session ORDER BY time_updated DESC LIMIT 50;"
```

### D. 待真机验证清单（OpenCode 未装 + DSH 未验证项）

1. 装一次 OpenCode（当前版本线），验证：`service*.json` 是否在 `~/.local/state/opencode/`；`/api/info` 是否需要鉴权；Basic/配对 token 的实际请求头；`/api/event` 的 SSE 帧格式与事件全集；`/api/session/active` 返回结构；`/api/experimental/usage/limits` 未登录时是否 `null`。
2. DSH 插件桥 PoC：一个 bundle 订阅 `session/event` + 暴露 `/agent-monitor/events` SSE，验证 Desktop Host 是否加载、端口可达、重启后仍工作、卸载干净。
3. DSH 文件 Adapter PoC：对活跃会话验证 `zstd` 多帧增量解码 + `(sessionId,seq)` 去重 + `session.lock` 活跃判定；验证崩溃后 `turn/end{interrupted}` 补写行为。
4. DSH 额度：登录态下 `ctx.deepseekAccount.getBalance()` 的返回与 `/api/v0/users/get_user_summary` 字段一致性；多会话并发时余额差值的混叠影响。
5. 版本矩阵：OpenCode V1 vs 当前版；DSH 0.2.2-rc.5 vs 后续版本（`session.v4` → 更高版本时降级策略）。
