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

1. 更新版本号：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 里的 `agentdeck` 包（改完 `Cargo.toml` 后跑一次 `cargo check` 让它自动刷新）、`src-tauri/tauri.conf.json`、`src-tauri/src/model.rs` 的 `APP_VERSION`、`src/demo/demoSnapshot.ts`；同时同步文档与配置里的版本号：`README.md` 顶部的版本说明与 Windows 实测记录、`docs/API.md` 的示例、`SECURITY.md` 的支持版本、`docs/DESIGN_REVIEW.md` 的评审对象、`.github/workflows/macos-dmg.yml` 的默认 tag、`.github/ISSUE_TEMPLATE/bug_report.yml` 的示例版本。改完用 `git grep '<旧版本号>'` 和 `git grep '0\.10\.'` 确认没有遗漏（历史 CHANGELOG / Release 记录除外）。
2. 提交到 `main` 并确认 CI 通过。
3. CI 通过后再创建 tag `vX.Y.Z` 和 GitHub Release（可以先存草稿再发布）。tag 用 annotated tag；有 GPG key 时建议 `git tag -s`。
4. 发布 Release 后，[Release workflow](.github/workflows/release.yml) 会先在三个平台做**版本守卫**（tag 去掉 `v` 后必须等于 `tauri.conf.json` / `package.json` / `model.rs APP_VERSION`，且 tag 是合法 semver，否则立即失败），然后自动构建并上传：
   - Windows：`AgentDeck-X.Y.Z-windows-x64-setup.exe` + `AgentDeck-X.Y.Z-windows-x64.msi`
   - macOS：ad-hoc 签名的 `AgentDeck-X.Y.Z-macOS-arm64.dmg`（`bundle.macOS.signingIdentity` 为 `"-"`，不需要 Apple 证书）
   - Linux：`AgentDeck-X.Y.Z-linux-x64.AppImage` + `AgentDeck-X.Y.Z-linux-amd64.deb`
   - 任一平台构建成功就会上传并刷新 `SHA256SUMS.txt`；macOS 作业失败或被取消不阻塞 Windows / Linux，未重建文件的旧哈希行会保留
5. macOS 构建未做 Apple 公证；Windows 安装包未做代码签名；Linux 的 AppImage 需要 `chmod +x` 后运行。发布说明里保留 Gatekeeper / SmartScreen 提示。
6. GitHub 托管的 macOS arm64 runner 偶发容量不足（排队约 15 分钟后被取消）。遇到时保留草稿、稍后重跑 Release workflow 即可，Windows/Linux 构建不受影响；赶时间也可以用 `macos-dmg.yml`（默认 tag 已填当前版本）或本机 `pnpm desktop:build --bundles dmg` 构建 dmg 后手动上传到 Release。**补传 dmg 后必须刷新 `SHA256SUMS.txt`**：`macos-dmg.yml` 会自动增量刷新；本机手工上传时需按 `release.yml` 的规则补上/替换对应行，否则用户校验失败。
7. 正式发布前建议先用 `vX.Y.Z-rc.1` 以 **pre-release** 方式完整跑一遍构建与升级链路：pre-release 不会进入 `/releases/latest`，因此不影响旧版本的升级提示；确认资产、校验和与安装可用后删除 RC，再用同一个 commit 发布正式版。

### 发布后验证清单

发布后 5 分钟内逐项确认；任何一项不通过，先按下面的回滚步骤处理，不要等用户反馈。

- [ ] **tag ↔ manifest 一致**：`tauri.conf.json`、`package.json`、`model.rs APP_VERSION` 都等于 Release 版本；Release workflow 的版本守卫在三个平台均为绿色。
- [ ] **三个构建 job 绿**：`release.yml` 的 windows / macos / linux 均成功。macOS 因 runner 容量被取消时，它不阻塞其它平台，等它结束或用 `macos-dmg.yml` 补 dmg。
- [ ] **资产齐全**：Release 附件包含 5 个安装器（nsis `setup.exe`、`msi`、`dmg`、`AppImage`、`deb`）与 `SHA256SUMS.txt`。
- [ ] **SHA256SUMS 覆盖全部资产**：下载后确认 5 个安装器每个都有一行、哈希与文件一致；补传/重跑构建后必须重新核对。
- [ ] **发布页可下载**：`https://github.com/xumengoliver/AgentDeck/releases/latest` 显示 `vX.Y.Z`，不是 draft、不是 pre-release，各下载链接可打开。
- [ ] **latest 接口**：`curl -s https://api.github.com/repos/xumengoliver/AgentDeck/releases/latest | jq '{tag_name, prerelease, draft, assets: [.assets[].name]}'` 返回 `tag_name=vX.Y.Z`、`prerelease=false`、`draft=false`、三平台资产齐全。
- [ ] **`/api/health` 版本正确**：安装/升级后请求 `http://127.0.0.1:47823/api/health`，`version` 必须是 `X.Y.Z`。
- [ ] **旧版本升级闭环**：在干净环境安装上一个正式版本，验证「检查更新 → 发现新版本 → 下载并打开 → 安装 → `/api/health` 显示新版本 → 再检查更新显示已是最新」，确认没有「装完仍提示升级」。
- [ ] **三平台冒烟**：Windows 通过 SmartScreen 安装；macOS 通过 Gatekeeper 打开 dmg；Linux 对 AppImage `chmod +x` 后能启动，或安装 deb。

### 回滚步骤

1. **Release 已发布但构建失败 / 资产不全**：先把 Release 标记为 pre-release，让它从 `/releases/latest` 移除（旧版本用户不再收到升级提示），并在 Release 页加醒目说明；修复后重跑 `release.yml` 补齐资产，再改回正式 Release。
   ```bash
   gh release edit vX.Y.Z --prerelease
   gh workflow run release.yml -f tag=vX.Y.Z
   gh release edit vX.Y.Z --prerelease=false
   ```
2. **tag 打错 / 版本不一致，且 Release 尚未被下载**：先把 Release 改回 draft 或直接删除（draft 不公开、不进入 `/releases/latest`），删除 tag，修复后重新打 tag 并重新发布；若已有人下载过旧资产，优先发新补丁版本，不要复用同一 tag 覆盖资产（已下载用户的 SHA256 会对不上）。
   ```bash
   gh release edit vX.Y.Z --draft
   gh release delete vX.Y.Z --yes
   git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z
   ```
3. **Release 已被下载，但发现阻塞缺陷**：**不要删除 tag / Release**（已下载用户的校验引用会断）。修复后发布 `vX.Y.(Z+1)`，版本比较会把更新推给用户；同时在原 Release 页注明「已知问题，请升级到新版本」。
4. **安装包损坏 / 替换资产**：用 `gh release upload <tag> <file> --clobber` 覆盖后，**必须**同步刷新 `SHA256SUMS.txt`（重跑 `release.yml` 的 publish job 或 `macos-dmg.yml` 的刷新步骤），并在 Release notes 注明「已重新构建，请重新下载」。
5. 回滚后重跑上面的「发布后验证清单」，确认 `/releases/latest` 与资产状态恢复一致。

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
