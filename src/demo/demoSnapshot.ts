import type {
  Agent,
  Approval,
  DashboardSnapshot,
  DeckEvent,
  Integration
} from "../types";

const NOW = Date.now();

const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const later = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const todo = (id: string, text: string, status: "pending" | "in_progress" | "completed") => ({
  id,
  text,
  status
});

const agents: Agent[] = [
  {
    id: "claude:7f3a91c2",
    provider: "claude",
    sessionId: "7f3a91c2-8b44-4d2f-9a10-95e2b3c41d77",
    parentId: null,
    isSubagent: false,
    name: "支付网关重构",
    status: "working",
    activity: "正在修改 src/webhooks/stripe.ts",
    project: "payment-service",
    projectPath: "/Users/demo/Dev/payment-service",
    model: "Claude Opus 4.5",
    startedAt: ago(74),
    updatedAt: ago(0.3),
    tokens: { input: 148_320, output: 34_210, cached: 612_480, total: 795_010 },
    context: { usedPct: 63, usedTokens: 126_000, window: 200_000 },
    costUsd: 2.84,
    quota: [
      { id: "5h", label: "5 小时窗口", usedPct: 38, resetsAt: later(96), detail: "1h 36m 后重置", kind: "session" },
      { id: "7d", label: "本周额度", usedPct: 21, resetsAt: later(4_320), detail: "周日 00:00 重置", kind: "weekly" }
    ],
    todos: [
      todo("t1", "梳理 Stripe webhook 失败路径", "completed"),
      todo("t2", "为 event_id 增加幂等去重", "completed"),
      todo("t3", "重试队列补偿逻辑", "completed"),
      todo("t4", "补充 webhook 签名校验", "completed"),
      todo("t5", "补齐 integration tests", "completed"),
      todo("t6", "修复并发写入竞争", "in_progress"),
      todo("t7", "更新 API 文档与迁移说明", "pending"),
      todo("t8", "本地回归 + 生成变更摘要", "pending")
    ],
    progressPct: 68,
    toolCalls: 47,
    lastTool: "Edit",
    lastResult: null,
    pid: 88412,
    source: "demo",
    capabilities: { stop: true, approve: true, openFolder: true, resume: true, message: true, focus: true },
    muted: false,
    error: null,
    transcriptPath: "~/.claude/projects/-Users-oliver-Dev-payment-service/7f3a91c2.jsonl",
    resumeCommand: "claude --resume 7f3a91c2-8b44-4d2f-9a10-95e2b3c41d77"
  },
  {
    id: "claude:c48d02af",
    provider: "claude",
    sessionId: "c48d02af-52d1-4c88-b7e4-0d8f6a1e2331",
    parentId: null,
    isSubagent: false,
    name: "多语言文档站",
    status: "approval",
    activity: "等待审批：执行构建与缓存清理",
    project: "docs-site",
    projectPath: "/Users/demo/Dev/docs-site",
    model: "Claude Sonnet 4.6",
    startedAt: ago(18),
    updatedAt: ago(1.2),
    tokens: { input: 61_420, output: 12_880, cached: 188_200, total: 262_500 },
    context: { usedPct: 41, usedTokens: 82_000, window: 200_000 },
    costUsd: 0.74,
    quota: [
      { id: "5h", label: "5 小时窗口", usedPct: 38, resetsAt: later(96), detail: "与同账号会话共享", kind: "session" },
      { id: "7d", label: "本周额度", usedPct: 21, resetsAt: later(4_320), detail: "周日 00:00 重置", kind: "weekly" }
    ],
    todos: [
      todo("t1", "抽取文案为 i18n key", "completed"),
      todo("t2", "补充 en / ja 翻译文件", "completed"),
      todo("t3", "迁移旧版 href 链接", "completed"),
      todo("t4", "构建并验证生产产物", "in_progress"),
      todo("t5", "更新部署文档", "pending")
    ],
    progressPct: 55,
    toolCalls: 21,
    lastTool: "Bash",
    lastResult: null,
    pid: 88507,
    source: "demo",
    capabilities: { stop: true, approve: true, openFolder: true, resume: true, message: true, focus: true },
    muted: false,
    error: null,
    transcriptPath: "~/.claude/projects/-Users-oliver-Dev-docs-site/c48d02af.jsonl",
    resumeCommand: "claude --resume c48d02af-52d1-4c88-b7e4-0d8f6a1e2331"
  },
  {
    id: "codex:0b93f1de",
    provider: "codex",
    sessionId: "rollout-2026-11-29T14-51-08-0b93f1de",
    parentId: null,
    isSubagent: false,
    name: "API 契约测试",
    status: "working",
    activity: "运行 pytest tests/contracts -q",
    project: "billing-api",
    projectPath: "/Users/demo/Dev/billing-api",
    model: "GPT-5.2-Codex",
    startedAt: ago(35),
    updatedAt: ago(0.6),
    tokens: { input: 64_800, output: 17_200, cached: 96_000, total: 178_000 },
    context: { usedPct: 52, usedTokens: 136_000, window: 256_000 },
    costUsd: 1.12,
    quota: [
      { id: "5h", label: "5 小时窗口", usedPct: 62, resetsAt: later(142), detail: "主要限流窗口", kind: "session" },
      { id: "7d", label: "本周额度", usedPct: 33, resetsAt: later(6_180), detail: "周额度", kind: "weekly" }
    ],
    todos: [
      todo("t1", "读取 OpenAPI 快照与旧版本 diff", "completed"),
      todo("t2", "生成契约测试骨架", "completed"),
      todo("t3", "覆盖 402 / 409 分支", "completed"),
      todo("t4", "修复 3 个失败断言", "in_progress"),
      todo("t5", "更新 CI workflow", "pending"),
      todo("t6", "输出变更报告", "pending")
    ],
    progressPct: 58,
    toolCalls: 33,
    lastTool: "shell",
    lastResult: null,
    pid: 88631,
    source: "demo",
    capabilities: { stop: true, approve: false, openFolder: true, resume: true, message: false, focus: true },
    muted: false,
    error: null,
    transcriptPath: "~/.codex/sessions/2026/11/29/rollout-2026-11-29T14-51-08-0b93f1de.jsonl",
    resumeCommand: "codex resume 0b93f1de-4aa1-4c6f-9e2b-8cd0e1f7a223"
  },
  {
    id: "dsh:ses_8e21a4",
    provider: "dsh",
    sessionId: "ses_8e21a4c7d3",
    parentId: null,
    isSubagent: false,
    name: "AgentDeck 采集内核",
    status: "working",
    activity: "实现 Hook 事件解析与统一状态机",
    project: "agentdeck",
    projectPath: "/Users/demo/Desktop/agentdeck",
    model: "DeepSeek-V4",
    startedAt: ago(122),
    updatedAt: ago(0.8),
    tokens: { input: 71_400, output: 18_900, cached: 242_000, total: 332_300 },
    context: { usedPct: 47, usedTokens: 90_000, window: 192_000 },
    costUsd: null,
    quota: [
      { id: "plan", label: "套餐周额度", usedPct: 26, resetsAt: later(5_940), detail: "订阅内用量", kind: "weekly" },
      { id: "dsh-balance", label: "账户余额", usedPct: 0, detail: "¥231.72", kind: "balance" }
    ],
    todos: [
      todo("t1", "定义统一 Agent / Event 模型", "completed"),
      todo("t2", "Claude Code 适配器", "completed"),
      todo("t3", "Codex rollout 增量解析", "in_progress"),
      todo("t4", "本地 Hook HTTP 服务", "in_progress"),
      todo("t5", "前端实时订阅与演示数据", "pending")
    ],
    progressPct: 50,
    toolCalls: 28,
    lastTool: "apply_patch",
    lastResult: null,
    pid: 88702,
    source: "demo",
    capabilities: { stop: true, approve: false, openFolder: true, resume: true, message: true, focus: true },
    muted: false,
    error: null,
    transcriptPath: "~/.dsh/sessions/ses_8e21a4c7d3",
    resumeCommand: "dsh resume ses_8e21a4c7d3"
  },
  {
    id: "opencode:ses_42f8c1",
    provider: "opencode",
    sessionId: "ses_42f8c1b9",
    parentId: null,
    isSubagent: false,
    name: "数据库迁移收尾",
    status: "idle",
    activity: "已完成 · 等待下一条指令",
    project: "core-db",
    projectPath: "/Users/demo/Dev/core-db",
    model: "Qwen3.5-Coder",
    startedAt: ago(196),
    updatedAt: ago(24),
    tokens: { input: 42_100, output: 9_720, cached: 71_400, total: 123_220 },
    context: { usedPct: 28, usedTokens: 35_840, window: 128_000 },
    costUsd: 0.34,
    quota: [],
    todos: [
      todo("t1", "备份当前 schema", "completed"),
      todo("t2", "生成 migration_0042.sql", "completed"),
      todo("t3", "本地执行并校验", "completed"),
      todo("t4", "回滚演练", "completed"),
      todo("t5", "更新 changelog", "completed")
    ],
    progressPct: 100,
    toolCalls: 19,
    lastTool: "bash",
    lastResult: "迁移完成：12 个测试通过，0 个错误。已生成 migration_0042.sql 并完成回滚演练。",
    pid: null,
    source: "demo",
    capabilities: { stop: false, approve: false, openFolder: true, resume: true, message: true, focus: false },
    muted: false,
    error: null,
    transcriptPath: "~/.local/share/opencode/storage/session/proj_core-db/ses_42f8c1b9.json",
    resumeCommand: "opencode --session ses_42f8c1b9"
  },
  {
    id: "zcode:sess_9a44e2",
    provider: "zcode",
    sessionId: "sess_9a44e2f0c1",
    parentId: null,
    isSubagent: false,
    name: "风控规则回归",
    status: "approval",
    activity: "等待审批：写入 12 条风控规则",
    project: "risk-engine",
    projectPath: "/Users/demo/Dev/risk-engine",
    model: "GLM-5.4",
    startedAt: ago(47),
    updatedAt: ago(2.1),
    tokens: { input: 103_600, output: 21_400, cached: 310_000, total: 435_000 },
    context: { usedPct: 71, usedTokens: 142_000, window: 200_000 },
    costUsd: null,
    quota: [
      { id: "zcode-plan-ent", label: "GLM-5.4 · 日额度", usedPct: 25, detail: "剩余 225万 / 300万", kind: "credits" }
    ],
    todos: [
      todo("t1", "拉取近 90 天误杀样本", "completed"),
      todo("t2", "重算规则命中率", "completed"),
      todo("t3", "更新 12 条阈值规则", "completed"),
      todo("t4", "准备灰度回滚脚本", "in_progress"),
      todo("t5", "与线上基线对比", "pending"),
      todo("t6", "生成评审报告", "pending"),
      todo("t7", "提交审批工单", "pending")
    ],
    progressPct: 64,
    toolCalls: 25,
    lastTool: "write_file",
    lastResult: null,
    pid: 66120,
    source: "demo",
    capabilities: { stop: true, approve: true, openFolder: true, resume: true, message: false, focus: true },
    muted: false,
    error: null,
    transcriptPath: "~/.zcode/cli/rollout/sess_9a44e2f0c1.jsonl",
    resumeCommand: "zcode --resume sess_9a44e2f0c1"
  },
  {
    id: "gemini:9e0c27b5",
    provider: "gemini",
    sessionId: "9e0c27b5-3a1d-4f2b-8c6e-61a0b3d92f44",
    parentId: null,
    isSubagent: false,
    name: "版本发布说明",
    status: "error",
    activity: "429 RESOURCE_EXHAUSTED · 配额耗尽",
    project: "release-tools",
    projectPath: "/Users/demo/Dev/release-tools",
    model: "Gemini 3.1 Pro",
    startedAt: ago(11),
    updatedAt: ago(4.6),
    tokens: { input: 24_100, output: 4_800, cached: 12_000, total: 40_900 },
    context: { usedPct: 16, usedTokens: 166_000, window: 1_000_000 },
    costUsd: null,
    quota: [
      { id: "rpm", label: "每分钟请求", usedPct: 100, resetsAt: later(17), detail: "配额耗尽", kind: "session" }
    ],
    todos: [
      todo("t1", "收集本周合并的 PR", "completed"),
      todo("t2", "按模块归类变更", "completed"),
      todo("t3", "生成面向客户的摘要", "in_progress"),
      todo("t4", "校对中英文版本", "pending")
    ],
    progressPct: 45,
    toolCalls: 9,
    lastTool: "generate_content",
    lastResult: null,
    pid: null,
    source: "demo",
    capabilities: { stop: false, approve: false, openFolder: true, resume: true, message: false, focus: false },
    muted: false,
    error: "429 RESOURCE_EXHAUSTED — 模型每分钟请求配额已耗尽，预计 17 分钟后恢复。",
    transcriptPath: "~/.gemini/tmp/release-tools/chats/session-2026-11-29T15-15-9e0c27b5.jsonl",
    resumeCommand: "gemini --resume 9e0c27b5-3a1d-4f2b-8c6e-61a0b3d92f44"
  },
  {
    id: "claude:sub:code-reviewer",
    provider: "claude",
    sessionId: "agent-code-reviewer-91c4",
    name: "并发边界审查",
    status: "working",
    activity: "正在审查幂等锁的并发窗口与回滚路径",
    project: "payment-service",
    projectPath: "/Users/demo/Dev/payment-service",
    model: "Claude Sonnet 4.6",
    startedAt: ago(12),
    updatedAt: ago(0.2),
    tokens: { input: 18_400, output: 3_100, cached: 42_000, total: 63_500 },
    context: { usedPct: 24, usedTokens: 48_000, window: 200_000 },
    costUsd: 0.21,
    quota: [],
    todos: [
      todo("s1", "检查幂等键生成与 TTL", "completed"),
      todo("s2", "复核并发写入回滚", "in_progress"),
      todo("s3", "给出评审结论", "pending")
    ],
    progressPct: 0,
    toolCalls: 9,
    lastTool: "Read",
    lastResult: null,
    pid: null,
    source: "demo",
    capabilities: { stop: false, approve: true, openFolder: true, resume: false, message: false, focus: false },
    muted: false,
    error: null,
    transcriptPath: "~/.claude/projects/-Users-oliver-Dev-payment-service/7f3a91c2/subagents/agent-code-reviewer.jsonl",
    resumeCommand: null,
    parentId: "claude:7f3a91c2",
    isSubagent: true
  },
  {
    id: "claude:sub:test-runner",
    provider: "claude",
    sessionId: "agent-test-runner-5b21",
    name: "集成测试执行",
    status: "idle",
    activity: "已完成 · 等待父会话读取结果",
    project: "payment-service",
    projectPath: "/Users/demo/Dev/payment-service",
    model: "Claude Haiku 4.5",
    startedAt: ago(26),
    updatedAt: ago(3),
    tokens: { input: 9_200, output: 1_400, cached: 18_000, total: 28_600 },
    context: { usedPct: 12, usedTokens: 24_000, window: 200_000 },
    costUsd: 0.04,
    quota: [],
    todos: [
      todo("r1", "运行 payment-service 全部测试", "completed"),
      todo("r2", "复跑失败的并发用例", "completed"),
      todo("r3", "汇总测试报告", "completed")
    ],
    progressPct: 0,
    toolCalls: 14,
    lastTool: "Bash",
    lastResult: "26 个集成测试全部通过，0 个失败；并发用例重复运行 5 次均稳定。",
    pid: null,
    source: "demo",
    capabilities: { stop: false, approve: false, openFolder: true, resume: false, message: false, focus: false },
    muted: false,
    error: null,
    transcriptPath: "~/.claude/projects/-Users-oliver-Dev-payment-service/7f3a91c2/subagents/agent-test-runner.jsonl",
    resumeCommand: null,
    parentId: "claude:7f3a91c2",
    isSubagent: true
  },
  {
    id: "dsh:sub:adapter-parser",
    provider: "dsh",
    sessionId: "subagent-4c7e2a",
    name: "Codex rollout 解析",
    status: "working",
    activity: "补全 rate_limits 字段的容错测试",
    project: "agentdeck",
    projectPath: "/Users/demo/Desktop/agentdeck",
    model: "deepseek-flash",
    startedAt: ago(9),
    updatedAt: ago(0.4),
    tokens: { input: 12_100, output: 4_200, cached: 66_000, total: 82_300 },
    context: { usedPct: 18, usedTokens: 34_000, window: 192_000 },
    costUsd: null,
    quota: [],
    todos: [
      todo("a1", "定位 token_count 字段", "completed"),
      todo("a2", "补异常样本测试", "in_progress")
    ],
    progressPct: 0,
    toolCalls: 7,
    lastTool: "apply_patch",
    lastResult: null,
    pid: null,
    source: "demo",
    capabilities: { stop: false, approve: false, openFolder: true, resume: false, message: false, focus: false },
    muted: false,
    error: null,
    transcriptPath: "~/.dsh/sessions/session-8e21a4c7d3/subagents/subagent-4c7e2a",
    resumeCommand: null,
    parentId: "dsh:ses_8e21a4",
    isSubagent: true
  }
];

// Keep progress consistent with the task checklist shown in the UI.
for (const agent of agents) {
  if (agent.todos.length > 0) {
    const completed = agent.todos.filter((todo) => todo.status === "completed").length;
    agent.progressPct = Math.round((completed / agent.todos.length) * 100);
  }
}

const approvals: Approval[] = [
  {
    id: "ap_7d21",
    agentId: "claude:c48d02af",
    provider: "claude",
    sessionId: "c48d02af-52d1-4c88-b7e4-0d8f6a1e2331",
    tool: "Bash",
    command: "rm -rf .next/cache && pnpm build:i18n",
    reason: "该命令会清理本地构建缓存，并重新生成 24 个 i18n 构建产物。",
    risk: "high",
    cwd: "/Users/demo/Dev/docs-site",
    createdAt: ago(1.2),
    expiresAt: later(4),
    status: "pending"
  },
  {
    id: "ap_9c08",
    agentId: "zcode:sess_9a44e2",
    provider: "zcode",
    sessionId: "sess_9a44e2f0c1",
    tool: "write_file",
    command: "config/limits.yaml · 12 条规则变更",
    reason: "将 12 条风控阈值写入生产配置目录，涉及 3 个高风险规则。",
    risk: "medium",
    cwd: "/Users/demo/Dev/risk-engine",
    createdAt: ago(2.1),
    expiresAt: later(6),
    status: "pending"
  }
];

const events: DeckEvent[] = [
  {
    id: "ev_01",
    agentId: "claude:7f3a91c2",
    provider: "claude",
    kind: "tool",
    title: "Edit · src/webhooks/stripe.ts",
    detail: "为事件处理增加幂等锁，+38 / −12 行",
    at: ago(0.3),
    level: "info"
  },
  {
    id: "ev_02",
    agentId: "dsh:ses_8e21a4",
    provider: "dsh",
    kind: "message",
    title: "思考：统一状态机的边界条件",
    detail: "正在推导 waiting → working 的恢复路径",
    at: ago(0.8),
    level: "info"
  },
  {
    id: "ev_03",
    agentId: "codex:0b93f1de",
    provider: "codex",
    kind: "tool",
    title: "shell · pytest tests/contracts -q",
    detail: "运行 26 个契约测试，当前进度 19/26",
    at: ago(0.6),
    level: "info"
  },
  {
    id: "ev_04",
    agentId: "claude:c48d02af",
    provider: "claude",
    kind: "approval",
    title: "请求执行 Bash 命令",
    detail: "rm -rf .next/cache && pnpm build:i18n",
    at: ago(1.2),
    level: "warn"
  },
  {
    id: "ev_05",
    agentId: "claude:7f3a91c2",
    provider: "claude",
    kind: "todo",
    title: "任务完成 · 补齐 integration tests",
    detail: "6/8 项完成，剩余并发写入与文档",
    at: ago(3.4),
    level: "success"
  },
  {
    id: "ev_06",
    agentId: "gemini:9e0c27b5",
    provider: "gemini",
    kind: "error",
    title: "429 RESOURCE_EXHAUSTED",
    detail: "模型配额耗尽，自动重试已暂停",
    at: ago(4.6),
    level: "error"
  },
  {
    id: "ev_07",
    agentId: "zcode:sess_9a44e2",
    provider: "zcode",
    kind: "approval",
    title: "请求写入 12 条风控规则",
    detail: "config/limits.yaml",
    at: ago(2.1),
    level: "warn"
  },
  {
    id: "ev_08",
    agentId: "codex:0b93f1de",
    provider: "codex",
    kind: "quota",
    title: "5 小时窗口用量 62%",
    detail: "预计 2h 22m 后重置，当前速率可支撑本会话",
    at: ago(6),
    level: "info"
  },
  {
    id: "ev_09",
    agentId: "dsh:ses_8e21a4",
    provider: "dsh",
    kind: "tool",
    title: "apply_patch · src/adapters/codex.rs",
    detail: "增量读取 rollout JSONL，+164 / −8 行",
    at: ago(8),
    level: "info"
  },
  {
    id: "ev_10",
    agentId: "opencode:ses_42f8c1",
    provider: "opencode",
    kind: "result",
    title: "会话完成 · 数据库迁移",
    detail: "12 个测试通过，0 个错误，回滚演练完成",
    at: ago(24),
    level: "success"
  },
  {
    id: "ev_11",
    agentId: "claude:7f3a91c2",
    provider: "claude",
    kind: "quota",
    title: "5 小时窗口用量 38%",
    detail: "每周额度 21%，当前消耗速率平稳",
    at: ago(27),
    level: "info"
  },
  {
    id: "ev_12",
    agentId: "zcode:sess_9a44e2",
    provider: "zcode",
    kind: "tool",
    title: "run_tests · 风控回归集",
    detail: "214 / 380 用例通过，无新增失败",
    at: ago(31),
    level: "info"
  },
  {
    id: "ev_13",
    agentId: "gemini:9e0c27b5",
    provider: "gemini",
    kind: "status",
    title: "会话启动",
    detail: "项目 release-tools · Gemini 3.1 Pro",
    at: ago(11),
    level: "info"
  },
  {
    id: "ev_14",
    agentId: "claude:c48d02af",
    provider: "claude",
    kind: "todo",
    title: "任务完成 · 迁移旧版 href 链接",
    detail: "3/5 项完成，开始构建验证",
    at: ago(13),
    level: "success"
  },
  {
    id: "ev_15",
    agentId: "codex:0b93f1de",
    provider: "codex",
    kind: "status",
    title: "会话启动",
    detail: "项目 billing-api · 模型 GPT-5.2-Codex",
    at: ago(35),
    level: "info"
  },
  {
    id: "ev_16",
    agentId: "dsh:ses_8e21a4",
    provider: "dsh",
    kind: "status",
    title: "会话启动",
    detail: "项目 agentdeck · 模型 DeepSeek-V4",
    at: ago(122),
    level: "info"
  }
];

const integrations: Integration[] = [
  {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    tagline: "Hooks + 会话 JSONL",
    description: "通过 hooks 实时接收会话、工具调用与审批请求，并增量读取 transcript 获取 token 与任务进度。",
    status: "connected",
    sessions: 2,
    events: 38,
    lastEventAt: ago(0.3),
    installable: true,
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/hooks",
    accent: "#d97757",
    note: "hooks 已安装 · 审批拦截已开启"
  },
  {
    id: "codex",
    name: "Codex CLI",
    vendor: "OpenAI",
    tagline: "rollout JSONL + notify",
    description: "尾随 ~/.codex/sessions 下的 rollout 事件，读取 token_count 与 rate_limits，展示 5 小时与周额度。",
    status: "connected",
    sessions: 1,
    events: 21,
    lastEventAt: ago(0.6),
    installable: false,
    docsUrl: "https://github.com/openai/codex",
    accent: "#10a37f",
    note: "rollout 监听中 · notify 已配置"
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    vendor: "DeepSeek",
    tagline: "会话事件桥接",
    description: "接入 DSH 的会话生命周期、工具调用与任务列表；支持通过本地控制通道发送指令。",
    status: "connected",
    sessions: 1,
    events: 17,
    lastEventAt: ago(0.8),
    installable: false,
    docsUrl: "https://deepseek.com",
    accent: "#4d8dff",
    note: "会话桥接已连接"
  },
  {
    id: "opencode",
    name: "OpenCode",
    vendor: "OpenCode",
    tagline: "本地存储 + HTTP 事件",
    description: "读取 OpenCode 会话存储，或通过本地 HTTP server 订阅事件；支持恢复与发送新的指令。",
    status: "connected",
    sessions: 1,
    events: 9,
    lastEventAt: ago(24),
    installable: false,
    docsUrl: "https://opencode.ai/docs",
    accent: "#a78bfa",
    note: "storage 监听中"
  },
  {
    id: "zcode",
    name: "ZCode",
    vendor: "Z.ai",
    tagline: "Hooks + 只读 SQLite",
    description: "从 session_runtime_presence 与 model_usage 读取权威运行状态，接入 7 类 hooks 后支持审批。",
    status: "needs_setup",
    sessions: 1,
    events: 6,
    lastEventAt: ago(2.1),
    installable: false,
    docsUrl: "https://z.ai",
    accent: "#f0b429",
    note: "已通过 SQLite 发现会话 · 安装 hooks 后可审批"
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    tagline: "Hooks + JSONL 会话",
    description: "从 ~/.gemini/tmp 读取 append-only 会话日志，结合 hooks 获取实时状态与工具事件。",
    status: "connected",
    sessions: 1,
    events: 7,
    lastEventAt: ago(4.6),
    installable: false,
    docsUrl: "https://geminicli.com/docs",
    accent: "#5e8bff",
    note: "JSONL 监听中 · 注意配额不落盘"
  },
  {
    id: "cursor",
    name: "Cursor",
    vendor: "Anysphere",
    tagline: "Hooks + transcript（实验性）",
    description: "通过 Cursor hooks 获取 conversation 与 tool 事件；IDE 内无法注入 prompt，额度仅在界面可见。",
    status: "not_installed",
    sessions: 0,
    events: 0,
    lastEventAt: null,
    installable: false,
    docsUrl: "https://cursor.com/docs",
    accent: "#e5e7eb",
    note: "未检测到 Cursor · 支持实验性 hook 接入"
  },
  {
    id: "generic",
    name: "通用 HTTP / Hook",
    vendor: "AgentDeck",
    tagline: "任何 Agent 均可接入",
    description: "向本地 127.0.0.1 服务 POST 标准化事件，即可接入自研 Agent、脚本或其它 CLI 工具。",
    status: "connected",
    sessions: 0,
    events: 0,
    lastEventAt: null,
    installable: false,
    docsUrl: "http://127.0.0.1:47823/api/health",
    accent: "#34d399",
    note: "端点已就绪 · POST /api/v1/events"
  }
];

export const demoSnapshot: DashboardSnapshot = {
  agents,
  events,
  approvals,
  integrations,
  settings: {
    port: 47823,
    approvalMode: "ask",
    notifications: true,
    completionNotifications: true,
    subagentCompletionNotifications: true,
    sound: false,
    launchAtLogin: false,
    demoMode: true,
    retentionDays: 30,
    widgetEnabled: true,
    readOnly: false,
    display: {
      enabled: false,
      port: 47824,
      devices: [],
      autoPair: false,
      pages: ["overview", "progress", "balance", "tasks", "approvals", "clock"],
      intervalSecs: 5,
      pinned: null,
      weatherCity: "",
      skipEmptyPages: false
    }
  },
  displayStatus: {
    enabled: false,
    running: false,
    port: 47824,
    lanIp: null,
    error: null,
    lastPollAt: null,
    devices: [],
    pairingOpensInSecs: null
  },
  server: {
    running: true,
    host: "127.0.0.1",
    port: 47823,
    version: "0.11.3",
    uptimeSec: 5_423
  },
  zcodePool: {
    enabled: true,
    strategy: "smart",
    proxyUrl: "http://127.0.0.1:47823/zcode-pool",
    proxyKey: "agentdeck-local-pool-demo",
    currentAccountId: "zcode-account-1",
    updatedAt: new Date().toISOString(),
    accounts: [
      {
        id: "zcode-account-1",
        label: "Max 主号",
        host: "bigmodel",
        enabled: true,
        hasKey: true,
        subscriptionExpiresAt: "2027-06-30",
        status: "ready",
        lastUsedAt: ago(0.2),
        cooldownUntil: null,
        quota: {
          fiveHourUsedPct: 32,
          fiveHourRemainingPct: 68,
          fiveHourResetsAt: later(126),
          weeklyUsedPct: 44,
          weeklyRemainingPct: 56,
          weeklyResetsAt: later(4_240),
          planLevel: "max",
          updatedAt: ago(0.2)
        },
        resetCards: {
          week: [{ recordId: 302, grantType: "PACKAGE_GIFT", expireTime: "2026-12-20 23:59:59", available: true }],
          fiveHour: [],
          error: null
        }
      },
      {
        id: "zcode-account-2",
        label: "Max 备号",
        host: "bigmodel",
        enabled: true,
        hasKey: true,
        subscriptionExpiresAt: "2027-04-18",
        status: "ready",
        lastUsedAt: ago(2.4),
        cooldownUntil: null,
        quota: {
          fiveHourUsedPct: 61,
          fiveHourRemainingPct: 39,
          fiveHourResetsAt: later(42),
          weeklyUsedPct: 28,
          weeklyRemainingPct: 72,
          weeklyResetsAt: later(6_120),
          planLevel: "max",
          updatedAt: ago(0.2)
        },
        resetCards: { week: [], fiveHour: [], error: null }
      },
      {
        id: "zcode-account-3",
        label: "Max 三号",
        host: "bigmodel",
        enabled: true,
        hasKey: true,
        subscriptionExpiresAt: "2026-12-22",
        status: "exhausted",
        lastUsedAt: ago(5.8),
        cooldownUntil: null,
        quota: {
          fiveHourUsedPct: 100,
          fiveHourRemainingPct: 0,
          fiveHourResetsAt: later(18),
          weeklyUsedPct: 73,
          weeklyRemainingPct: 27,
          weeklyResetsAt: later(3_660),
          planLevel: "max",
          updatedAt: ago(0.2)
        },
        resetCards: {
          week: [],
          fiveHour: [{ recordId: 401, grantType: "ACTIVITY", expireTime: "2026-12-10 12:00:00", available: true }],
          error: null
        }
      }
    ]
  },
  deepseekPool: {
    enabled: true,
    strategy: "smart",
    proxyUrl: "http://127.0.0.1:47823/deepseek-pool",
    proxyKey: "agentdeck-deepseek-demo",
    currentAccountId: "deepseek-account-1",
    updatedAt: new Date().toISOString(),
    accounts: [
      {
        id: "deepseek-account-1",
        label: "DeepSeek 主号",
        enabled: true,
        hasKey: true,
        baseUrl: "https://api.deepseek.com",
        lowBalanceThreshold: 20,
        status: "ready",
        current: true,
        available: true,
        balances: [{ currency: "CNY", total: 416.88, granted: 0, toppedUp: 416.88 }],
        error: null,
        updatedAt: ago(0.2),
        lastUsedAt: ago(0.1)
      },
      {
        id: "deepseek-account-2",
        label: "DeepSeek 备号",
        enabled: true,
        hasKey: true,
        baseUrl: "https://api.deepseek.com",
        lowBalanceThreshold: 20,
        status: "low",
        current: false,
        available: true,
        balances: [{ currency: "CNY", total: 12.4, granted: 0, toppedUp: 12.4 }],
        error: null,
        updatedAt: ago(0.3),
        lastUsedAt: null
      }
    ]
  },
  providerPools: {
    updatedAt: new Date().toISOString(),
    providers: [
      { provider: "kimi", title: "Kimi / Moonshot", protocol: "openai", supportsBalance: true, enabled: false, strategy: "smart", proxyUrl: "http://127.0.0.1:47823/provider-pool/kimi", proxyKey: "demo-kimi", currentAccountId: null, accounts: [] },
      { provider: "minimax", title: "MiniMax", protocol: "openai", supportsBalance: false, enabled: false, strategy: "smart", proxyUrl: "http://127.0.0.1:47823/provider-pool/minimax", proxyKey: "demo-minimax", currentAccountId: null, accounts: [] },
      { provider: "openai", title: "OpenAI / GPT", protocol: "openai", supportsBalance: false, enabled: false, strategy: "smart", proxyUrl: "http://127.0.0.1:47823/provider-pool/openai", proxyKey: "demo-openai", currentAccountId: null, accounts: [] },
      { provider: "claude", title: "Anthropic / Claude", protocol: "anthropic", supportsBalance: false, enabled: false, strategy: "smart", proxyUrl: "http://127.0.0.1:47823/provider-pool/claude", proxyKey: "demo-claude", currentAccountId: null, accounts: [] }
    ]
  },
  sync: {
    authenticated: false,
    login: null,
    gistId: null,
    hasKey: false,
    status: "signed_out",
    error: null,
    device: null,
    lastSync: null,
    autoSync: false
  },
  updatedAt: new Date().toISOString(),
  demo: true
};
