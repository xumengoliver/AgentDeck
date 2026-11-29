## 变更内容

<!-- 这个 PR 解决什么问题？为什么这样改？ -->

## 验证

- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm build`
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --lib`（涉及 Rust 时）
- [ ] 已在桌面端/演示数据中手动验证（涉及 UI 时）

## 安全与隐私

- [ ] 未包含 token、真实会话内容或本机绝对路径
- [ ] 未新增云端依赖、遥测或默认联网上传
- [ ] 涉及控制动作时，保留了 PID/进程名校验或明确说明例外

## 备注

<!-- 截图、已知限制或后续工作 -->
