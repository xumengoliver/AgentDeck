# 多账号能力兼容性

ZCode 账号池不是「给任意 Agent 加一个账号列表」就能复刻的。要做到 **无感切换 + 余额/重置时间展示**，同时满足三个条件：

1. 服务商提供可读取的订阅额度 / 用量接口；
2. Agent 支持自定义 API Base URL 或等价的账号配置；
3. 不靠改写 OAuth 凭据、不要求用户反复登录。

ZCode 恰好三条都满足：BigModel Coding Plan 有官方 quota 接口，ZCode 有自定义供应商，API Key 可以独立创建。因此 v0.1.5 起，ZCode 账号池能显示 5h/周余额并自动换号。

## 当前矩阵

| Agent | 多账号现状 | 能否复用 ZCode 方案 | 结论 |
| --- | --- | --- | --- |
| **ZCode** | 自定义供应商 + Coding Plan API Key | ✅ 官方额度接口 + 本地代理 | 已实现 |
| **OpenCode** | 官方 `/connect` 支持同一 provider 添加多个账号，可在账号列表激活/重命名/删除（[文档](https://opencode.ai/docs/cli/providers/)） | ⚠️ 部分：账号切换是官方能力，但各 provider 没有统一额度接口 | 可做「账号管理/手动切换」，自动按额度切号需逐 provider 适配 |
| **Claude Code** | 通过 `CLAUDE_CONFIG_DIR` 隔离账号配置；社区工具用独立目录管理多账号（[示例](https://pypi.org/project/multi-claude-cli/)） | ⚠️ 仅 API Key：可用 `ANTHROPIC_BASE_URL` + 本地代理；订阅 OAuth 不能透明代理，且没有 5h/周额度官方接口 | 可做「启动配置切换」，不是无感换号 |
| **Codex CLI** | 通过 `CODEX_HOME` 隔离 `auth.json`；社区用 profile 切换（[示例](https://pypi.org/project/mcdx/)） | ⚠️ 仅 API Key：可配置 OpenAI-compatible provider；ChatGPT 订阅额度只在本地 rollout 中，无官方切号 API | 可做 profile 管理，需重启进程 |
| **DSH** | 核心是单账号 token；第三方插件生态已有账号池（如 [dsh-providers-hub](https://www.dshplugin.store/plugin/MaoYouShiJie/dsh-providers-hub)） | ⚠️ 不应由 AgentDeck 劫持 token；应复用/对接插件能力 | 需单独设计，优先级低 |
| **Gemini CLI / Cursor** | 依赖 Google/IDE 登录或内置订阅 | ❌ 无稳定的自定义账号池接口 | 不建议做 |

## 为什么没有直接给其他 Agent 加

- **订阅 OAuth 不是 API Key**：自动复制、替换 OAuth token 容易触发风控，也可能违反服务条款。
- **没有额度数据**：Claude Code / Codex 的订阅额度不是公开 API；强行切换只能等 429，无法提前展示余额和重置时间。
- **切换粒度不同**：OpenCode 是「provider 内账号」，Claude Code/Codex 是「进程级配置目录」；把它们统一成 ZCode 那种「请求边界换号」会误导用户。

## 建议的下一步

按「用户真正拥有的账号类型」选一个方向，不并行铺开：

- **A. OpenCode 账号管理器**（推荐先做）：读取/展示 OpenCode 已连接账号，提供手动激活、重命名、删除；不做虚假的额度自动切换。
- **B. Claude Code / Codex profile 管理器**：每个账号一个配置目录，AgentDeck 负责列出、启动和切换；明确提示需要新进程，不能中途换号。
- **C. API Key 通用池**：只针对愿意使用 API Key 的 Claude/OpenAI-compatible 端点，复用本地代理；没有订阅余额时只显示冷却和 429 状态，不冒充 5h/周额度。

需要确认：你实际用的是哪几个 Agent、每个账号是 **订阅登录** 还是 **API Key**、是否接受「新进程生效」而不是完全无感。确认后再按对应协议实现，避免做一个看起来支持、实际不可用的账号池。
