# AgentDeck 品牌标识

![AgentDeck logo](logo.png)

## 设计含义

Logo 由三张层叠的 Agent 面板和一个命令行 `>` 组成：

- **三张层叠面板**：主 Agent、子 Agent、多个并行任务；层叠关系也对应产品名里的 “Deck”。
- **命令提示符 `>`**：监控之外还能审批与轻量控制，不只读。
- **右上角状态点**：实时运行/在线状态，呼应 Dashboard 的 live 语义。
- **深色底 + 酸橙到薄荷的渐变**：终端、本地优先、清晰的夜间可读性。

标识不使用 `AD` 字母，在小尺寸下仍能保留面板轮廓、命令符和状态点三层识别。

## 文件

| 文件 | 用途 |
| --- | --- |
| `logo.svg` | 矢量源文件，可用于任意尺寸 |
| `logo.png` | 512×512 PNG，社交媒体/文档预览 |
| `assets/logo.svg` | 与 `docs/brand/logo.svg` 相同的源文件，供资源构建使用 |
| `public/favicon.svg` | 浏览器/网页预览 favicon，与当前品牌标识保持一致 |

桌面 App 图标由 `assets/logo.svg` 生成：

```bash
pnpm tauri icon assets/logo.svg
```

UI 中使用 `src/components/AgentDeckLogo.tsx`，Widget、Dashboard 顶栏、头像位和加载页共用同一个标识。
