# AgentDeck

[![CI](https://github.com/xumengoliver/AgentDeck/actions/workflows/ci.yml/badge.svg)](https://github.com/xumengoliver/AgentDeck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/xumengoliver/AgentDeck?sort=semver)](https://github.com/xumengoliver/AgentDeck/releases)
[![Download](https://img.shields.io/badge/Download-macOS%20%7C%20Windows%20%7C%20Linux-c8f56a)](https://github.com/xumengoliver/AgentDeck/releases/latest)

**本地优先的多 Agent 控制台。**<br>
一个窗口看清 Claude Code、Codex CLI、DeepSeek Harness、OpenCode、ZCode 与 Gemini CLI 的状态、任务、审批、额度、账号池，以及 5h/周额度重置倒计时。默认是一只贴边浮窗；展开就是完整控制台。也可以切换为仅菜单栏图标，点击展开限额面板。

**一句话：AgentDeck 是统一的多 Agent 任务与额度控制台。**

多个 Agent 同时运行时，不用分别切到每个终端查看：

- **统一任务管理**：主 Agent、子 Agent、待审批、执行进度和异常都收在同一个视野里
- **统一额度管理**：Claude / Codex 的 5h 与周额度、ZCode 套餐、DeepSeek 余额、账号到期时间集中展示，并提示下一次额度重置时间
- **完成通知**：主 Agent 和子 Agent 完成时都可以发系统通知；通知标题会标明主/子 Agent，子 Agent 通知还会显示同一主 Agent 下还有多少个子 Agent 未完成
- **本地优先**：只读发现本机会话，不需要把 Agent 数据上传到云端
- **1.0.0 正式版**：1.x 内保持配置与 API v1 向后兼容；命令面板、审批、设置保存、只读模式与最小窗口 1080×700 在正式版做了完整回归。

<img src="docs/screenshots/overview.png" alt="AgentDeck 指挥中心：总览面板、Agent 列表、审批队列与最近事件" width="100%">

<p align="center"><em>v1.0.0 · 深色控制台 · <a href="docs/DESIGN_REVIEW.md">设计评审记录</a></em></p>

**它解决的不是“再做一个 Dashboard”，而是三件具体的事：**

- **不切终端**：Claude Code、Codex、DSH、OpenCode、ZCode 的会话、任务和额度进同一个视野。
- **不抢焦点**：默认是贴边浮窗；有审批时短暂展开，鼠标移入展开、移开收起，不打断当前工作。
- **不依赖云端控制面**：本地只读发现优先，hooks 只做增强，所有控制动作都在本机留痕。

<p align="center">
  <img src="docs/screenshots/widget.png" width="280" alt="AgentDeck 默认贴边浮窗：审批、账号池和 Agent 进度">
  <img src="docs/screenshots/widget-focus.png" width="280" alt="AgentDeck 浮窗子智能体详情">
  <img src="docs/screenshots/widget-pool.png" width="280" alt="AgentDeck ZCode 账号池浮窗：余额、重置与到期">
</p>

<p align="center"><em>默认浮窗 / 子智能体详情 / ZCode 账号池余额</em></p>

<img src="docs/brand/logo.png" width="96" alt="AgentDeck logo">

Logo 由 D 形操控台、环上的三个 Agent 节点和中间的控制点组成，设计说明见 [docs/brand](docs/brand/README.md)。

AgentDeck 是一个面向「多平台、多 Agent、多任务」场景的本地监控与控制台。它把 Claude Code、Codex CLI、DeepSeek Harness、OpenCode、ZCode、Gemini CLI 以及任意自研 Agent 的本地会话，聚合成一条统一事件流：

- **状态**：执行中 / 待审批 / 等待输入 / 空闲 / 异常 / 离线
- **额度**：5 小时窗口、周额度、上下文占用、成本估算
- **进度**：任务清单、todo 完成度、当前工具调用
- **结果**：最近一轮回复、错误、最终输出
- **控制**：审批敏感操作、停止异常会话、打开项目、恢复命令

它不依赖开源硬件和 Apple Touch Bar，用浏览器或跨平台桌面 App 就能获得类似「状态监视器」的体验；想要一块实体屏幕，也可以外接（见「外接监视屏」）。

---

## 为什么做 AgentDeck

Agent 越来越多，工具越来越分散：

- 同一个项目里，Claude Code 在改代码、Codex 在跑契约测试、DSH 在拆任务；
- 想看看谁卡住了，需要分别切到多个终端；
- 敏感命令等待审批时，人可能已经切到别的窗口；
- 额度快用完、上下文快爆了、任务失败了，没有统一提醒；
- 硬件监视器（小屏、状态灯、Touch Bar）好看，但门槛高、不可移植。

AgentDeck 的目标是把这些信息收进一个本地控制台：**只读发现优先，官方 hooks 增强，所有控制动作都留痕**。

---

## 功能

### 指挥中心

- 一块运行总览面板：活跃数、状态带、任务完成度、Token/成本、执行中会话、待审批/异常集中在同一个仪表板，而不是四张同权 KPI 卡
- Agent 以**单行飞行条**呈现：Provider、项目、任务、进度、上下文、额度、缓存命中率、成本、模型和更新时间一次扫完；待审批时右侧显示「风险 · 过期时间 · 去审批」
- 飞行条列表默认只显示**未结束的会话**：执行中、待审批、等待输入、异常和已暂停，排序为「待审批 → 异常 → 执行中 → 等待输入」（与后端一致）；点「全部」查看已结束或空闲的会话
- **平台筛选**在侧栏统一入口，作用于指挥中心与会话；进入审批/活动/接入/设置时不会静默跳页，并标明「未在此页生效」
- 最紧急的一条审批显示在**优先处理**面板：请求摘要、风险、项目和「去审批」入口在同一块面板上，点击直达审批页并选中该条
- 右侧栏是日志式分区：审批队列、最近事件、额度表、已接入平台，用细线和留白组织，而不是继续叠卡片
- 键盘支持：Tab 到飞行条标题按 `Enter` 打开会话，行内按钮独立响应键盘（不会误开详情）；审批页 `A` 批准 / `D` 拒绝；高风险请求需要确认两次，避免连点误批准
- 顶栏「当前项目」显示最近活跃 Agent 的项目路径（不随详情抽屉临时切换），home 目录压缩为 `~`；快捷键按平台显示 `Ctrl+K` / `⌘K`
- 没有检测到 Agent 时显示接入引导；0 个 Agent、全部结束、仅有等待输入的会话都有各自准确的空状态，不会把「没有会话」说成「运行正常」

![首次接入引导](docs/screenshots/onboarding.png)

### 悬浮小组件（默认启动）

- **`260×360` 紧凑浮窗**，环形进度卡片，只展示进度、状态和额度，不铺完整任务内容
- 贴边常驻、置顶、跨桌面工作区；**无需先点击/激活窗口**，未聚焦时鼠标移入也会展开，移开自动收起；收起和展开都贴紧屏幕边缘，鼠标悬浮展开时不会多出间隙
- 收起后的贴边条不再显示 Logo，只保留活跃数、待审批/额度告警和状态点
- **可拖动停靠**：拖到左/右边缘 → 竖向贴边收起；拖到顶部 → 横向顶栏收起
- 只展示进行中的 Agent：已完成、已离线、已暂停的会话自动隐藏（完整控制台仍保留历史）；若子 Agent 仍在运行，其已结束的父任务会作为分组标题保留
- 父 Agent 已结束但子 Agent 仍在运行时，父任务会作为分组标题保留，子 Agent 缩进显示在组内
- DSH 重试恢复并有最终回答后不会残留红色错误；已完成任务直接隐藏
- 按父 Agent 分组，点击组行展开该 Agent 的所有子智能体及进度
- 每个任务前的进度环显示对应 Agent 的官方 Logo，多 Agent 混跑时更容易区分
- 每个 Agent 组可看到额度：Claude 5h/周、Codex 5h/周、ZCode 计划 token 余额、DSH 账户余额等
- 额度不足/余额过低时自动弹出额度提醒并短暂展开浮窗，同时发送系统通知
- 有待审批时自动短暂展开，并推送系统通知；通知上可直接「批准 / 拒绝」；浮窗内只展示一条审批，并提供「待审批共 N 条 · 查看全部」入口
- 一键打开完整控制台；控制台关闭后自动回到小组件；退出应用为图标 + 二次确认，避免误退出漏审批
- 加载失败或连接中断时显示可重试的错误态；收起条是真实按钮（可 Tab 聚焦、Enter 展开、Esc 收起），键盘用户不再只能依赖鼠标
- 固定 260×360 面板的字号与命中区已收口：数据文字不小于 10px，主要操作 24–28px；桌面端浮窗窗口本身不抢焦点（键盘用户可用托盘菜单打开控制台）


### 菜单栏限额监控（5h / 周额度）

- **系统菜单栏只显示一个小图标**；点击图标展开限额面板，再次点击、按 `Esc` 或点击右上角关闭按钮收起
- 面板按托盘图标所在显示器的工作区定位：任务栏在底部时显示在图标上方，不会遮挡任务栏/系统托盘；内容高度变化时底边保持不动
- 托盘图标、悬浮小组件和限额面板都不进入任务栏；只有打开完整控制台时显示任务栏按钮，关闭控制台后再次隐藏
- Dock / Cmd+Tab / 最近应用始终不显示 AgentDeck；设置 → 通用 → **显示悬浮小组件** 可独立开关 Agent 浮窗
- 面板内每个订阅一条紧凑记录：5h / 周倒计时、剩余百分比、本地重置时间、状态点；只有周额度的平台（如 DSH）单独成卡，不再被丢弃
- 自动聚合 Claude Code、Codex CLI 的共享订阅；ZCode 账号池按账号逐条展示
- 倒计时每秒更新，额度数据每 60 秒同步
- 菜单栏右键菜单提供：显示限额监控 / 打开控制台 / 开机自动启动 / 退出 AgentDeck
- ZCode 账号卡会显示周卡 / 5h 卡数量与到期时间；有可用卡时可在设置中确认后直接使用
- 启动、每 6 小时和设置页手动检查 GitHub 最新版本；可自动下载当前平台的安装包并打开安装器；更新卡在资产尚未构建完成时会给出「前往发布页」兜底，并可直接打开「查看发布说明」
- **DeepSeek 账号池**：多 Key 余额汇总、低余额预警、OpenAI 兼容代理和按请求自动换 Key
- **其他账号池**：Kimi / MiniMax / GPT / Claude 的 API Key 池、代理和自动切换
- **GitHub 同步**：Device Flow 登录，配置和账号池端到端加密后自动同步到 secret Gist
- **模型默认配置**：按模型给出上下文、建议输入、最大输出和推理深度；未匹配时使用安全默认值

<img src="docs/screenshots/quota-widget.png" width="300" alt="AgentDeck 菜单栏限额面板：5 小时与周额度倒计时、余额和本地重置时间">

### 检查更新

- 启动时自动检查 GitHub Releases，之后每 6 小时检查一次
- 设置页右栏的「关于 AgentDeck」卡片 → 检查更新
- 发现新版本后可自动下载当前平台的安装包并打开安装器（macOS 为 `.dmg`，Windows 为 `-setup.exe` / `.msi`，Linux 为 `.AppImage` / `.deb`）；下载过程中显示实时进度条（百分比或已下载 MB）
- macOS 构建为 ad-hoc 签名、未做 Apple 公证；Windows 安装包未做代码签名，SmartScreen 提示时点「更多信息 → 仍要运行」；Linux 直接运行 AppImage 或用包管理器安装 deb

<img src="docs/screenshots/settings-about.png" alt="AgentDeck 设置：检查更新与版本信息" width="100%">

### 会话与详情

- 跨平台会话统一列表，支持状态、平台、关键词筛选；筛选计数随平台与搜索同步收窄，最小窗口 1080×700 下仍保留全部列
- 详情抽屉：任务清单、上下文/额度、token 明细、审批、最近事件、项目路径、完整 Session ID、恢复命令
- 抽屉为真正的模态对话框：焦点陷阱、背景 `inert`、`Esc` 关闭并把焦点还给触发元素；切换 Agent 时滚动归零
- 一键打开项目目录、复制恢复命令、停止会话；能力不支持的按钮会说明原因，只读模式下相关操作整体禁用

![会话列表](docs/screenshots/sessions.png)

![Agent 详情](docs/screenshots/agent-detail.png)

### 审批中心

- Claude Code 敏感工具调用可在执行前暂停，等待人工批准
- 风险分级：低 / 中 / 高；高风险命令给出「判定依据」与风险说明
- 详情包含 Agent 名、项目、完整 Session ID（可复制）、等待时长与自动过期时间；过期请求显示「已过期」，不会被误标为已拒绝
- 键盘快捷操作：`A` 批准、`D` 拒绝、`↑` / `↓` 切换请求；决策后焦点移到下一条并播报结果
- 防误触：高风险请求需要确认两次（按钮点两下，或 `A` 按两下）；每次处理后有不到一秒的冷却，连点不会连带批准下一条
- 页头说明随审批模式变化（逐项审批 / 自动放行（只记录）/ 关闭审批拦截），不再无条件承诺「会暂停等待」
- 远程脚本也可通过本地 HTTP API 处理审批；只读模式开启后 HTTP 与通知动作同样被拒绝

![审批中心](docs/screenshots/approvals.png)

### 活动事件流

- 状态变化、工具调用、任务完成、额度告警、异常、审批统一成一条时间线
- 按类型/关键词筛选，按日期分组；事件类型词表与筛选 chip 一致
- 事件类型分布与最活跃会话；无 Agent 归属的历史事件不可点击，不会出现死按钮

![活动流](docs/screenshots/activity.png)

### 接入管理

- 8 个适配器：Claude Code、Codex CLI、DSH、OpenCode、ZCode、Gemini CLI、Cursor、通用 HTTP
- 自动检测本地数据源；Claude Code 支持一键安装 hooks + statusLine；「已接入」只统计真正连接的适配器，待配置项单独标出并优先排序
- 通用事件 API：任何 Agent 都能通过 `POST /api/v1/events` 接入；示例代码使用当前网关端口

![接入管理](docs/screenshots/integrations.png)

### 本地设置

- 审批模式：逐项审批 / 自动放行（只记录）/ 关闭审批拦截，降级时在页面内给出醒目提示
- 开机自启（macOS 用系统「登录项 → 登录时打开」注册 AgentDeck 本身，名称和图标正常；设置页和托盘右键菜单都能切换）、原生系统通知
- 网关端口、只读模式、数据目录、悬浮小组件入口；「即时生效」的设置项有明确标签，不会与页面底部「保存设置」混淆
- **未保存保护**：修改后离开设置页会询问「留在本页 / 放弃更改 / 保存并离开」，只读模式等安全开关不再静默丢失
- **只读模式**页面顶部常驻说明：禁止停止/恢复、审批、账号池、GitHub 同步、接入安装与设置保存；唯一逃生口是「关闭只读并保存」
- 外接监视屏：设置页只保留一张状态卡片，连接引导、配对、端口、自动配对和显示页面都在「配置监视屏」弹窗里
- 快捷键与版本信息；检查更新卡展示发布说明与发布页入口

![设置](docs/screenshots/settings.png)

### 外接监视屏（可选硬件）

把状态、进度和余额显示到桌面上一块小屏幕：一块 ESP8266（NodeMCU）加 240×240 ST7789 屏的板子，固件在 [`firmware/`](firmware/)。

- **显示的内容在弹窗里配置**：设置 → **外接监视屏** → **配置监视屏**，按弹窗顶部三步引导让新屏幕配网；勾选要显示的页面（总览 / 进度 / 余额 / 任务 / 审批 / 时钟）、调整顺序、自动轮播或固定一页、每屏停留时长都在同一个弹窗里。关闭的页面完全不参与轮播，也不会出现在屏幕上；只留一页就等于固定显示这一页
- **屏幕自己找 AgentDeck**：连上 WiFi 后向局域网广播，电脑单播回应地址、端口和令牌，不用手填；第一次上电只需要在配网页里选 WiFi、填密码
- **配对与解除配对**：弹窗里列出每块已配对的屏幕（名字、地址、最后轮询时间），每块屏一条独立令牌，可以单独解除配对或全部解除，互不影响
- **多台电脑不会连错**：局域网里有多台开了 AgentDeck 的电脑时，在弹窗的「高级」里先关掉其它电脑的「允许新屏幕自动配对」，只在要连的那台上点「开放配对 2 分钟」，屏幕就只会连这一台；如果屏幕同时听到多份回应，它会在配网页里列出候选电脑，用手机选一台
- **改设置不用碰设备**：配置随每一帧下发，屏幕每 5 秒轮询一次 `GET /device/state`（默认端口 `47824`，与本地网关相互独立），保存设置后下一次轮询就生效
- **默认关闭，只读**：启用后才开始监听局域网，只有一个端点，请求必须带自动下发的配对令牌；令牌只保存在本机，不进 GitHub 同步
- **列表页自动翻页**：进度、任务、余额每屏 3 行，审批每屏 2 张卡片；一屏停留时间到后自动翻到同一页的下一屏，一页翻完再轮播到下一页，页脚右侧用 `1/3` 标出当前第几屏，长列表不会再被截断；翻页游标逐屏推进，数据在两次轮询间增减也不会让同一页重复或跳过时钟页
- **余额按剩余量着色**：≥50% 绿色、≥20% 蓝色、≥5% 琥珀色、<5% 红色，百分比和进度条同色；同一订阅同时有 5 小时和周额度时合并成一行（`5h` + `周` 两列，顶部同时显示两个窗口的下次重置时间），减少翻页次数
- **空数据页面可跳过**：打开「隐藏空数据页面」后，没有数据的页面不进入轮播——没有待审批就不显示审批页，没有进行中的会话就不显示进度/任务页，没有余额就不显示余额页；总览和时钟始终保留
- **时钟页带天气**：在弹窗的「高级」里填天气城市（留空不显示），时钟页日期下方会显示「城市 天气 24°」；天气来自 open-meteo.com（县/镇名再用 Photon 兜底），只发送城市名，大约每 10 分钟更新一次
- **一屏只看一件事**：六个页面共用一种 12px 像素字体，按 12 / 24 / 48 / 60 四档字号排版；纯黑背景，没有网格、圆环、扫描线和飘动动画。列表页最多三行，四种状态颜色只用在 3px 色条、数字或状态词上；总览的状态格和审批卡片是纯黑加 1px 描边，不会被垫成浅灰
- **显示不了时说明原因**：正在查找 AgentDeck、AgentDeck 没有启动、一个页面都没勾选时，屏幕会写出原因和能改设置的地址
- 固件依赖随附的 TFT_eSPI 最小副本（`firmware/libraries/TFT_eSPI`，与原厂固件同一驱动），不需要在库管理器里另装；接线、旋转和反色在 `board.h` 与 `User_Setup.h`

![外接监视屏：设置页只留状态卡片，连接引导和页面配置在弹窗里](docs/screenshots/settings-display.png)

<img src="firmware/screens.png" alt="外接监视屏的六个页面与各类提示界面，由固件自带的主机侧工具渲染" width="100%">

烧录与配对步骤见 [firmware/README.md](firmware/README.md)。

---

## 快速开始

> 想直接试用：从 [Releases](https://github.com/xumengoliver/AgentDeck/releases/latest) 下载构建——macOS arm64 的 `.dmg`，Windows x64 的 `.exe` / `.msi`，或 Linux x64 的 `.AppImage` / `.deb`。macOS 目前只提供 Apple Silicon 包，暂无 Intel 构建。macOS 构建仅做 ad-hoc 签名、未做 Apple 公证，首次打开需在「系统设置 → 隐私与安全性」中放行；Windows 安装包未做代码签名，若出现 SmartScreen 提示，点「更多信息 → 仍要运行」；Linux AppImage 需要 `chmod +x` 后运行。或按下文从源码运行。

### 环境要求

| 依赖 | 版本 |
| --- | --- |
| Node.js | ≥ 22 |
| pnpm | ≥ 10 |
| Rust | ≥ 1.95（stable） |
| 桌面端构建 | macOS / Windows / Linux 的 Tauri 2 依赖 |

### 浏览器体验（演示数据，最快）

```bash
pnpm install
pnpm dev
# 打开 http://localhost:1420
```

默认使用内置演示数据，不需要任何 Agent。  
如果桌面端已在运行，也可以用浏览器查看真实数据：

```text
http://localhost:1420/?source=live
```

> `?source=live` 通过 Vite 开发代理访问本机网关，仅用于开发调试；真实使用请启动桌面 App。

### 桌面 App

```bash
pnpm install
pnpm desktop        # tauri dev
pnpm desktop:build  # 构建当前平台安装包
# macOS .app: src-tauri/target/release/bundle/macos/AgentDeck.app
# Windows 安装包: src-tauri/target/release/bundle/nsis/AgentDeck_<version>_x64-setup.exe
# Linux 安装包: src-tauri/target/release/bundle/appimage/AgentDeck_<version>_amd64.AppImage
#              src-tauri/target/release/bundle/deb/AgentDeck_<version>_amd64.deb
```

首次启动会直接出现贴边悬浮小组件：

- **鼠标移入**小组件 → 展开为完整浮窗；**移开** → 自动收起为边缘细条
- 点击「打开控制台」→ 显示完整控制台；关闭控制台 → 自动回到小组件
- 有待审批时小组件会自动短暂展开，同时发出系统通知
- 默认不抢焦点；所有操作仅在桌面 App 中可用（浏览器预览不含系统浮窗）

若本机没有任何 Agent，完整控制台会显示接入引导。macOS 首次使用通知如未出现，可在「系统设置 → 通知 → AgentDeck」中开启。

### 一键接入 Claude Code

1. 安装 Claude Code 并至少运行过一个会话（可选）。
2. 打开 AgentDeck → 接入 → Claude Code → **安装接入**。
3. 安装器会：
   - 备份现有 `~/.claude/settings.json` 到 `~/.agentdeck/backups/`；
   - 写入 hook 转发脚本到 `~/.agentdeck/bin/agentdeck-hook`；
   - 在 `settings.json` 中合并 10 类 hooks；
   - 如果没有已有 statusLine，安装 AgentDeck 的 statusLine wrapper（用于采集官方额度/成本/上下文）。
4. 重启正在运行的 Claude Code 会话，让 hooks 生效。

> 已有 statusLine 时不会覆盖用户配置，额度采集会被跳过；状态与任务仍可通过 hooks + transcript 获取。  
> 卸载会移除 AgentDeck 安装的 hooks/statusLine，保留备份。

其他平台无需安装：AgentDeck 只读监听其本地数据目录。

---

## 支持矩阵

| Agent | 接入方式 | 状态 | 额度/成本 | 任务进度 | 子智能体 | 控制 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | hooks + transcript + statusLine | 实时 | statusLine（Pro/Max/GPU 网关） | TodoWrite / hooks | ✅ subagents transcript | 审批、停止、打开目录、resume |
| Codex CLI | rollout JSONL（`~/.codex/sessions`） | 准实时 | `rate_limits`（5h/7d） | `update_plan` | 无（单会话） | 打开目录、resume |
| DeepSeek Harness | session_projcache + 会话日志 | 实时 | 平台账户余额（本地 token 查询） | todos / agentTeam | ✅ parentSession | 打开目录 |
| OpenCode | 只读 SQLite + service 文件 | 准实时 | session cost / token（视本地数据） | todo 表 | ✅ parent_id | 打开目录、resume |
| ZCode | 只读 SQLite + 官方额度 API + 本地代理 | 实时 | 官方 5h/周额度 + 套餐等级（账号池） | todo 表 | ✅ subagent_child | 打开目录、账号池路由 |
| Gemini CLI | append-only JSONL | 准实时 | 不落盘 | tool 事件 | 暂无可靠父子信息 | 打开目录 |
| Cursor | hooks（实验性） | 仅检测 | — | — | — | — |
| 通用 Agent | HTTP / Hook | 实时 | 自定义 | 自定义 | 自定义 parentId | 自定义 state |

> 支持程度以本机实际数据源为准。很多平台没有官方本地事件 API，AgentDeck 会退回到「文件尾随 + 状态推断」，并在界面/文档中明确标注。

---

## ZCode 账号池（实验性）

ZCode 官方同一时间只保留一个登录身份。AgentDeck 提供另一种用法：把多个 BigModel Coding Plan API Key 配置成账号池，通过一个本地 Anthropic 兼容代理接收 ZCode 请求，ZCode 不需要退出登录，会话也不会中断。

### 配置步骤

1. 为每个 BigModel 账号创建一个 **Coding Plan API Key**（完整 `<id>.<secret>`）。
2. 打开 AgentDeck → 设置 → **ZCode 账号池**，启用账号池并添加账号；订阅到期日由 BigModel 订阅接口自动读取，无需手动填写。
   - **必须使用 BigModel 的 GLM Coding Plan 专用 API Key**
   - 自 2026-10-16 起，标准模型 API Key 和 Coding Plan API Key 分开管理，互不通用
   - 标准 API Key 即使账号仍有套餐额度，也会返回 `1113 余额不足或无可用资源包`
   - 如果看到 1113，请到 BigModel 控制台按 Coding Plan 产品类型重新创建 Key 后替换
   - 1113 的冷却持续 30 分钟，换 Key 或点「刷新额度」可立即解除
   - 账号全部不可用时（1113、额度用尽、订阅到期），代理直接返回每个账号的原因和恢复时间，不会让 ZCode 反复重试；短暂限流仍由 ZCode 自动重试接上
3. 复制面板里的 **Base URL** 与 **代理 API Key**。
4. 在 ZCode → 设置 → 模型设置 → 添加供应商 → **创建自定义供应商**：
   - API 格式：`Anthropic Messages`
   - Base URL：`http://127.0.0.1:47823/zcode-pool`
   - API Key：AgentDeck 面板里的代理 Key
   - 模型：`GLM-5.4`、`GLM-5.3-Flash`（按你的套餐可用模型填写）
5. 在 ZCode 中选择这个自定义供应商。之后的新请求会自动走账号池。

<img src="docs/screenshots/settings-pool.png" alt="AgentDeck ZCode 账号池设置：账号、5 小时/周余额、重置与订阅到期" width="100%">

### 额度与切换策略

AgentDeck 使用 BigModel 官方接口读取每个 Key 的 5 小时池、每周池、重置时间和套餐等级：

```http
GET https://open.bigmodel.cn/api/monitor/usage/quota/limit
authorization: <完整 API Key>
```

- `TOKENS_LIMIT` / `CREDIT_LIMIT` + `unit=3` + `number=5` → 5 小时额度
- `TOKENS_LIMIT` / `CREDIT_LIMIT` + `unit=6` + `number=1` → 每周额度
- `nextResetTime` → 下次重置时间
- 订阅到期：`/api/biz/subscription/list` 的 `valid` 结束时间，自动写回账号配置
- 重置卡：`/api/biz/customer-package-reset/list`；有可用周卡 / 5h 卡时可在设置中直接使用

| 策略 | 行为 | 适用 |
| --- | --- | --- |
| 智能（默认） | 当前账号余量 ≥20% 时保持粘性；需要切换时，优先选 5 小时窗口最早重置且 5 小时余量 ≥25% 的账号，其次选总余量最大的账号 | 日常使用，减少切换和额度过期浪费 |
| 粘性 | 持续使用当前账号，直到额度用尽 / 冷却 / 到期才切换 | 长任务、希望减少切换 |
| 清仓 | 优先使用 5 小时窗口最早重置且仍有 ≥10% 余量的账号 | 最大化消耗即将重置的额度 |


“最高利用率”和“最小切换”无法同时严格保证：任务长度、额度消耗速度和重置时间都是动态的，以上是可解释的启发式策略。代理只在**请求边界**切号；如果流式响应已经开始输出后才遇到额度错误，当前轮无法撤回已输出内容，下一轮会自动切换。

### 安全与边界

- API Key 只保存在本机 `~/.agentdeck/zcode-pool.json`，文件权限 `0600`；除发往 BigModel 的额度与代理请求外不会上传到网络，开启 GitHub 同步时也只是加密后写入 secret Gist。
- 本地代理只监听回环地址，并要求代理 API Key；真实 Coding Plan Key 只注入到上游请求，不返回给 ZCode。
- 额度接口和自定义供应商行为可能随 ZCode / BigModel 版本变化；账号池标记为实验性。
- 自动轮换多个订阅账号时，请自行确认 BigModel / Z.ai 的套餐与公平使用条款。
- 如果你在 ZCode 中还需要使用官方 OAuth 登录，两个供应商可以并存；账号池是独立的自定义供应商。

## DeepSeek 账号池（余额充值）

DeepSeek 是余额充值制，没有 5h/周订阅窗口。把多个 **不同 DeepSeek 账号** 的 API Key 添加到设置 → **DeepSeek 账号池**：

- 每 60 秒调用 `GET /user/balance`，显示 CNY/USD 余额、充值余额和赠送余额
- 每组 Key 可单独设置低余额预警阈值；低于阈值时发送原生通知（不会重复刷屏）
- 启用账号池后，把 OpenAI 客户端的 Base URL 改为面板中的 `http://127.0.0.1:47823/deepseek-pool`，API Key 使用面板中的代理 Key
- 代理按策略选择 Key：
  - 智能：当前账号高于阈值时保持，否则切到余额最高的账号
  - 粘性：持续使用当前账号，直到报错或余额不足
  - 余额优先：每次请求选择余额最高的账号
- 401/402/403/429 会在请求边界自动换 Key；400/404/422 原样返回，便于定位请求错误
- 流式响应一旦开始输出，不会中途换 Key

> 同一 DeepSeek 账号下的多个 Key 共享余额，换 Key 没有意义；要准备不同账号的 Key。余额查询不需要启用代理。

启动时或距离上次请求超过 5 分钟（超过常见 prompt cache 记忆窗口）后，ZCode / DeepSeek 账号池会重新评估最佳账号，而不是继续粘在上一个账号。

<img src="docs/screenshots/settings-deepseek.png" alt="AgentDeck DeepSeek 账号池：余额、预警阈值、切换策略和 OpenAI 兼容代理" width="100%">

ZCode 和 DeepSeek 账号池共用同一套深色账号卡、策略工具栏和代理区：

<img src="docs/screenshots/settings-pools.png" alt="AgentDeck ZCode 与 DeepSeek 账号池统一布局" width="100%">

## 模型参数（按需检查，不占主界面）

模型能力表已收进设置页底部一个很小的「模型参数」入口，不占用主要设置空间：

- 入口只显示默认上下文、模型数量和版本
- 点击「检查 / 配置」打开弹窗，才展示模型标准表
- 未匹配到具体模型时，先回退到 Provider 默认值；Provider 也未配置时使用全局默认值
- 当前全局兜底：**1M 上下文 / 768K 建议输入 / 128K 最大输出 / medium**
- 可以新增/覆盖自定义模型配置，自定义项优先级最高
- 这些是**参考配置，不会静默覆盖 ZCode / Claude Code / Codex 的客户端设置**

模型表会**独立于 App 发版更新**：App 启动后每天检查一次 GitHub 上的 `src/modelCatalog.json`，也可以在弹窗里手动「检查 GitHub 更新」。新模型只需更新这个文件和版本号，用户无需等待新安装包。远端不可用时回退到本地缓存或内置表。

<img src="docs/screenshots/settings-models-dialog.png" alt="AgentDeck 模型参数弹窗：默认配置、模型标准和 GitHub 更新" width="100%">

## 其他 API Key 账号池

设置 → **其他账号池**，用标签切换 Kimi / MiniMax / GPT / Claude：

- **Kimi / Moonshot**：OpenAI 兼容代理，支持读取账户余额
- **MiniMax**：OpenAI 兼容代理，余额接口因区域/账号类型而异，当前不强制读取
- **OpenAI / GPT**：OpenAI 兼容代理；普通 API Key 没有余额接口
- **Anthropic / Claude**：Anthropic Messages 代理；普通 API Key 没有余额接口
- 每个 Provider 独立启用、独立策略、独立代理 Key
- 401/402/403/429 在请求边界自动换 Key，启动或空闲 5 分钟后重新评估
- 真实 Key 只保存在 `~/.agentdeck/provider-pools.json`（0600），不会出现在界面或客户端请求里
- 订阅型 Claude Pro / ChatGPT Plus 账号没有官方 API Key 池，不能用这里的 API Key 代理替代

<img src="docs/screenshots/settings-provider-pools.png" alt="AgentDeck 其他账号池：Kimi、MiniMax、GPT、Claude 的 API Key 池" width="100%">

## GitHub 同步（可选）

设置 → **GitHub 同步**：

- **仅 macOS 可用**：Token 和 PIN 派生密钥保存在 macOS 钥匙串，Windows / Linux 暂不支持同步
- 使用 **GitHub Device Flow** 登录，不需要在客户端保存 OAuth Client Secret
- 只申请 `gist` 权限，把配置写入一个 **secret Gist**
- `settings.json`、ZCode / DeepSeek / 其他账号池（包括 API Key 和代理 Key）整体加密
- 外接监视屏的配置和配对令牌不参与同步：上传前会从 `settings.json` 里去掉这一段，应用远端配置时保留本机的
- 加密使用 Argon2id 派生密钥 + XChaCha20-Poly1305；远端只保存密文
- 配置修改后自动上传，后台每 90 秒检查远端更新
- 退出登录会从 macOS Keychain 删除 GitHub Token 和 PIN 派生密钥；重新登录需重新输入 PIN

> **安全提示**：同步 PIN 只有 6 位数字（100 万种组合），无法抵御离线暴力破解。请只同步低价值账号的 Key；高价值 Key 不要放进同步池。PIN 丢失后远端配置无法恢复。

<img src="docs/screenshots/settings-sync.png" alt="AgentDeck GitHub 同步设置：Device Flow、PIN 与加密 Gist" width="100%">

## 数据来源与持久化

AgentDeck **不保存自己的任务/会话数据库**，也不复制 Agent 的完整历史。

- 每次扫描实时读取各 Agent 的原生数据：Claude Code JSONL/statusLine、Codex rollout、DSH `session_projcache` + 会话日志、ZCode/OpenCode SQLite、Gemini JSONL，以及通用 HTTP 事件。
- App 本地只持久化配置与接入状态：`~/.agentdeck/settings.json`、三个账号池文件（`zcode-pool.json`、`deepseek-pool.json`、`provider-pools.json`）、同步元数据 `sync.json`、`~/.agentdeck/integrations/`、`~/.agentdeck/backups/`；Claude statusLine 写入 `~/.agentdeck/statusline/claude/*.json` 作为轻量缓存。
- 运行时的 Agent 快照、活动事件（最多 240 条）、审批请求（最多 30 条）都在内存中，App 重启后重新从各 Agent 数据源扫描；历史事件/审批不会由 AgentDeck 持久化。
- 已完成的任务会留在对应 Agent 自己的历史记录中，完整控制台仍可看到；浮窗按设计只展示进行中的任务。
- 当前没有“把任务结果写入 AgentDeck 本地 SQLite”的行为。若需要跨重启的历史分析、审计或统计，后续可以新增独立的 SQLite 存储层，而不改变现有只读数据源。

## 架构

```text
┌─────────────────────────────────────────────────────────────┐
│                        Tauri 2 Desktop                      │
│  React + TypeScript UI  ←─ Tauri events / invoke ─┐         │
│                                                   │         │
│  ┌────────────────────────────────────────────────────────┐ │
│  │ Rust backend                                           │ │
│  │  adapters: Claude / Codex / DSH / OpenCode / ZCode ... │ │
│  │  scanner loop (3s) → unified Agent model → event diff  │ │
│  │  approvals: oneshot waiters + risk assessment          │ │
│  │  local HTTP gateway: 127.0.0.1:47823                   │ │
│  │    /hooks/{provider}   /api/v1/events                  │ │
│  │    /statusline/claude  /api/v1/state /api/health       │ │
│  └────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
              │ read-only                         ▲
              ▼                                   │ HTTP hooks
   ~/.claude  ~/.codex  ~/.dsh  ~/.zcode  ...   any agent
```

- **本地优先**：不登录、不上传、无云端依赖；所有适配器只读本机数据。
- **官方事件优先**：能用 hooks/本地 API 的，不靠猜；文件解析仅做补充。
- **统一模型**：`Agent`、`DeckEvent`、`Approval`、`Integration`、`DashboardSnapshot` 由 Rust 定义，前端只消费同一份 schema。
- **轻量控制**：停止进程前会校验 PID 与进程名；DSH/ZCode 等共享 Host 不提供停止，避免误杀。
- **失联降级**：适配器损坏、目录消失、DB 被占用都只影响单个数据源，不阻塞整个面板。
- **外接监视屏**：设置里启用后，另起一个监听局域网的只读端点（`0.0.0.0:47824` 上的 `GET /device/state`，令牌鉴权），与只绑定回环地址的本地网关相互独立。

更细的设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；界面评审与优化记录见 [docs/DESIGN_REVIEW.md](docs/DESIGN_REVIEW.md)；其他 Agent 的多账号兼容性见 [docs/MULTI_ACCOUNT_COMPATIBILITY.md](docs/MULTI_ACCOUNT_COMPATIBILITY.md)。

---

## 通用 Agent 接入（HTTP）

任何脚本都可以向本地网关上报：

```bash
curl -X POST http://127.0.0.1:47823/api/v1/events \
  -H 'Content-Type: application/json' \
  -d '{
    "provider": "generic",
    "sessionId": "build-42",
    "title": "运行测试套件",
    "status": "working",
    "project": "my-agent",
    "cwd": "/Users/me/projects/my-agent",
    "event": "tool",
    "tokens": {"input": 1200, "output": 340, "cached": 0, "total": 1540},
    "todos": [
      {"id": "t1", "text": "编译", "status": "completed"},
      {"id": "t2", "text": "跑测试", "status": "in_progress"}
    ]
  }'
```

查询当前状态：

```bash
curl http://127.0.0.1:47823/api/v1/state
curl http://127.0.0.1:47823/api/health
```

切换小组件 / 控制台（可用于 Stream Deck、快捷键或硬件按钮）：

```bash
curl -X POST http://127.0.0.1:47823/api/v1/approvals/<approval-id>/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"approved"}'

# 打开完整控制台 / 返回悬浮小组件
curl -X POST http://127.0.0.1:47823/api/v1/ui/dashboard
curl -X POST http://127.0.0.1:47823/api/v1/ui/widget

# 把悬浮小组件停靠到左/右/顶部并收起
curl -X POST http://127.0.0.1:47823/api/v1/ui/dock/left
curl -X POST http://127.0.0.1:47823/api/v1/ui/dock/right
curl -X POST http://127.0.0.1:47823/api/v1/ui/dock/top
```

完整字段与 hook 协议见 [docs/API.md](docs/API.md)。

---

## 安全与隐私

- 本地网关只绑定 `127.0.0.1`，设计上不暴露到局域网/公网；请勿自行端口转发。
- 外接监视屏是唯一对局域网开放的监听，而且默认关闭：在设置里启用后，AgentDeck 才在 `0.0.0.0:47824` 上提供一个只读端点，每个请求都要带配对令牌；令牌由屏幕通过 UDP 发现自动领取，同网段设备也能走同一发现拿到它，所以只应在可信的局域网上使用。它返回会话名称、项目、当前任务、余额和待审批命令的摘要。
- 不读取云端数据、不上传会话内容；transcript 只在本地按需解析。
- 会话记录、prompt、工具输出属于用户隐私；AgentDeck 只在 UI 中展示必要的状态、任务和结果摘要。
- 停止进程前会校验 PID；Claude 额外校验进程名，避免 PID 复用误杀。
- 审批 hook 在 AgentDeck 未运行时**快速失败并放行**（不阻塞 Agent），这是可用性取舍；如果组织要求「监控挂了必须拦截」，请把 hook 改为 `onFailure: "block"` 并自行承担风险。
- 自动安装 hooks 只支持 macOS/Linux；Windows 请手动转发 hook（见 docs/API.md）。

---

## 已知限制 / Roadmap

**当前版本限制**

- 系统通知的按钮动作依赖操作系统；macOS 上两个以上动作可能在「选项」菜单中。提示音仍为规划中。
- macOS 只发布 Apple Silicon（arm64）安装包，暂无 Intel 构建。
- 活动记录当前保存在内存中（最多 240 条），重启后由各 Agent 本地历史重建；持久化仍在路线图中。
- **悬浮小组件窗口本身不抢焦点**（`focusable=false`，保证不打断当前工作）：桌面端键盘/读屏用户请用托盘菜单「打开控制台」操作；浮窗内部的按钮在浏览器预览和获得焦点后可正常键盘操作。
- 主界面采用紧凑仪表密度：正文 12–13.5px、辅助标签 11px；260×360 浮窗与 330×420 限额面板是固定尺寸小面板，数据字号底限 10px（9px 只用于装饰）。若需要更大的界面字号，欢迎反馈。
- 悬浮小组件按当前显示器的工作区停靠（多屏坐标已支持）；跨屏拖拽的落点体验仍待打磨。
- ZCode 账号池通过官方接口主动查询 5 小时/周额度、重置卡和订阅到期日；订阅到期日自动读取，无需手动填写。
- DSH 余额需要通过本机 DSH 登录凭据请求平台接口；凭据失效时只显示会话 token，不影响监控。
- Claude Code / Codex CLI 的解析基于官方文档、上游源码与合成样本，开发机未安装这两个工具；真实机器上仍建议先观察一轮。
- 不同版本的文件格式可能变化；适配器全部采用防御式解析，失败时降级为「未检测到/部分可用」，不会崩溃。
- Gemini CLI 官方已宣布迁移到 Antigravity CLI；适配器保留存量支持。
- Cursor 仅做安装检测，未读取 IDE 数据库。
- 外接监视屏是实验性的：只有一套 ESP8266 + ST7789 固件（`firmware/`），已在 NodeMCU 上点亮，配网引导、文字界面和自动发现都联调通过；其他屏幕需要自己适配。
- 自动更新不校验 SHA256（只接受 GitHub Releases 官方地址）；下载后可对照发布页的 `SHA256SUMS.txt` 自行校验。Linux AppImage 通过应用内更新下载后需要手动 `chmod +x`。
- 快照仍为每 3 秒全量推送、列表无虚拟化；功能与正确性优先，常驻占用的优化排在 1.x。

**Roadmap**

- 活动持久化与跨启动历史
- 快照增量推送与列表虚拟化（降低常驻 CPU / 内存）
- 界面字号缩放（100% / 110% / 125%）
- 外接监视屏的更多形态：e-ink、状态灯、Touch Bar
- 移动端只读 Web UI（局域网配对）
- 简单任务下发与多 Agent 编排
- 更多 Agent 适配器（Kimi CLI、Qwen Code、Aider、Amp…）
- 其他 Agent 的账号管理：OpenCode 原生多账号、Claude Code/Codex profile 切换（见兼容性文档，暂不冒充无感切号）
- Windows 一键 hook 安装器
- 团队共享的只读看板（可选，默认不做云同步）

---

## 测试与验证

**1.0.0 发布前验证（2026-12-10，Windows 11 本机）**

- 前端：`pnpm typecheck` 通过；`pnpm test` → **21 files / 244 tests passed**；`pnpm build` 通过（主包 gzip ≈ 167 KB）
- Rust：`cargo test --manifest-path src-tauri/Cargo.toml --lib` → **146 passed / 1 ignored / 0 failed**；`cargo fmt --check` 通过
- 布局回归：1920 / 1440 / 1280 / 1080 四档 × 6 个页面 + 260×360 悬浮窗 + 330×420 限额面板截图；发布门禁脚本断言无横向溢出、无 <24×24 命中区、关键文字对比度 ≥4.5:1、导航 `aria-current`、表格/对话框语义、模态焦点陷阱
- 交互回归：键盘 Tab/Enter/Esc、审批两次确认、设置未保存拦截、只读模式、命令面板方向键、断流重连与错误屏
- 外接监视屏固件：`python firmware/tools/preview.py <输出目录>` 在主机上渲染全部 24 屏并自检通过；已用 `arduino-cli --libraries firmware/libraries` 为 NodeMCU 编译并烧录，串口确认固件启动。编译时会检查 TFT_eSPI 是否为随附的 ST7789_2 版本：库管理器安装的默认 ILI9341 版本现在会直接编译失败并提示换用随附副本

**历史实测记录**

- macOS 生产构建（v0.10.x 实测）：
  - 启动默认只出现 18×150 的竖向贴边小组件，未聚焦时悬浮也能展开（全局光标轮询）
  - 待审批到达时自动展开为 260×360，8 秒无交互自动收起
  - 拖到左/右/顶部后分别收起为 18×150 / 240×24；停靠接口实测通过
  - 原生通知已注册（bundle id `com.agentdeck.desktop`），通知带「批准 / 拒绝」动作
  - 小组件 ↔ 完整控制台切换正常，关闭控制台回到小组件
  - DSH 账户余额（¥ 实时）与 ZCode 计划 token 余额已在生产包中验证
- Windows 11 生产构建实测（v0.10.5，2560×1440 @125%）：
  - 收起悬浮条与悬浮展开面板的右边缘都与屏幕右边缘重合（无额外留白）
  - 托盘左键与右键菜单打开限额面板的位置一致；面板位于任务栏上方，不遮挡托盘，内容高度变化后底边不移动
  - 原生标题栏为 `#06080c` 深色，文字 `#e9eef7`，与控制台融为一体
  - `setup.exe` 静默安装/卸载通过，安装后 `/api/health` 返回对应版本号
- Linux x64：CI 在 Ubuntu 24.04 上构建 `.AppImage` 与 `.deb` 成功；AppImage 为 x86-64 ELF，deb 为合法 ar 包，哈希与 `SHA256SUMS.txt` 一致
- 本机真实数据：DSH 父子会话分组、ZCode 会话读取已验证；其他未安装工具由合成 fixture 单测覆盖

## 开发

```bash
pnpm install
pnpm typecheck          # TypeScript 类型检查
pnpm build              # 前端生产构建
pnpm test               # Vitest（如需）
cd src-tauri
cargo test --lib        # Rust 适配器/状态机测试
cargo clippy --all-targets
```

目录：

```text
src/                     React UI（views / components / lib / demo / widget 浮窗 / quota 限额面板）
src-tauri/src/
  model.rs               统一数据模型
  adapter.rs             Adapter trait / ScanContext
  adapters/              Claude / Codex / DSH / OpenCode / ZCode / Gemini / Cursor
  state.rs               聚合状态、审批等待、事件 diff
  ingest.rs              本地 HTTP 网关 / hooks / statusline
  display.rs             外接监视屏的局域网状态端点 /device/state
  scanner.rs             3s 轮询调度
  control.rs             停止/打开目录等轻量控制
  integrations.rs        Claude hooks 安装/卸载、备份、端口同步
  zcode_pool.rs          ZCode 账号池 + Anthropic 兼容代理
  deepseek_pool.rs       DeepSeek 余额池 + OpenAI 兼容代理
  provider_pool.rs       Kimi / MiniMax / GPT / Claude API Key 池
  sync.rs                GitHub Device Flow + 加密 Gist 同步
  commands.rs            Tauri 命令
  windows.rs             悬浮小组件 / 控制台 / 限额面板 / 托盘图标
docs/                    架构、API、截图
firmware/                外接监视屏固件（ESP8266 + ST7789，Arduino 草图）
research/                各 Agent 数据格式调研（含证据与边界）
```

---

## 参与贡献

欢迎提交 issue 和 PR。开发、测试与新增适配器的约定见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要开公开 issue。

## 第三方商标

界面中的 Claude Code、Codex CLI、DeepSeek Harness、OpenCode、ZCode、Gemini CLI、Cursor 等 Logo 仅用于标识对应产品，商标归各自所有者；素材来源与使用说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## License

MIT（可自行修改，保留来源说明即可）。
