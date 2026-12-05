# AgentDeck 品牌标识

![AgentDeck logo](logo.png)

## 设计含义

Logo 是一个 D 形的环形操控台：环上有三个 Agent 节点，中间是控制点。

- **D 形环**：产品名里的 Deck，也是一块操控台。环本身就是字母 D，不另外加文字。
- **环上的三个节点**：同一块台上的多个 Agent。三个节点取同一组渐变里的三种颜色，看起来是各不相同的 Agent。
- **中间的控制点**：使用 AgentDeck 的人。所有 Agent 都收到这一块台上看状态、做审批，控制点只有一个。
- **深色底 + 酸橙到薄荷的渐变**：终端、本地优先、清晰的夜间可读性。

小尺寸下先保留 D 环和控制点，其次才是三个节点，所以从菜单栏图标到应用图标都能认出来。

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
