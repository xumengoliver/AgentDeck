# Security Policy

## 支持的版本

| 版本 | 支持状态 |
| --- | --- |
| `1.0.x`（当前正式版） | ✅ 接收安全修复 |
| `< 1.0`（0.11.x 及更早） | ❌ 不再支持 |

安全修复只会进入最新的 `1.0.x` 发布版本；旧版本不单独维护，也不再接受安全相关的回补。升级方法见 [Releases](https://github.com/xumengoliver/AgentDeck/releases) 与对应版本的发布说明。

## 报告安全问题

请通过 GitHub 的 [Private vulnerability reporting](https://github.com/xumengoliver/AgentDeck/security/advisories/new) 私下报告，不要开公开 issue。

报告中请尽量包含：

- 受影响的版本/commit 与操作系统；
- 复现步骤和影响（例如本地权限提升、任意命令执行、网关被外部访问）；
- 相关日志或 PoC，但请先移除 token、会话内容和个人路径。

我们会尽快确认并给出修复计划。在修复发布前，请不要公开漏洞细节。

## 安全边界与威胁模型

AgentDeck 是一个**本地单用户桌面应用**，不是多租户服务：

- 本地 HTTP 网关只监听 `127.0.0.1:47823`（端口可改），**没有鉴权**，设计上不暴露到局域网/公网。请在共享机器上限制不可信本地用户，不要做端口转发。
- 应用会读取本机 Agent 的会话文件与本地数据库；这些数据可能包含敏感内容。AgentDeck 不上传会话内容，但 UI/日志/截图仍可能泄露，请自行保护。
- Claude Code hooks 安装器会修改 `~/.claude/settings.json` 并写入转发脚本；安装前会备份，卸载会移除自己写入的条目。审批 hook 在 AgentDeck 未运行时默认快速失败并放行，这是可用性取舍。
- 控制动作（停止进程、打开目录）只做轻量操作；停止前校验 PID 与进程名。共享 Host（如 DSH/ZCode）不提供停止。
- 账号池的真实 API Key 以明文保存在 `~/.agentdeck/zcode-pool.json`、`deepseek-pool.json`、`provider-pools.json`（类 Unix 上权限 `0600`），不会出现在任何接口响应里（快照只给出 `hasKey`）。请不要把 `~/.agentdeck` 目录连同配置一起拷贝、截图或提交。
- `GET /api/v1/state` 没有鉴权，并且会返回三个账号池的**代理 Key**（设置页靠它展示 Base URL 和 Key）。能访问回环网关的本机进程都可以借此走账号池代理、消耗你的上游额度；在共享机器上请限制不可信的本地用户。
- 出站请求只来自下面几类功能，AgentDeck 不会把读取到的会话内容放进这些请求：
  - 账号池额度/余额查询与代理转发：BigModel（`open.bigmodel.cn`、`api.z.ai`）、`api.deepseek.com`、`api.moonshot.cn`、`api.minimax.chat`、`api.openai.com`、`api.anthropic.com`，以及你在账号里填写的自定义 `baseUrl`；
  - DSH 余额：`platform.deepseek.com`（使用本机 DSH 登录凭据）；
  - GitHub 同步（仅 macOS）：`github.com`、`api.github.com`；
  - 检查更新与模型目录：`api.github.com`、`github.com`、`raw.githubusercontent.com`，只访问本仓库的 Releases 和 `src/modelCatalog.json`。
- GitHub 同步把 GitHub Token 和 PIN 派生密钥存放在 macOS 钥匙串（服务名 `com.agentdeck.sync`），远端 Gist 只保存 Argon2id + XChaCha20-Poly1305 密文。同步 PIN 是 6 位数字，挡不住拿到 Gist 内容后的离线暴力破解；高价值 Key 不要放进同步范围。
- 安装包未做正式签名：macOS 为 ad-hoc 签名且未公证，Windows 未做代码签名。应用内更新只接受 `github.com/xumengoliver/AgentDeck/releases/download/` 下的地址；手动下载后请对照 Release 附件里的 `SHA256SUMS.txt`。

如果你发现网关绕过、命令注入、路径穿越、凭据泄露或审批绕过，请按上面的私下渠道报告。
