# AgentDeck 外接监视屏固件

一块小屏幕放在桌面上，显示 AgentDeck 里的进度、余额、任务和审批。硬件是一块 ESP8266（NodeMCU）驱动 240×240 ST7789 屏的板子；固件在 `AgentDeckDisplay/`，屏幕驱动使用随附的 TFT_eSPI 最小副本（与原厂固件同一驱动），其余是 ESP8266 核心自带的库。

![六个页面与各类提示界面，由主机侧渲染](screens.png)

> **状态**：已在 NodeMCU 上烧录点亮：配网引导、六个状态页面和自动发现都跑通。屏幕方向、反色和 SPI 速度分别由 `board.h` 与 TFT_eSPI 的 `User_Setup.h` 控制，见[屏幕不对时](#屏幕不对时)。

## 它怎么工作

```text
AgentDeck（电脑）                              监视屏
  设置 → 外接监视屏                          上电连上 WiFi 后
  UDP 47824        ◄────────────────────────  AGD1 DISCOVER AgentDeck-XXXX
                   ────────────────────────►  AGD1 OFFER 地址 端口 令牌 电脑名
  监听 0.0.0.0:47824 ◄─────────────────────  每 5 秒 GET /device/state
                                               Authorization: Bearer <令牌>
```

- **屏幕自己找 AgentDeck。** 连上 WiFi 后向局域网广播，AgentDeck 单播回应地址、端口和令牌，屏幕存下来；换 WiFi、电脑换 IP 或配对被解除，屏幕会重新发现，不用人工填地址。
- **多台电脑时由你选。** 局域网里有几台电脑开着 AgentDeck，就会收到几份回应；只有一份时直接配对，多于一份时屏幕提示「请选择连接的电脑」，并给出自己的地址，用手机打开后从列表里点一台，屏幕记住这台。
- **显示什么由 AgentDeck 决定。** 每一帧里都带着当前的显示配置（页面、顺序、每屏停留时长、固定显示的页面），屏幕照着显示。在设置里改完并保存，下一次轮询就生效，不用碰设备；在弹窗里关闭的页面不会出现在 `cfg.pages` 里，屏幕不会轮播它，固定页如果被关闭也会退回到轮播。
- **列表页自动翻页。** 进度、任务、余额每屏 3 行，审批每屏 2 张卡片；一屏停留时间到后显示同一页的下一屏，一页翻完再轮播到下一页。页脚右侧用 `1/3` 这样的小字标出当前是第几屏，圆点仍在中间，断线提示在左边。
- **时钟页带天气。** 在 AgentDeck 里设置了城市后，时钟页在日期下面多一行「城市 天气 24°」（天气由 WMO 天气代码换成 晴 / 多云 / 阴 / 雾 / 雨 / 雪 / 雷雨 等短词）；没有天气数据时这一行不占位，下面的状态行上移，版面仍然平衡。
- **一屏只看一件事。** 整个界面只用随附的一种 12px 像素字体，按 12 / 24 / 48 / 60 四档字号排版：12px 写正文和标签，24px 写重点，48px 只给总览和审批页的大数字，60px 只给时钟。背景纯黑，列表页最多三行内容，四种状态颜色只出现在数字或状态词上；进度条是黑底、白色填充和 25/50/75 刻度，百分比的边界不依赖颜色也能看清。总览的状态格和审批卡片是纯黑加 1px 描边，在屏幕上不会被垫成浅灰。没有网格、圆环、扫描线和飘动动画。页头和页脚各一条 1px 细线，页头左侧是页面名、右侧是时间，页脚是轮播圆点、断线提示和分页序号。界面没有动画，只在数据、页面、分页或分钟变化时重绘。
- **屏幕只是读。** 端点只有一个，请求必须带自动领取的配对令牌；设备上存的只有 WiFi 和这一组地址、令牌。
- **显示不了时说明原因。** 找不到 AgentDeck、等待第一帧、AgentDeck 没有响应、没有勾选任何页面、WiFi 断开，各有对应的界面，并把能改设置的地址写在屏幕上。

## 烧录

1. 安装 [Arduino IDE 2](https://www.arduino.cc/en/software)。
2. 在首选项的「其他开发板管理器地址」里填 `https://arduino.esp8266.com/stable/package_esp8266com_index.json`，然后在开发板管理器里安装 **esp8266**。验证过的版本是 3.1.2。
3. 把 `firmware/libraries/TFT_eSPI` 整个目录复制到 Arduino 的 `libraries` 目录（通常是 `文档/Arduino/libraries`）。如果之前从库管理器装过 `TFT_eSPI`，先把它删掉或移走——IDE 会优先用那一份，而它的默认 `User_Setup.h` 是 ILI9341 驱动，烧录后屏幕不亮。用 `arduino-cli` 时改为加 `--libraries firmware/libraries`。
4. 打开 `firmware/AgentDeckDisplay/AgentDeckDisplay.ino`。
5. 在「工具 → 开发板」里选 **NodeMCU 1.0 (ESP-12E Module)**，其余选项保持默认（CPU 80 MHz、Flash 4MB）。
6. 插上 USB，选好端口，点「上传」。

屏幕驱动用的是随附的 TFT_eSPI 最小副本（`firmware/libraries/TFT_eSPI`，FreeBSD 许可），与原厂固件同一套 ST7789 初始化；不需要在库管理器里另装。其余都是 ESP8266 核心自带的库。

编译时报 `fatal error: ESP8266WiFi.h: No such file or directory`，是开发板选成了 ESP32 / ESP32-C3：这块固件只支持 ESP8266，回到第 4 步选 **NodeMCU 1.0 (ESP-12E Module)** 再上传。

占用（核心 3.1.2，默认选项）：闪存 589 KB / 1 MB（56%），RAM 里的全局变量 49 KB / 80 KB（61%）。

## 配对

1. 在 AgentDeck 里打开 **设置 → 外接监视屏**，打开「启用状态推送」并保存。地址和令牌不用复制。
2. 给设备上电。屏幕先显示「配置监视屏」和四步说明：连热点、打开 `192.168.4.1`、选 WiFi、保存；热点名形如 `AgentDeck-1A2B`。
3. 用手机或电脑连接这个热点，配网页面会自动弹出；没有弹出就打开 `http://192.168.4.1`。
4. 按屏幕上的步骤选 WiFi、填密码，点「保存并连接」。设备重启并连上网络后，屏幕显示「正在查找 AgentDeck」，收到回应就开始显示。

地址和令牌由 AgentDeck 在发现回应里下发并存在设备上。每块屏幕在 AgentDeck 的「设置 → 外接监视屏」里有自己的一条记录（名字、地址、最后轮询时间）和自己的令牌：

- **解除配对**：只让这一块屏幕的令牌失效，屏幕下次轮询被拒后重新发现，需要再配对一次；其它屏幕不受影响。
- **开放配对 2 分钟**：局域网里有多台电脑时，先关掉其它电脑的「允许新屏幕自动配对」，只在要连的那台上点这个按钮，新屏幕就只会连到这一台。
- **允许新屏幕自动配对**：默认关闭；一台屏幕都没有时仍然会自动接收第一块。

之后要改 WiFi，在设备的局域网地址上打开同一个页面，例如 `http://192.168.1.23`；屏幕连不上 AgentDeck 时会写出这个地址。页面只改 WiFi，密码留空表示保持不变，也不会显示已保存的密码。

设备回到配网模式的几种情况：

- 改了 WiFi 或 WiFi 密码：连不上时，设备开热点等待重新配置。
- 网络断开超过 10 分钟：设备开热点，不用断电重启就能改设置。
- 连上 WiFi 后 5 分钟还找不到 AgentDeck：设备重新开热点，方便检查 WiFi；AgentDeck 启动后也会在下一轮广播里被找到。
- 设备里已有 WiFi 设置时，热点最多开 10 分钟，然后设备会重新尝试已保存的网络，以防只是路由器暂时断电。

找不到 AgentDeck 时屏幕提示「正在查找 AgentDeck」；确认电脑上的 AgentDeck 已启动、和屏幕在同一局域网，并在 Windows 防火墙里允许 AgentDeck 的专用网络访问：TCP 状态端口（默认 `47824`）和 UDP 发现端口 `47824` 都要放行。发现端口固定，状态端口可以在设置里改。

## 引脚

按这块板参考固件里的接法：

| 信号 | NodeMCU | GPIO |
| --- | --- | --- |
| SPI 时钟 | D5 | 14 |
| SPI 数据 | D7 | 13 |
| 片选 | D8 | 15 |
| 数据 / 命令 | D3 | 0 |
| 复位 | D4 | 2 |
| 背光 | D1 | 5 |

时钟和数据线必须接在 ESP8266 的硬件 SPI（D5、D7）上。引脚在 `firmware/libraries/TFT_eSPI/User_Setup.h`（驱动实际读取）和 `board.h`（对照）里各有一份，改动时要保持一致；旋转和反色在 `board.h`，SPI 频率在 `User_Setup.h`。

## 屏幕不对时

| 现象 | 改哪里 |
| --- | --- |
| 整屏颜色反了，底色发白 | `board.h` 的 `kPanelInvert` 改成 `false` |
| 画面上下颠倒 | `board.h` 的 `kRotation` 改成 `2` |
| 画面转了 90° | `board.h` 的 `kRotation` 改成 `1` 或 `3` |
| 画面错开一条，首尾相接 | 先试 `kRotation` 0–3；仍错开时核对 `User_Setup.h` 的 `TFT_WIDTH` / `TFT_HEIGHT` 是否为 240 |
| 有噪点或条纹 | `User_Setup.h` 的 `SPI_FREQUENCY` 改成 `15000000` |
| 烧录后整屏黑，但热点或串口正常 | Arduino IDE 用了库管理器安装的 TFT_eSPI（默认 ILI9341、默认引脚）；删掉它，改用随附的 `firmware/libraries/TFT_eSPI` 后重新编译 |
| 完全不亮，但热点能搜到 | 先确认背光是低电平有效（GPIO5 拉低），再核对上表引脚 |
| 开机一直黑屏，热点也搜不到 | 固件没有正常启动，重新上电并检查串口 115200 的输出 |

## 不接硬件看界面

`tools/preview.py` 把草图里与硬件无关的部分编译到本机，跑一遍自检，并把每一屏画成 PNG（共 24 张：六个页面、空状态、分页帧和各类提示界面），最后拼成一张 `sheet.png`：

```bash
python firmware/tools/preview.py <输出目录> [--feed <保存下来的 /device/state 响应>]
```

需要一个 C++17 编译器，默认用 `$CXX` 或 `c++`，`--cxx` 可以指定。用 MSVC 时要在加载了它环境变量的终端里运行，比如「x64 Native Tools 命令提示符」，或先执行 `vcvars64.bat`。

自检覆盖：日历换算、UTF-8 文本、帧解析（含天气可选块、残缺和超出上限的帧）、设备设置的存储与校验、地址解析、页面轮播（含分页把多屏拉平后的顺序和固定页自己的分屏），以及分带绘制与整帧绘制逐像素一致（含带天气的时钟页）。

## 文件

```text
AgentDeckDisplay/
  AgentDeckDisplay.ino      入口
  board.h                   引脚对照、旋转和反色
  device.cpp                主循环：连 WiFi、查找 AgentDeck、轮询、决定屏幕显示什么
  discovery.cpp             广播查找 AgentDeck，取回地址、端口和令牌
  feed.cpp                  向 AgentDeck 请求一帧
  setup_portal.cpp          配网页面：热点门户，以及局域网上的设置页
  st7789.cpp                TFT_eSPI 包装：初始化、清屏、把每一条横带写进屏幕
  rotation.cpp              轮播：现在该显示哪一页的哪一屏
  notices.cpp               页面之外的提示界面
  pages.cpp                 六个页面（含分页与时钟页天气）
  deckjson.cpp              帧解析器
  deckmodel.h               一帧的内容
  config_store.cpp          设备自己的设置（WiFi、地址、令牌）和存储格式
  render.h  canvas.h        分带绘制
  text.cpp  pixelfont*.cpp  像素字体与文字绘制
libraries/
  TFT_eSPI/                 ST7789 驱动（原厂同款，FreeBSD 许可的最小副本）
tools/
  preview.py                主机侧渲染与自检
  build_font.py             由 Fusion Pixel Font 生成字体表
licenses/                   字体许可（SIL Open Font License 1.1）
```

与硬件无关的部分都是纯 C++，`preview.py` 编译的正是这些文件。字体表在设备上放在闪存里，只能整 32 位读取，所以一律通过 `pixelfont.h` 里的读取函数访问，不直接按下标取。
