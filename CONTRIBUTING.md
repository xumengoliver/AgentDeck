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

## 发版

1. 更新版本号：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 里的 `agentdeck` 包、`src-tauri/tauri.conf.json`、`src-tauri/src/model.rs`、`src/demo/demoSnapshot.ts`；同时同步文档里的版本号：`README.md` 顶部的版本说明、`docs/API.md` 的两处示例（`/api/health` 和 `/api/v1/state` 里的 `server.version`）、`SECURITY.md` 的支持版本、`docs/DESIGN_REVIEW.md` 的评审对象版本。改完用 `git grep '<旧版本号>'` 确认没有遗漏。
2. 提交到 `main` 并确认 CI 通过。
3. CI 通过后再创建 tag `vX.Y.Z` 和 GitHub Release（可以先存草稿再发布）。
4. 发布 Release 后，[Release workflow](.github/workflows/release.yml) 会自动构建并上传：
   - Windows：`AgentDeck-X.Y.Z-windows-x64-setup.exe` + `AgentDeck-X.Y.Z-windows-x64.msi`
   - macOS：ad-hoc 签名的 `AgentDeck-X.Y.Z-macOS-arm64.dmg`（`bundle.macOS.signingIdentity` 为 `"-"`，不需要 Apple 证书）
   - Linux：`AgentDeck-X.Y.Z-linux-x64.AppImage` + `AgentDeck-X.Y.Z-linux-amd64.deb`
   - 任一平台构建成功就会上传并刷新 `SHA256SUMS.txt`；macOS 作业失败或被取消不阻塞 Windows / Linux，未重建文件的旧哈希行会保留
5. macOS 构建未做 Apple 公证；Windows 安装包未做代码签名；Linux 的 AppImage 需要 `chmod +x` 后运行。发布说明里保留 Gatekeeper / SmartScreen 提示。
6. GitHub 托管的 macOS arm64 runner 偶发容量不足（排队约 15 分钟后被取消）。遇到时保留草稿、稍后重跑 Release workflow 即可，Windows/Linux 构建不受影响；赶时间也可以在本机 `pnpm desktop:build --bundles dmg` 构建 dmg，手动上传到 Release（`gh release upload <tag> <dmg>`），再把它的哈希补进 `SHA256SUMS.txt`。v0.10.6、v0.10.7 的 dmg 就是这样补上的。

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
