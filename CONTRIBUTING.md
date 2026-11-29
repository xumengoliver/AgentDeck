# 贡献指南

感谢你愿意改进 AgentDeck。这个项目优先保证「本地优先、只读发现、控制动作可解释」，提交前请先确认改动没有破坏这三条边界。

## 开发环境

| 依赖 | 版本 |
| --- | --- |
| Node.js | ≥ 22 |
| pnpm | ≥ 10 |
| Rust | ≥ 1.95（stable） |
| Tauri 2 | macOS / Windows / Linux 对应系统依赖 |

```bash
pnpm install
pnpm dev            # 浏览器 + 内置演示数据
pnpm desktop        # Tauri 桌面窗口
```

## 提交前检查

```bash
pnpm typecheck
pnpm test
pnpm build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

- 前端/共享逻辑变更需要补 Vitest 用例。
- 适配器解析、状态机、审批与控制逻辑变更需要补 Rust 单测，优先使用合成 fixture。
- 不要提交真实会话、prompt、token、数据库、`~/.agentdeck` 配置或本机绝对路径截图。
- 新增 UI 或交互时，同步更新 `README.md` / `docs/` 中的相关说明。

## 设计约束

1. **本地优先**：不新增云端依赖、遥测或默认联网上传。
2. **只读发现**：优先读取 Agent 自己的官方数据源；任何写入（如 Claude hooks）必须显式、可回滚并留备份。
3. **控制有边界**：停止进程前必须校验 PID 与进程名；共享 Host 不提供杀进程能力。
4. **失败隔离**：单个适配器出错只降级该来源，不影响其他 Agent。
5. **UTC 存储**：持久化时间使用 UTC；本地时区只在展示层转换。

新增 Agent 适配器时，请同时提供：

- 数据源位置、格式与版本假设；
- 只读/失败降级策略；
- 至少一个 fixture 单测；
- `README.md` 支持矩阵与已知限制更新。

## 分支与提交

- 从 `main` 切出 `feat/...`、`fix/...` 或 `docs/...` 分支。
- 提交信息使用 Conventional Commits，例如 `fix(widget): keep child sessions visible`。
- 一个 PR 聚焦一个主题；描述里写清楚动机、行为和验证方式。
- 不要求 CLA；提交即表示同意以 MIT License 发布。

## 安全问题

不要在公开 issue 中粘贴漏洞细节、token 或真实用户数据。报告方式见 [SECURITY.md](SECURITY.md)。
