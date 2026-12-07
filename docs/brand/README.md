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
| `src-tauri/icons/tray-macos.png` | macOS 菜单栏单色图标（模板图，44×44 画布、图形 28px 高），只有 D 环和缩小的控制点 |

桌面 App 图标由 `assets/logo.svg` 生成：

```bash
pnpm tauri icon assets/logo.svg
```

菜单栏图标在 macOS 上必须走模板图：系统只取 alpha 通道，深色菜单栏渲染成白色、浅色菜单栏渲染成黑色，彩色图标在那里会变成一块深色方块。所以 `src-tauri/icons/tray-macos.png` 是去掉深色底、只保留 D 环和控制点的纯白图形：44×44 画布对应菜单栏 22pt 槽位（Retina 2x，避免被放大），图形本身 28px（14pt）高，和系统图标视觉尺寸一致；Windows / Linux 继续用彩色的 `src-tauri/icons/32x32.png`。改 logo 时这个 PNG 要一起重画，并在深色、浅色菜单栏下各确认一次。

UI 中使用 `src/components/AgentDeckLogo.tsx`，Widget、Dashboard 顶栏、头像位和加载页共用同一个标识。
