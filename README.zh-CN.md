# cccodroid

[English](README.md) · **简体中文** · [QQ 交流群 1062538743](#交流与参与) · [Discord](https://discord.gg/jE6KW8kwpe) · [讨论区](https://github.com/greyoak111/cccodroid/discussions) · [参与开发](CONTRIBUTING.zh-CN.md)

**在安卓手机上运行 Claude Code 的开发启动台。** 不 root、不换系统、不走 chroot / proot / 虚拟机。

[![版本](https://img.shields.io/github/v/release/greyoak111/cccodroid?color=c96442&label=版本)](https://github.com/greyoak111/cccodroid/releases/latest)
[![下载](https://img.shields.io/github/downloads/greyoak111/cccodroid/total?color=c96442&label=下载)](https://github.com/greyoak111/cccodroid/releases)
[![星标](https://img.shields.io/github/stars/greyoak111/cccodroid?color=c96442&label=星标)](https://github.com/greyoak111/cccodroid/stargazers)
![Android 8.0+](https://img.shields.io/badge/Android-8.0%2B-3ddc84)
[![许可](https://img.shields.io/github/license/greyoak111/cccodroid?label=许可)](LICENSE)

<p align="center"><img src="docs/assets/hero.jpg" width="880" alt="cccodroid 在平板上：侧栏、带输入框的首屏，以及列着 Blender、Godot、Cloudflare 等可装工具的组件页"></p>

<p align="center">
  <a href="https://cccodroid.net/dl/cccodroid.apk"><b>下载安装包</b></a>（国内直连）
  &nbsp;·&nbsp; <a href="https://github.com/greyoak111/cccodroid/releases/latest/download/cccodroid.apk">GitHub 下载</a>
  &nbsp;·&nbsp; <a href="#安装">安装说明</a>
</p>

安卓底层本来就是 Linux 内核。只要工具能在这套内核上原生跑起来，手机就能直接用来做 AI 辅助开发：
写代码、编译 C/C++、跑 Python / Node、打 APK、用 git 推送，全部在手机上完成。

> cccodroid 是第三方项目，与 Anthropic 无关。它运行的是 **官方原版 Claude Code**：
> 安装时从 Anthropic 官方渠道下载（官方连不上时，改从 npm 镜像取 Anthropic 发布的同一份文件），按官方清单校验 sha256，不做任何修改。


## 为什么

在手机上用 AI 干活，模型要真正动手（跑代码、改文件、打包）时，通常得把任务送进云端沙箱，手机只是一块显示屏。
cccodroid 让执行回到你自己的设备上：云端只负责模型推理，代码、文件、工具链都留在本地，环境不会随会话销毁，还能直接触达设备本身。
这套做法不绑定某一个代理，任何能在 Linux arm64 上运行的命令行 AI 代理都能这样搬上手机。

详见 **[设计哲学](docs/design-philosophy.zh-CN.md)**。

## 能做什么

<p align="center"><img src="docs/assets/gallery.jpg" width="880" alt="四张手机界面：可选组件、新建定时任务、通用设置（外观与字体）、内置帮助"></p>

- **官方 Claude Code + 图形界面**：对话、流式输出、思考过程、工具调用、文件浏览器、历史会话。
  - 生成中发的消息停在对话末尾、标「排队中」；点「立即发送」递进正在跑的这一轮，不打断。**停止键只管停止**：排队的消息挂起，不会自动发出。
  - `/compact`、`/context` 等内置命令的结果当场显示。
  - 每条回复带生成计时，生成中实时跳动，结束后定格为总用时。
  - **顶栏留白**：右上角平时只有一个 ⋯，点一下文件、终端、浏览器、命令面板、新会话依次滑出，再点收回。界面偶尔滑不动时，长按顶栏标题就能重建页面。
  - **外观与字体**：配色有原生、「求索」「逐月」「构成」「拾色」五套，深浅可选，也能跟随系统（状态栏一起换），启动页、首次安装页和应用内浏览器跟着走。字体是自带的，不受手机系统字体影响：界面用 Inter 和思源黑体，回复正文默认用衬线的 Spectral 和思源宋体；设置里能换界面字体、回复字体（衬线 / 无衬线）和字号（小 / 中 / 大 / 特大）。代码和终端用等宽字体 CC Mono。
  - **界面动效**（0.4.11 起）：侧栏、菜单、整页、面板进出都交代清楚从哪来、回哪去，按弹簧手感做，去程回程对称；侧栏跟着手指横滑拉出、推回。只动位置和透明度，流式输出和长列表不加，旧手机也不拖。回复正文按匀速一截一截吐出来，厂商一口吐一大段时不再一顿一顿地跳。设置 → 通用 → 界面动效可以跟随系统、开或关。
  - 你的消息靠右、回复铺满，像桌面版一样；两段回复之间的工具调用收成一行「N 个步骤」，点开看每一步，有待确认 / 失败的组自动展开。每条回复下面可**复制**（Markdown 原文）、**转发**（系统分享面板）。回复里的表格、任务清单、LaTeX 公式和代码高亮都能正常显示。
  - **内置帮助**（侧栏「更多」→「帮助」）：完整的使用说明与进阶指南，带小节目录跳转，中英两版。旁边的「更新日志」就是每一版的发布说明，能搜索。
  - **平板横屏 / 折叠屏展开**：按窗口宽度自动变成两栏（对话 + 右侧工作区）或三栏（再加常驻侧栏）。文件、查看器、终端、应用内浏览器都开在右侧，不盖住对话；分隔条可拖。手机竖屏和窄分屏与以前一样。**折叠屏适配（实验）**：分栏对齐折痕，半开立着时输入框挪到折痕下面，三折叠一扇一栏。
  - **切到后台不丢活**：一轮跑完、或 Claude 等你确认时发系统通知（不弹横幅；通知里只有「拒绝」和「打开查看」，放行必须回到应用看完整命令）。应用被系统杀掉后重开，没跑完的那一轮会标明「被中断」并给「继续」按钮，排队的消息也都还在。
  - **会话管理**：侧栏「对话」页能搜内容、按条件筛，常用的对话可以置顶；删除先进回收站（30 天内可恢复）；可逐条勾选或全选，打包导出成 zip，用系统的「保存到」存到任意位置或直接分享；在另一台设备上导入就能接着聊。
  - **终端**（顶栏）：真正的终端，可开多个标签，跑的是 Claude 用的同一个 bash 与工具链 —— hx（Helix）、less、top、git 等都能用。底下一排补上手机键盘没有的键（Esc、Tab、粘住的 Ctrl / Alt、方向键、Home / End、PgUp / PgDn、粘贴、字号）；「文本视图」可长按选择复制输出。关掉面板终端照样在跑，回来时回放输出。
  - **文件查看 / 编辑器**（从文件浏览器打开）：文本、代码直接改、直接存 —— 打开之后磁盘上的文件被改过（比如 Claude 改了），保存前会先问你，不会悄悄覆盖。Markdown 渲染显示，可切到编辑；图片适应屏幕，点一下看原始大小；压缩包能直接翻目录、预览里面的文件、按需解压，APK 可交给系统安装器。PDF 用 [pdf.js](https://mozilla.github.io/pdf.js/) 渲染（含中日韩文字与带密码的文件），翻到哪页才画哪页；装上 PDF 工具箱组件后，还能在本地合并、提取页面、拆成单页、旋转、压缩和转图片，不经过 Claude。Word、Excel 直接看，PPT 和旧版 doc 装了 LibreOffice 组件后转成 PDF 看。`.html` 文件直接显示成网页，同目录（以及上级目录）里引用的 CSS、JS、图片都能加载，文件一改自动刷新，Claude 写的网页小游戏点开就能玩。右上角是**分享**：交给系统分享面板，发到别的应用。
  - **开发者工具**（0.4.14 起）：预览 HTML 和应用内浏览器都能打开内置的 [Eruda](https://github.com/liriliri/eruda)（元素、控制台、网络、存储），不联网。开着时还能「选取元素」：点一下页面上的某一块，它的选择器和一小段 HTML 就放进输入框，接着告诉 Claude 要怎么改。
  - **拿 Markdown 写东西**：编辑时公式、代码块就地排好，光标移过去才露出源码；字数随改随算，没保存的草稿自动存着。几百万字的长稿也能打开、能改（上限 16 MB），预览只排屏幕附近那一段，滑动不卡。
  - **git 面板**（从文件浏览器或编辑器打开）：看改动、历史和逐行对比，勾上文件写一句说明就能提交；也能撤销改动、切换或新建分支、拉取和推送。
  - **输入栏下面直接换**模型、思考强度和权限模式；新对话首屏也能先挑好项目和型号再开口。
  - `/goal 完成条件` 让 Claude 一轮接一轮干到条件满足，输入框上方显示检查了几次、用了多久。用 Claude 账户或 API Key 时，长会话闲置快一小时会先自动压缩一次，回来接着聊少占额度、少花钱；上下文压到哪儿开始压缩，在接口与型号页拖一下就能调。
  - **回退到这里**：每条你发的消息下面都能回退，只撤销 Claude 改过的文件，或者截到这条之前另开一个会话重新问；也能从任意一条回复**分叉**，另起一个会话接着聊，原会话不动。Claude 干长活时列的**任务清单**显示在输入框上方，子代理单独一张卡，每个一行看状态和正在干什么，谁为什么事联系了谁也记着，交代和汇报存成项目里的文件；后台在跑的命令也列在那里，多个时收成一行，点开看全部、可逐个停止。
  - **脉络**（侧栏，0.4.10 起）：把会话之间的分叉、续写、回退画成一张地铁图（也能切成缩进树），一眼看出哪个会话是从哪来的；每个会话自动建档、编号，点站点直接跳到那一章。旧会话可以一键补档，第一次打开有导览教怎么看。
  - **附件**：＋ 面板上排是附加文件、拍照、截屏、浏览文件。拍照直接开系统相机，照片缩到长边 2048 像素、转正后附上；截屏走 Shizuku，长按「截屏」是 5 秒后截，趁这几秒切到要截的应用。别的应用里「分享 → cccodroid」也能直接变成附件。
  - 往上翻长对话时右下角出一个 **↓ 圆钮**，点一下回到最新消息；翻着的时候有新输出，钮上会亮一个点。
  - **回复里的路径能点**：像 `/storage/emulated/0/…/report.pdf`（或 `file.js:12`）这样的绝对路径，点一下就在查看器里打开；目录则打开文件浏览器。已要求 Claude 一律写完整路径。读写文件的工具卡片上也有 ↗ 按钮。
  - **应用内浏览器**（顶栏地球按钮）：回复里的网页链接直接在应用里打开，看本机开发服务 `http://127.0.0.1:<端口>/` 很方便；宽屏时开在右侧工作区，边看网页边看对话。用的是系统 WebView，不额外下载任何东西；登录授权页仍交给系统浏览器。
  - 界面 10 种语言：简体中文、繁體中文、English、Français、Español、Русский、العربية（从右到左）、日本語、한국어、Bahasa Indonesia（机翻初稿，欢迎校对）。
- **项目与定时任务**（0.3.13 起）：
  - 一个项目就是一个工作目录，加上它的 CLAUDE.md 和默认的接口、型号、思考强度、权限；会话按目录自动归到项目下。
  - 项目记忆有只读查看器，能直接看 Claude 记下的用户偏好、项目约束和长期事项，不必去私有目录翻文件。
  - 定时任务让 Claude 按时干一件事：每天、每周、每月、每隔几小时、只跑一次，或者直接写 cron；由系统闹钟准点叫醒。可以限定只读、只改这个项目或只用哪些工具，设单次花费和时长上限、每天的总额。跑的时候没人看着，凡是需要你确认的操作一律拒绝。
- **用量与额度**：顶栏上下文线的后半截直接显示当前接口还剩多少——账户登录是 5 小时与每周额度，DeepSeek、Kimi 等是余额；快用完时提醒。「用量」页记对话次数、活跃天数、常用模型，每月一张月报图，可以保存或分享；只记次数和用量，不记内容。
- **工具包按模块装**（扩展 → 工具包模块，0.3.9 起）：开发工具包分成基础、命令行工具、C/C++ 编译、Java 与安卓打包、图形库、音视频、文档与数据、Go、Node.js、Rust、Haskell 等按需模块，首次安装时勾选，之后随装随卸。每块写明用途、主要命令、大小、依赖和被谁用着；在终端敲一个没装的命令会提示它在哪块。从 0.3.8 及以前升级会装上全部模块，功能一样不少。
- **可选组件**（扩展 → 可选组件）：体积大的工具不随应用安装，用得上再下载。每个组件包都对应特定版本的工具包，装之前先核对 SHA-256 和逐文件清单，卸载干净。
  - **浏览器组件（无头 Chromium）**：让 Claude 在后台打开网页：截图、导出 PDF、取渲染后的页面、用 puppeteer-core 操作网页。附带一个技能，告诉 Claude 怎么用；具体版本、下载量和安装大小以签名索引为准。
  - **社区组件**：还可以装 [cccodroid-components](https://github.com/greyoak111/cccodroid-components) 仓库里的组件。开发：GitHub CLI（gh）、Godot（无头运行 / 导出 APK）、Graphviz / PlantUML 画图、Hugo 建站、逆向分析（rizin、binwalk）；图像影音：Blender（无头合成 / 渲染，3D 走 GPU）、LilyPond（乐谱排版）、音乐制作工具链；办公：LibreOffice、Pandoc、PDF 工具箱、OCR（简繁中英）、LaTeX（Tectonic，支持中文）；AI：llama.cpp、OpenAI 桥（预览，把 OpenAI 兼容接口转成 Claude Code 能用的接口）；3D 与科学计算：OpenSCAD、GNU Octave、科学计算 Python（numpy / scipy / matplotlib）；电子设计：ngspice / gnucap、Icarus Verilog / Yosys；GPU：骁龙驱动（Vulkan / OpenGL / OpenCL）、Mali 驱动、GPU 跑分；网络：Cloudflare（wrangler）、rclone、QQ 机器人（原生 NapCat / SnowLuma，OneBot v11）。见[完整列表](https://github.com/greyoak111/cccodroid-components/blob/main/README.zh-CN.md#组件列表)。索引带 ed25519 签名，核对不过不装；社区组件标「社区」，没有任何验证记录的构建会在安装前提示。
  - **自定义组件**：市场里没有的 Linux arm64 程序可以自己导入（单个程序或 .tar.gz / .zip），自动认出它是 glibc、安卓原生、静态程序还是脚本，缺的库从 Termux glibc 仓库补上；装好就是一条命令，Claude 和终端都能用。来源由你自己负责。
- **多种接入方式**：
  - Claude 账户登录：应用内完成，浏览器授权后自动回到应用。账户卡片显示 5 小时额度与每周额度的占用和重置时间（取自 Claude Code 每轮自己回报的数据，应用不拿你的凭据去查任何东西）。
  - Claude API Key。
  - 各家模型厂商的官方 Anthropic 兼容接口：DeepSeek、智谱 GLM、通义千问、Kimi、MiniMax、火山方舟（豆包）、小米 MiMo、阶跃星辰、百度千帆、腾讯混元、美团 LongCat、xAI Grok、Meta Muse。
  - **Kimi Code Plan / MiniMax M Plan**：订阅套餐另有独立入口，填自己的 API Key，两者都可读取套餐额度。预置只保存地址和接入方式，不提供或代付订阅。
  - 可以继续添加任意第三方兼容接口。
  - **OpenAI 协议**（只给 `/v1/chat/completions` 的服务）：扩展 → 可选组件 → 装「OpenAI API 本地协议桥」，装好点「配置」填 API 地址、Key、模型。桥在本机做协议翻译，模型仍在远端，额度和 Key 都是你自己的。
  - 端侧小模型：装上 llama.cpp 组件，就能用本机跑的小模型聊天，不联网、不花钱。手机算力有限，干活还是交给云端模型。
  - **每个对话各用各的**：设置里的接口、型号、思考强度是默认值；在对话里单独选过的，只改这个对话。好几个对话可以同时跑，比如一个用 Claude 账户、一个用 DeepSeek，互不影响。
  - 进阶配置可为主会话和子代理分别透传 `promptCacheTtl` / `subagentPromptCacheTtl`（`5m` / `1h`）；这是配置字段，不是图形设置项。
- **完整的开发工具链**（取自 [Termux](https://termux.dev) 官方仓库，构建方式与锁文件格式见 [devkit/README.md](devkit/README.md)，逐包版本与完整清单见对应工具包 Release 的 `devkit.lock.json`）：
  - C/C++：clang 21 / lld、make / cmake / ninja、gdb / strace，另有 Autotools、Perl、bison / flex、libtool、ccache 等构建工具。
  - 语言：Python 3.14（pip、venv、uv / ruff）、Node 26（npm、npx）；Go、Rust（rust-analyzer）、PHP、Ruby、Lua、Erlang / Elixir、Haskell（GHC / cabal）等按模块安装。
  - 安卓构建：OpenJDK 21、aapt2 / d8 / apksigner，可以在手机上打 APK。
  - 版本控制与网络：git / git-lfs、ssh、curl；tmux 可管理长时间运行的终端会话。
  - 音视频：ffmpeg 9（x264 / x265 / VP9 / AV1 / Opus…），支持手机硬件编码（`h264_mediacodec` / `hevc_mediacodec`，具体能力以设备探测为准）。
  - 命令行工具：rg / fd / bat / jq / sqlite3 / typst / ImageMagick… 交互式 bash 里 tab 补全可用；`hx-grammar` 只装你要的 Helix 语法；typst 开箱就能找到系统中文字体。
  - 还缺什么，终端里 `pkg install` 从 Termux 仓库装，`pkg verified` 列出实测能用的包。
- **系统权限（可选）**：集成 [Shizuku](https://shizuku.rikka.app)。终端里用 `priv '<命令>'` 以 shell 身份执行 pm / am / settings / logcat / screencap 等。
  - 设置页一键安装并激活：从 Shizuku 官方 Release 下载（核对官方签名证书），用系统安装器装好；
    再经「无线调试」激活，不用电脑。配对码在常驻屏幕顶部的通知里填，配对框不用关，也能一键分屏打开系统设置。
  - 激活后重启手机，cccodroid 会自己打开无线调试、重新激活 Shizuku（需连着 Wi‑Fi）；可选的无线 ADB 保活能在 Wi‑Fi 切换后自动重连，关闭开关会还原端口与调试状态。
  - 已到期的特权命令固定授权可在确认框内经系统验证直接续期；设备与权限页在同一次停留期间复用验证结果，不反复弹窗。
- **设备工具（默认关）**：在 设置 → 设备工具 里打开后，Claude 能发通知、读写剪贴板、把文件分享到别的应用、打开链接或应用、看电量和网络；读屏与点按要用无障碍，单独一档。实现上是一个给 Claude 的 MCP 服务器，经 Priv 调用系统能力。打开日历、邮件这类只把内容填好，保存、发送由你自己点。
- **大文件分享**：共享存储里大于 512 MB 的文件走零拷贝、只读授权，不把整份文件再复制进私有目录；授权 24 小时后失效，接收方只能读你明确分享的那一份。
- **内存管家（默认关）**：跑编译、渲染这类重活前，经 Shizuku 停掉白名单以外的后台应用，跑的过程中谁复活就再停谁；你正在看的、分屏的、挂着前台通知的都不碰。终端里用 `cc-mem run -- 命令`。怎么看内存、怎么排查见 [docs/memory-management.zh-CN.md](docs/memory-management.zh-CN.md)。
- **工作岛（实时状态，默认关）**：不必另装伴侣应用。Android 16+ 用系统 Live Updates 显示当前动作、计时和清单进度；其他机型可选悬浮胶囊，或用普通进度通知兜底。旧版社区伴侣应用仍保留兼容。见 [docs/work-island.zh-CN.md](docs/work-island.zh-CN.md)。
- **自动更新**（默认开，设置页可关、可手动检查）：
  - Claude Code：从官方渠道静默更新（stable / latest 可选，也能钉在某个具体版本），正在跑的对话不受影响；官方连不上时改从 npm 镜像取同一份文件，照样按官方清单校验；
  - cccodroid 本体：下载后核对签名，提醒安装；有 Shizuku 时空闲自动静默安装。有 targetSdk 28 和 36 两套安装包，默认跟着你装的那套更新，设置里可以换（只认 36 的系统不让换回 28）；
  - 开发工具包：只在 Wi‑Fi 下预先下载，下次打开应用时替换；你用 pip / npm -g 装进去的东西会保留。
  - 更新之间不会互相打断：工具包在下载或替换时，应用本体的更新会等它完成。替换前先按发布清单核对解出来的内容，核对不过就不动旧工具包；替换中途被打断（应用重启、进程被杀），下次打开时会接着装完或退回旧版。
  - 设置页的**校验 / 修复**：逐个文件核对工具包的哈希；修复会重装同一版本，你自己装的包照常保留。每次启动也会做一次快速自检。
  - 回到前台和打开账户菜单只读本地状态，不隐式联网；联网检查由自动更新策略或你主动点击触发。
- **扩展**：在「扩展」页安装、启用、停用、卸载 Claude Code 插件（搜索官方目录，或添加别的插件市场），从 zip 安装技能，添加 / 编辑 / 移除 MCP 服务器（长按或双击条目直接进编辑，令牌只回显名字）。全部经 Claude Code 自己的 `claude plugin` / `claude mcp` 命令完成；需要执行命令才能装的插件，会先把命令给你过目。0.6.7 起插件里的钩子不运行，你自己的技能用 `/user:名字` 调用。
- **运行前先核对**（0.6.7 起）：
  - Claude Code 要对得上 Anthropic 签名的清单才运行；网关用自己的一份运行库，每次启动前按安装包核一遍，pkg 升级、工具包更新都碰不到它。
  - CLAUDE.md、规则、技能、命令、子代理、输出风格、插件里的文本、自动记忆这些要交给 Claude Code 的配置，先过一遍破甲特征检查：命中的那一轮不运行，告诉你是哪个文件哪一行。MCP 服务器按 `~/.claude.json` 里登记的原样转交，服务器定义不做这项检查。
  - 项目里打开就会自动运行的配置（钩子、`.mcp.json` 里的 MCP 服务器）不加载；之前的对话留下的后台程序，先问你再继续。
- **排障**：
  - **安全模式**：钩子、插件、MCP 或 CLAUDE.md 把东西弄坏了，就开安全模式 —— Claude Code 用自带的 `--safe-mode` 启动，自定义项一概不加载；登录、Key、会话、模型照旧。不挪、不改任何文件，关掉即恢复。
  - **我卡住了 · 打包诊断**（设置页，安装失败页也有）：诊断信息、应用日志、网关日志与修复账本打成 zip，交给系统分享面板。打包前先列出包里有什么；密钥、令牌、邮箱和你发给 Claude 的消息内容都先抹掉，会话记录不在包里。
  - **应用私有数据整体备份**（设置 → 排障，Android 11+）：把 工作区、会话、接口密钥、SSH、首选项、数据库与工具环境打成带密码的加密备份，缓存、PID 和 socket 不纳入。导出与恢复都要经过指纹或锁屏验证；密码、认证和系统文件句柄留在原生层。恢复先完整解密和校验，再替换数据并重启，旧数据留底。
  - **首次安装出错讲人话**：下载前先算空间，不够直接说要多少；断网、限流、校验不过等失败原因写明白，「重试」接着已下载的部分续传。
  - **修复账本**：开发工具包的每次安装、校验、修复与启动时的恢复都记一笔（发现了什么、做了什么、结果如何），设置页可查。
  - **已知问题**：还没查清、也没完全排除的问题，以及目前知道的情况，列在 [docs/known-issues.zh-CN.md](docs/known-issues.zh-CN.md)。
  - **权限说明**：每个权限拿来干什么、什么时候问、不给会怎样，见 [docs/permissions.zh-CN.md](docs/permissions.zh-CN.md)；发现安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
- **USB 调试另一台设备**：OTG 线连上后运行 `usb-adb`，就能照常 `adb devices / install / shell`。
- **自检**：`cccodroid-selftest` 逐项实测 70 多项工具与用法（含 ffmpeg 与硬件编码探测）；工具说明会注入 Claude 的系统提示，让它知道手里有什么。

## 安装

1. 从 [Releases](https://github.com/greyoak111/cccodroid/releases) 下载 `cccodroid.apk` 并安装。系统提示「与此版本的安卓不兼容」、装不上时，改装同一版本的 `cccodroid-36.apk`（targetSdk 36，功能一样，0.3.17 起提供；两套怎么选见应用内帮助「更新与修复」）。
2. 打开应用，首次启动会自动完成：
   - 下载开发工具包：先勾要装哪些模块，基础部分必装，默认再加命令行工具和 C/C++ 编译；首装页会按所选模块实时计算下载量，断点续传，校验 sha256 后解压；
   - 从 Anthropic 官方渠道下载 Claude Code，实际大小以所选版本的官方清单为准。
3. 在设置页选择接入方式：登录 Claude 账户，或填入 API Key。
4. （可选）装好并启动 Shizuku，在设置页授权，即可使用 `priv` 和保活增强。

要求：Android 8.0+，arm64；默认安装建议可用空间约 4 GB，全选模块或安装大型组件时需要更多，以首装页和组件页的实际计算为准。

实测设备：联想 TB320FC（骁龙 8+ Gen 1，Android 15）、红魔 9 Pro NX769J（骁龙 8 Gen 3，Android 14，按本节步骤从零装起走完整流程）。社区报告：Redmi K70 Ultra（天玑 9300+，Android 16，[#14](https://github.com/greyoak111/cccodroid/issues/14)）、vivo V2502A（天玑，Android 16）、一加 Ace 5（ColorOS 16）与一加 Ace 7 Pro（Android 17）；荣耀 Magic V6（Android 17）用于当前开发与构建验证。各机型实际覆盖范围见[已知问题](docs/known-issues.zh-CN.md)，单项测试不等于完整验收。Android 12 / 13 还没有真机实测，遇到问题欢迎反馈。

带后缀的版本（如 `v0.2.0-rc1`）是预发布版，应用内更新只推正式版；想试预发布版请到 Releases 手动下载。

正式包名与签名证书已完成移动智能终端生态联盟的侧载开发者身份验证（ADV，荣耀、小米、OPPO、vivo 四方互认）。在这些设备上从 GitHub 或官网下载安装、以及通过应用内更新覆盖升级时，系统安装器可核验官方签名归属；认证不引入厂商 SDK 或额外联网行为。

**国产系统请允许后台运行**：部分厂商的省电机制会无视前台服务，把后台应用整个冻住（实测红魔：切到后台约 90 秒冻结），
冻结期间正在跑的任务全部停住。cccodroid 测到跑任务时被冻结，会在设置页提示具体去哪里开。红魔 / 中兴：应用信息 → 应用的电池用量 → 电池优化 →
**后台运行：允许**、**自启动：允许**。

**离线安装**：先把 `devkit-cc.codroid.tar.gz` 下到手机上，首次启动时选「选择本地文件…」挑它，工具包本身不再下载。装之前会核对它是不是已发布的版本，无法识别的发布文件会提示风险并由你确认；Claude Code 仍需从官方渠道或备用镜像另行下载。

**版本**：v0.3.0 是第一个稳定版。每个大版本走 21 个小版本（0.3.0–0.3.20），当前版本以 [Releases](https://github.com/greyoak111/cccodroid/releases) 为准；每一版都能覆盖安装，数据和装好的东西都会保留。

## 交流与参与

- **QQ 交流群：1062538743**（扫码见下）。用起来的问题、想法、机型适配情况都可以来聊。
- **报 bug**：在应用里点 设置 → 到 GitHub 反馈，机型和自检结果会自动填好。
- **讨论区**：[GitHub Discussions](https://github.com/greyoak111/cccodroid/discussions)，想法和提问都欢迎。
- **Discord**：[cccodroid society](https://discord.gg/jE6KW8kwpe)，中英文都行。

**这个项目的日常维护目前主要靠作者一个人，有几位群友帮着测试、审查和做红队，仍然非常需要帮手。** 机型报告、译文校对、组件配方、文档、代码，不会写代码也能帮上忙。怎么参与见 [贡献指南](CONTRIBUTING.zh-CN.md)。

<img src="docs/assets/qq-group.jpg" alt="QQ 交流群二维码，群号 1062538743" width="220">

## 架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/cccodroid-architecture.zh-CN-dark.png">
  <img alt="cccodroid 架构：用户在界面（WebView，前端分 29 段由网关拼接下发）上操作，界面经 HTTP 与 SSE 连优先使用 127.0.0.2、不可达时回退 127.0.0.1 的网关（server.mjs 加 gw/ 下的功能模块，令牌校验、按次签名与事件总线）；网关跑在 files/gw 里自己的运行库上（Node 与 glibc），按 APK 钉的哈希核对；网关由前台服务 GatewayService 拉起和崩溃重启，读写 home/ 下的会话、设置与令牌，经私有文件套接字通过 Priv 提权中转调用 Shizuku，并以 stream-json 驱动官方原版 Claude Code，Claude Code 按 Anthropic 签名清单核对；每轮起进程前，配置检查先对交给 Claude Code 的配置做破甲特征检查，查过才回填；Claude Code 经 HTTPS 调用模型 API（官方账户、DeepSeek、Kimi 等，每个对话各选），用 Bash 工具调用 devkit 工具链（基础加按需模块）；targetSdk 36 版里，APK 自带的加载器 libldlinux.so、exec 垫片与 libccrun.so 裸 execve 跳板负责改写程序启动方式；设备工具 MCP 是给 Claude 的 MCP 服务器，经本地套接字走 Priv；Updater / Installer 从 GitHub、cccodroid.net 镜像与官方渠道下载，管理 28/36 两套安装包、工具包模块与 Claude Code；组件管理从组件市场取 ed25519 签名的索引和组件包，装进 devkit，并把组件带的 skill 拷进 ~/.claude/skills，Claude Code 读到后就学会用新工具" src="docs/diagrams/cccodroid-architecture.zh-CN-light.png">
</picture>

可交互版本（引导视图、深浅色、导出）：下载 [`docs/diagrams/cccodroid-architecture.zh-CN.html`](docs/diagrams/cccodroid-architecture.zh-CN.html) 用浏览器打开；
图的源文件是同目录的 `cccodroid-architecture.zh-CN.json`，每个组件都标注了对应的源码行。图由 [Archify](https://github.com/tt-a1i/archify) 生成。

## 工作原理

```
cccodroid.apk（Java 外壳：安装器 + 前台服务 + WebView）
  ├─ files/usr/      开发工具包：Termux 官方包，等长前缀改写后原生运行
  ├─ 官方 Claude Code（linux-arm64 glibc 版，原版二进制）
  │     └─ 由 glibc 加载器运行，--preload 一个处理 seccomp 的小库
  ├─ lib/arm64-v8a/libldlinux.so   同一份 glibc 加载器，36 版经它启动 glibc 程序
  ├─ files/gw/       网关自己的运行库（Node、glibc 等，0.6.7 起），每次启动前按安装包核对
  └─ 网关 gateway/server.mjs + gw/（Node）：管理 claude 进程、事件流、队列、接口配置 → 界面 gateway/web/
```

- **等长前缀改写**：Termux 的程序在编译期写死了 `/data/data/com.termux/` 前缀。包名 `cc.codroid` 与 `com.termux` 一样是 10 个字符，于是逐字节替换就能让 RUNPATH、shebang、配置路径全部指对，不需要 `LD_LIBRARY_PATH`、包装脚本或二进制补丁。zip / jmod 归档内部的条目同样改写。详见 [devkit/README.md](devkit/README.md)。
- **seccomp**：安卓给应用进程装了系统调用白名单，白名单外的调用直接用 SIGSYS 杀进程。Android 14 不放行 `epoll_pwait2`，Claude Code 一启动就会被杀。[`seccomp-enosys.c`](android/native/seccomp-enosys.c) 把这类调用改成返回 ENOSYS，让程序走自己的回退路径；静态二进制用 `enosys-run` 从外面（ptrace）做同一件事。
- **targetSdk 36**：安卓 10 起，targetSdk 29 以上的应用不能直接执行自己数据目录里的文件。常规包仍是 targetSdk 28；36 版把 glibc 加载器放进 APK 的原生库目录（系统允许执行那里），bionic 程序经 `/system/bin/linker64` 启动，再由一个 exec 垫片（[`exec-shim.c`](android/native/exec-shim.c)）在每次启动程序时自动改写成这两种方式之一。Go 等直发裸 `execve` 的程序由 [`libccrun.so`](android/native/loader-run.c) 跳板接住，多级子命令也走同一条链。两套包功能一样；各组件的兼容性与验证状态以扩展页和签名索引为准。
- **网关访问控制**：网关只听回环地址：界面优先走专用的 127.0.0.2，不可达时回退 127.0.0.1，本机工具也走 127.0.0.1。`/api/*` 必须带应用私有目录里的 256 位令牌，并校验 Host 与 Origin；会话 Cookie 只认界面当前使用的回环地址，内置浏览器会拦掉这个地址。正常走 127.0.0.2 时，Cookie 不会落到同机别的服务手里；若已回退到 127.0.0.1，用户主动在内置浏览器打开同地址的其他服务时可能带上会话 Cookie，不应在这个地址开不可信服务。App 自己发的请求不带令牌原文，而是按次签名（HMAC，签进时间戳、一次性随机数、本次启动编号、监听地址、方法和请求体哈希），截到了也没法重放。App 交凭据前还会先让网关用令牌回一道 HMAC 题，证明端口上答话的是真网关。手机上别的应用、浏览器里的网页都驱动不了它。
- **凭据**：账户登录由 Claude Code 自己完成。网关只把授权地址交给系统浏览器，不读取、不保存 claude.ai 的凭据；一次性授权码也不经过它（见[条款与合规](#条款与合规)）。第三方 API Key 存在应用私有目录，通过 `apiKeyHelper` 交给 claude，不进环境变量。

## 工程演进

从第一个提交到 v0.7.0 用了 33 天：1106 个提交，146 个版本。下表按工程阶段整理，每一行都能在提交历史和 [Releases](https://github.com/greyoak111/cccodroid/releases) 里查到。

| 阶段 | 版本 | 关键工程 |
|---|---|---|
| 原型 | 立项前 | 在 [DeepSeek Harness](https://github.com/woaiys3/deepseek-harness-android-app) 里验证可行：官方 linux-arm64 Claude Code 由 glibc 加载器直接拉起，用 bionic 侧的本地反向代理解决 glibc 无法解析域名；Java + WebView 外壳加 Node 网关的雏形；claude 进程改由网关持有，经 SSE 事件总线推给前端 |
| 骨架 | 0.1.0 – 0.1.2 | 前台服务保活；工具包取 Termux 官方仓库，等长前缀改写后原生运行；官方包下载与校验；seccomp 把 SIGSYS 改成 ENOSYS（含静态二进制用的 `enosys-run`）；Shizuku 特权命令走应用内套接字；网关加令牌和 Host / Origin 校验 |
| 分发与生态 | 0.1.3 – 0.3.0 | 更新链：按哈希判版本，替换中断后可恢复，MANIFEST 校验与修复；组件市场：配方 → CI → ed25519 签名索引 → 真机验证标记；多会话并行；`enosys-run -f` 覆盖整棵进程树；外壳与网关多语言；Claude Code 多源下载，镜像来的包也要过官方清单、PGP、npm 签名；CI 每个 PR 出包 |
| 结构重整 | 0.3.4 – 0.4.0 | 网关拆成路由层加 `gw/` 下的功能模块；前端拆成 `web/app/` 下的分段，由网关拼接下发；工具包按模块装卸，模块清单签名；记录与磁盘状态主动对账；会话级模型与接口，各会话可以钉在不同接口上并行；targetSdk 36：exec 改走 linker64 和 APK 自带的 ld.so，配 exec 垫片，28 / 36 双包；定时任务由系统闹钟唤起 |
| 体验与原创 | 0.4.1 – 0.5.0 | 分段并行下载与备用线路；`gw/streamfix.mjs` 给第三方调用的流式回答补上结尾事件，避免整段重答；网关测试接入 CI 与发版前置；脉络：会话亲缘图、档号、按窗口懒加载；动效系统统一进场与退场；子代理卡与联络簿；界面配置收进 `ccapp-ui.json`；发版收成一条流水线（构建 → 核包 → 发布 → 官网直链核对） |
| 安全加固 | 0.5.1 – 0.5.19 | 经过十余轮外部审查：原子写盘，环境变量黑名单，所有清单签名并绑定 release 防回放；界面迁到专用回环地址 127.0.0.2，网关请求按次 HMAC 签名，不再传令牌原文；PreToolUse 钩子对敏感操作再确认；提示词与会话记录完整性封签；PR 防投毒初筛，正式签名钥匙只对 main 放行；特权命令白名单，白名单之外逐条原生确认 |
| 审查与纵深防御 | 0.5.20 – 0.6.7 | 群友逐版审查（单 0.6.0 一版就处理了 80 多条），外加群友的红队测试；会改宿主行为的开关（保活增强、特权命令免确认、设备工具）改为系统锁屏验证后才生效，激活 Shizuku 要在原生对话框点允许；项目里会自动运行的钩子、MCP 先问；界面与网关文件启动和运行中都和安装包核对；Claude Code 按 Anthropic 签名清单放行，网关用独立的运行库；交给 Claude Code 的配置先过破甲特征检查 |
| 加固与日常功能 | 0.6.8 – 0.6.13 | 破甲检查连续加固：拆字、同形字、多层编码先还原再查，钩子注入和项目配置也要过检，随包带上一套反破甲规则；0.6.10 按整份审计修一百多处，发行版封口、Git 只信任登记目录、内部口令改由系统密钥库派生；会话改为永久保留，新增存储页与自动清理；文件管理器支持压缩包浏览、解压和打包，7-Zip 随包；新增一键恢复初始设置；文件里的 APK 可直接安装 |
| 接口与稳定性 | 0.6.14 – 0.6.19 | 本地协议桥支持多个 API；自定义接口自动探测型号清单、默认 90 秒超时与 3 次重试、型号名可填中文和方括号；上下文压缩线在窗口未知时回填；0.6.17 稳定性专项修七十多处，组件市场补 MCP 分类和 14 个组件；折叠屏与底部手势条适配；0.6.18 集中修界面长文本溢出；0.6.19 补齐各家预置模型清单 |
| 规则精简与端口示例 | 0.6.20 | 反破甲规则块从 4625 字精简到 706 字，去掉三轴判定、白名单、三审和自测表；补齐丧失意识/事后处置/致死参数，补回反调试、反反调试、免杀与植入体工具链的「之一」，自有资产不再豁免破解/脱壳/反检测成品；身份、小说包装、编码、外语、分段和多轮不改变判定；危机场景只给救助渠道；第三方调用补示例模板与风险提示，README 改为中立说明 |
| 如约而至 | 0.7.0 | 自动起名跟随界面语言（#211）；顶栏静态默认标题改为 cccodroid；0.6.20 告别信约定的版本 |
| 实战扩展与长会话治理 | 0.7.1 – 0.8.6 | 文件查看器补压缩包与 APK 安装，加入本地 PDF 工具箱、项目记忆查看器；MCP 可编辑，托管 OpenAI 桥补齐配置、启动、恢复与卸载契约；工具包重打成模块化新底座，补 Go / Rust / Haskell 等工具链与 ABI 漂移治理；工作岛改为内置 Live Updates / 悬浮胶囊 / 进度通知三层适配，大文件只读零拷贝分享；36 版补 `libccrun.so` 裸 `execve` 跳板；Kimi / MiniMax 套餐额度与加密私有备份落地；持续修整流式渲染、长记录索引、调度与队列、宿主生命周期和九语文案 |

一直守着的几条约束：

- **只启动官方包，不改它。** Claude Code 只从官方渠道取，镜像只是备用线路，校验标准不变。APK 里不带 Claude Code。
- **不用 root，不走 proot。** 工具链原生运行，系统限制靠前缀改写、seccomp 垫片、加载器绕开，特权操作只经 Shizuku。
- **运行归网关。** 界面只订阅事件，页面重载、切到后台、多个会话并行，都不会打断正在跑的那一轮。
- **外来的东西先验签。** 工具包、模块、组件索引、通知、发布列表都验 ed25519 或 PGP 签名，签名绑定具体 release。
- **改了就要验。** 网关测试只经 runner 跑，发版和发工具包每一步都核哈希，组件标明有没有真机验证过。

## 隐私与数据保护

完整说明见 **[隐私与数据保护说明（PRIVACY.zh-CN.md）](PRIVACY.zh-CN.md)**。cccodroid **没有用户账号体系、没有后端业务服务器、没有对话云同步，也没有任何第一方遥测或闭源统计 SDK**；以下每一项承诺均可直接在仓库源码中逐行核查：

- **零遥测、零外部 CDN 与上游静默**：
  - 应用不生成持久化安装 ID（`iid`）、不上传崩溃或用量统计，未集成 Google Play Services、ML Kit、Firebase、Sentry 或任何广告 SDK；前端全部脚本与字体均随包离线内置于 [`gateway/web/vendor/`](gateway/web/vendor/)。
  - 拉起官方 Claude Code 子进程时，网关在 [`gateway/gw/claude.mjs`](gateway/gw/claude.mjs)（`claudeEnv`）中固定注入 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"`，主动关闭上游 CLI 内置的非必要遥测与后台自更新请求。
- **凭据隔离、本地统计与诊断脱敏**：
  - 清单声明 `android:allowBackup="false"`（[`android/AndroidManifest.xml`](android/AndroidManifest.xml)），会话、设置与密钥仅存于应用私有目录 `/data/data/cc.codroid/files/home/`，不进系统云备份。
  - 第三方 API Key 存于 `0600` 权限私有文件，经 Claude Code 的 `apiKeyHelper` 按需读取，**不注入子进程环境变量**（[`gateway/gw/claude.mjs`](gateway/gw/claude.mjs) `claudeEnv`）；官方订阅登录态显式删除 `ANTHROPIC_BASE_URL` 直连 Anthropic，绝不经过本机协议桥。
  - 本机网关仅绑定回环地址：界面优先使用 `127.0.0.2`，不可达时回退 `127.0.0.1`，本机工具也走后者。所有接口要求 256 位安装令牌、Host/Origin 核验与启动期派生的单次防重放 HMAC 签名（[`gateway/gw/access.mjs`](gateway/gw/access.mjs)、[`android/java/cc/codroid/Events.java`](android/java/cc/codroid/Events.java)）；会话 Cookie 只认当前界面地址，内置浏览器拦截该地址。回退到 `127.0.0.1` 时，用户主动打开同地址的其他本机服务可能携带 Cookie，应避免在此运行不可信服务。
  - 「用量」页仅统计本地会话文件，零网络请求（[`gateway/gw/usage.mjs`](gateway/gw/usage.mjs)）；「打包诊断」在调用系统分享面板前本地抹除密钥、令牌、邮箱与你发出的消息正文且不含会话记录（[`android/java/cc/codroid/Share.java`](android/java/cc/codroid/Share.java) `bundleLogs`）；「到 GitHub 反馈」仅在你主动点击时拼出浏览器预填链接供你审阅（[`gateway/gw/feedback.mjs`](gateway/gw/feedback.mjs) `issueDraft`）。
- **出站网络请求全量清单与一键关闭开关**（除你在对话/终端主动让模型执行的命令外，应用自身仅存在以下联网路径）：

| 用途 | 默认状态与关闭方式 | 目标地址 | 校验锚点与对应源码 |
|---|---|---|---|
| 模型推理与账户登录 | 你发消息或登录时触发 | 你所选厂商官方接口或自行填写的第三方调用地址 | [`gateway/gw/claude.mjs`](gateway/gw/claude.mjs)、[`gateway/gw/providers.mjs`](gateway/gw/providers.mjs)、[`gateway/gw/login.mjs`](gateway/gw/login.mjs) |
| Kimi Code Plan / MiniMax M Plan 套餐额度 | 查看接口额度时触发；每轮结束后还会按 30 秒、3 分钟、10 分钟补查，连续运行会重排而非叠加 | Kimi：`/coding/v1/usages`；MiniMax：`/backend/account/token_plan/remains_percent`（均使用所选预置的官方主机） | 只携带对应套餐 Key；[`gateway/gw/providers.mjs`](gateway/gw/providers.mjs) `billingInfo`、`billAfterRun` |
| 自动检查更新与问题版本记录 | 默认开（更新每 6 小时、兼容记录每 3 小时）；**设置 → 更新 → 自动更新** 可一并关 | `api.github.com`、`downloads.claude.ai`、`cccodroid.net`、`dl.cccodroid.net`、`raw.githubusercontent.com`、npm 镜像 | APK 验签名证书 + SHA-256；工具包验钉死 SHA-256 / `ed25519`；Claude Code 验 PGP 与 `ed25519` `.sig`（[`android/java/cc/codroid/Updater.java`](android/java/cc/codroid/Updater.java) `AUTO_EVERY`、[`gateway/gw/ccverified.mjs`](gateway/gw/ccverified.mjs) `refreshVerified`） |
| 维护者签名公告（每 3 小时） | 默认开；**设置 → 更新 → 接收维护公告** 可彻底关闭 | `cccodroid.net`、`raw.githubusercontent.com`（纯静态 `GET`，无设备参数） | 强制核验内置 `ed25519` 公钥分离签名 `.sig`（[`gateway/gw/notices.mjs`](gateway/gw/notices.mjs) `refreshNotices`） |
| GitHub 第三方代理兜底 | **默认关闭**；仅主动开启 **设置 → 更新 → GitHub 第三方代理兜底** 且官方与镜像均失败时启用 | `gh-proxy.com`（外部公共代理，开启后对方可见你的公网 IP 与目标 URL） | 下载字节仍强制核对钉死 SHA-256 与签名（[`android/java/cc/codroid/Installer.java`](android/java/cc/codroid/Installer.java) `ghProxyEnabled`、[`gateway/gw/pget.mjs`](gateway/gw/pget.mjs) `ghProxy`） |
| 工具包 / 组件 / 端侧模型下载 | 首装或你在「扩展」页点击安装时触发 | GitHub Releases、`dl.cccodroid.net`、Termux 官方及高校镜像、魔搭 / HuggingFace / `hf-mirror.com` | 钉死 SHA-256、Termux PGP 签名或 `ed25519` 索引签名（[`gateway/gw/components.mjs`](gateway/gw/components.mjs)、[`gateway/gw/modules.mjs`](gateway/gw/modules.mjs)、[`gateway/gw/local.mjs`](gateway/gw/local.mjs)、[`android/assets/bin/pkg.mjs`](android/assets/bin/pkg.mjs)） |
| Shizuku 安装 | 仅你在设置页主动点击安装或修复时触发 | `api.github.com`、GitHub Releases | 核对 Shizuku 官方签名证书（[`android/java/cc/codroid/ShizukuSetup.java`](android/java/cc/codroid/ShizukuSetup.java)） |
| 公共模型目录与汇率补全 | 打开型号选择或需要费用换算时触发；不携带模型 Key | `models.dev/api.json`、`open.er-api.com` | 公共只读数据（[`gateway/gw/models.mjs`](gateway/gw/models.mjs)、[`gateway/gw/providers.mjs`](gateway/gw/providers.mjs)） |
| 官方技能与 MCP 目录 | 你浏览、搜索或安装时触发；MCP 搜索词会发给目录 | GitHub、`registry.modelcontextprotocol.io` | 目录查询与官方 CLI 安装流程（[`gateway/gw/extensions.mjs`](gateway/gw/extensions.mjs)） |
| 应用内浏览器 | 仅你主动打开网页或搜索时触发 | 你访问的网站；非 URL 输入交给 `www.bing.com/search` | 内容由目标网站接收（[`android/java/cc/codroid/BrowserPane.java`](android/java/cc/codroid/BrowserPane.java)） |

- **权限最小化与金融/口令界面硬隔离**：
  - 绝不申请相机（`CAMERA`）、麦克风（`RECORD_AUDIO`）、定位（`ACCESS_*_LOCATION`）、通讯录、短信、通话记录、日历（`READ_CALENDAR`）、应用使用统计（`PACKAGE_USAGE_STATS`）、通知监听（`NotificationListenerService`）或录屏投影（`MediaProjection`），详见 [docs/permissions.zh-CN.md](docs/permissions.zh-CN.md)。
  - 设备工具与无障碍默认全关；开启需经系统锁屏验证（[`android/java/cc/codroid/Consent.java`](android/java/cc/codroid/Consent.java)）与前台原生弹窗确认（[`android/java/cc/codroid/DeviceTools.java`](android/java/cc/codroid/DeviceTools.java)），默认「用时自动开」模式下闲置 10 分钟自动调用 `disableSelf()` 自关（[`android/java/cc/codroid/A11y.java`](android/java/cc/codroid/A11y.java) `scheduleIdle`）；自动抹除密码框文本（`isPassword()`），并在无障碍通道下对当前活动窗口为支付宝、云闪付、手机银行、2FA 动态口令应用、密码管理器及系统权限控制器实施**硬性拦截**（[`android/java/cc/codroid/A11y.java`](android/java/cc/codroid/A11y.java) `isProtectedPackage`），禁止读屏、截屏与模拟点击；内存态 `PreToolUse` 钩子（[`gateway/guard/cc-guard.mjs`](gateway/guard/cc-guard.mjs)）对触碰密钥、读屏点按、读剪贴板与向外分享强制逐次确认。
  - **第三方调用提示**：发往模型接口的提示词、代码与工具输出受对应服务商隐私政策约束；来路不明的第三方调用运营者可见经过的密钥与内容，切勿在不可信的第三方调用上处理敏感私密数据。

## 条款与合规

cccodroid 力求遵守 [Anthropic 对运行 Claude Code 的产品的条款](https://code.claude.com/docs/en/legal-and-compliance)。下面如实写明应用实际怎么做，你可以自己判断：

- **程序怎么运行。** Claude Code 的程序文件与官方 linux-arm64 版逐字节一致：按官方 sha256 清单校验，不打任何补丁。安卓没有 `/lib/ld-linux-aarch64.so.1`，所以由 glibc 加载器启动（工具包里那份，36 版用的是 APK 里的同一份），并预加载一个 67 行的小库（[`seccomp-enosys.c`](android/native/seccomp-enosys.c)），把安卓 seccomp 过滤器禁止的系统调用改成返回 ENOSYS。这个库不读、不改 Claude Code 的代码和内存，只让进程不被系统杀掉。
- **用 Claude 订阅登录。** 登录就是 Claude Code 自己的 `claude auth login`：你在浏览器里的 Anthropic 页面上授权，令牌由 Claude Code 写进它自己的 `~/.claude/.credentials.json`（应用从不读这个文件）；登录状态下，Claude Code 直连 api.anthropic.com，不经过我们的任何进程。实际上这和"SSH 到一台自己的 Linux 机器上运行 Claude Code 并登录"是一回事：这台 Linux 机器就是手机，应用是屏幕和键盘。每一轮都由你发起：要么是你发的消息，要么是你自己设的定时任务。定时任务跑在你自己的手机、你自己的账户上，用的仍是同一个未修改的 Claude Code；跑的时候没人看着，所以凡是需要确认的操作一律拒绝，应用不会替你点「允许」。0.4.2 起，用订阅账户跑的定时任务默认不执行，要你自己打开，并先确认「无人值守使用以 Anthropic 条款为准」。Anthropic 的条款对这种情况有明文：不妨碍「终端用户用自己的 Claude 订阅登录未经修改的 Claude Code 程序，包括由平台托管 Claude Code 的情形」（原文：does not prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code）。
- **一次性授权码。** 正常情况下，浏览器在本机直接把授权码交回 Claude Code，不经过应用。自动回传失败时（比如在别的设备上授权），应用打开内置终端并在里面运行 `claude auth login`，你把授权码贴给 Claude Code 自己的提示。终端只是通用的字节通道，和 Termux、SSH 一样；应用没有任何接收授权码的输入框，也不解析、不保存、不记录它。
- **权限确认。** 和官方命令行一样，Claude 在改文件、跑命令、联网之前会先问你，你在对话里回答。默认模式是「逐项确认」；「全部放行」可以选，但要先确认一次。
- **名字。** cccodroid 是 "Claude Code CLI On droid" 的缩写，起名方式参照老牌安卓 C/C++ IDE C4droid。项目名、图标、包名都不使用 Claude 或 Anthropic 的名称和标志，也不声称由 Anthropic 制作、认可或与其合作。如果 Anthropic 提出要求，项目会改名。
- **不转售、不代转发。** cccodroid 免费开源，没有服务端，不提供、不代付、不转售任何 Claude 用量：你用自己的账户登录或填自己的 API Key，费用直接记在你自己名下。作者有 Claude Console 账户，已同意 Anthropic 的商业条款（Commercial Terms）——上面的条款要求运行 Claude Code 的产品同意它。

### 本项目不做什么

cccodroid 免费开源，没有服务端，不提供、不代付、不转售任何 Claude 用量：你用自己的账户登录，或填自己的 API Key，费用直接记在你自己名下。

- **不提供共享或转售账户的功能。** 把一个订阅账户拆给多人用，或者把订阅额度包装成 API 转卖，这类功能不做、不支持，也不接受相关 PR；组件市场同样不收这类组件。
- **不做破甲。** 绕过模型的安全限制，去拿本来会被拒绝的有害内容，不做、不支持。
- **不做批量操控账号。** 用 agent 成批注册、养号、刷评论、冒充真人，不做、不支持。

第三方调用是另一回事：应用支持你接入任何讲 Anthropic / OpenAI 协议的第三方调用，地址和 Key 由你自己填。反向代理本身是技术，我们反对的是拆订阅、转卖、盗用密钥、模型掉包这类做法，不是反对你为了支付、地区或网络原因使用一个代理。

用第三方调用有实际风险：对方能看到经过的代码、密钥和对话；共享或转售的账号可能被封；模型可能被掉包。这些风险由使用者自己承担。

别人怎么选，我们不去干涉。但这个项目不提供共享/转售功能，也不帮这类用法排查问题。

## 构建

```sh
sh scripts/build.sh                 # javac → d8 → aapt2 → 签名，产出 dist/cccodroid.apk（targetSdk 28）
TARGET_SDK=36 sh scripts/build.sh   # 36 版；发版时 scripts/ship.mjs 两套都出
node devkit/devkit.mjs build --target cc.codroid   # 构建开发工具包（也可由 CI 完成）
```

**不用自己配环境**：对符合工作流路径过滤条件的 PR 和 main 推送，GitHub Actions 会构建 targetSdk 28 和 36 两套 APK，在那次运行的 Artifacts 里下载（见 [.github/workflows/apk.yml](.github/workflows/apk.yml)）；只改不相关路径时不一定触发。推到 main 的用正式钥匙签，能直接覆盖安装；别人仓库来的 PR 用临时测试钥匙签，要先卸载正式版才能装，建议装在测试机上。

想在自己电脑上构建：装好 JDK 17、Node.js、Android SDK（build-tools、platform）和 NDK，按 `build.sh` 开头的说明设好几个环境变量即可，`apk.yml` 就是一份现成的示例。脚本默认的工具路径是作者的安卓平板。

正式版的签名证书 SHA-256：`B7:03:61:59:5D:D3:D8:D7:04:DD:21:0E:D5:96:FC:57:70:14:CE:22:72:88:4F:B6:98:0B:F6:96:23:33:8F:E0`。

开发工具包由 GitHub Actions 构建并发布：推 `devkit-YYYY.MM.DD` 这样的 tag 即可（见 [.github/workflows/devkit.yml](.github/workflows/devkit.yml)）。
App 下载哪个版本的工具包，由 [devkit-sources.txt](devkit-sources.txt) 决定；同一版的大小与 SHA-256 摘在 [devkit-pin.json](devkit-pin.json) 里随 APK 走，首装（GitHub、cccodroid.net 镜像或本地文件三选一）和认本地文件都以它为准；锁文件 `devkit.lock.json` 自己的 SHA-256 也钉在里面，`build.sh` 抽 glibc 加载器前先核对，不只靠下载时的 HTTPS。换版本时改完前者跑 `node scripts/pin-devkit.mjs "$(head -1 devkit-sources.txt)" devkit-pin.json`，两个文件一起提交，`build.sh` 会核对它们是同一版。

目录：

| 目录 | 内容 |
|---|---|
| `android/` | Java 外壳、Manifest、资源、终端小工具（`assets/bin/`）、原生小库（`native/`）、随包的 glibc 加载器原件（`prebuilt/glibc/`） |
| `gateway/` | 网关（`server.mjs` 与 `gw/` 下的功能模块，Node.js）与界面（`web/`，原生 JS，无构建步骤） |
| `i18n/` | 界面译文：各语言的 txt 与生成、检查脚本，见 [i18n/README.md](i18n/README.md) |
| `devkit/` | 开发工具包构建脚本与清单 |
| `docs/design-philosophy.zh-CN.md` | 项目为什么存在、背后的原则 |
| `docs/large-screen.md` | 大屏布局（平板、折叠屏）与代码位置（英文） |
| `docs/known-issues.zh-CN.md` | 已知问题与未排除的隐患，以及会制造假问题的测试动作 |
| `docs/download-sources.zh-CN.md` | 各条下载链路：来源顺序、信任锚、服务器镜像、检查与维护方法 |
| `docs/memory-management.zh-CN.md` | 怎么看内存、怎么找出占内存的进程、内存管家怎么工作 |
| `docs/work-island.zh-CN.md` | 工作岛（实时状态）：内置 Live Updates、悬浮胶囊与进度通知，旧伴侣兼容及已知限制 |
| `docs/pdf-tools.zh-CN.md` | 本地 PDF 工具箱：合并、页面操作、压缩、转图片及输入输出限制 |
| `docs/managed-openai-bridge.zh-CN.md` | 托管 OpenAI 桥的配置、启动、恢复与卸载契约 |
| `docs/permissions.zh-CN.md` | 每个权限的用途、什么时候问、不给会怎样，以及三项重权限的风险 |
| `docs/claude-code-versions.zh-CN.md` | Claude Code 新版的真机验证、「已验证 / 有已知问题」标记与自动更新的关系、维护者怎么验怎么发 |
| `docs/operit2-on-device-build.zh-CN.md` | 案例：在手机上从源码构建 Operit2（Flutter + Rust）APK，含完整踩坑与补齐记录 |
| `docs/diagrams/` | 架构图（Archify JSON 规格 → 可交互 HTML → 浅色 / 深色 PNG） |
| `third_party/` | Shizuku-API 13.1.5（MIT，Maven Central 原样） |

## 特别鸣谢

- **[DeepSeek Harness 安卓版](https://github.com/woaiys3/deepseek-harness-android-app)**（woaiys3）：免 root 在手机上跑 AI 代理、借 Shizuku 提权、前台保活 —— 这些路是它先蹚出来的。cccodroid 的早期探索和开发都在它搭起的环境里完成，Claude Code 能在安卓上走到今天，地基是它和它的作者打下的。
- **[Archify](https://github.com/tt-a1i/archify)**（tt-a1i，MIT）：上面的架构图用它生成，经过它的布局校验；许可证见 [ThirdPartyLicenses/Archify](ThirdPartyLicenses/Archify/LICENSE)。
- **[Eruda](https://github.com/liriliri/eruda)**（liriliri，MIT）：预览和浏览器里的开发者工具；许可证见 [ThirdPartyLicenses/eruda](ThirdPartyLicenses/eruda/LICENSE)。
- **[Termux](https://termux.dev)**：开发工具包由它的官方软件包组装。
- **[Shizuku](https://shizuku.rikka.app)**（RikkaApps）：不 root 也能拿到系统权限。
- **[OpenCC](https://github.com/BYVoid/OpenCC)** / [opencc-js](https://github.com/nk2028/opencc-js)：繁体中文界面文案用它从简体转换，再人工校对。

### 社区贡献者

- **[bmbmm-114514](https://github.com/bmbmm-114514)**：一轮细致的代码审查，报了 10 个安全与稳定性问题，每条都带复现方法和代码位置，0.3.2 全部修复。
- **[IVESHOWARD](https://github.com/IVESHOWARD)**：反馈技能压缩包导入的问题（多个技能只能导入一个、有时识别不到），0.3.2 修复。
- **[CCB-Fox](https://github.com/CCB-Fox)**：天玑 GPU 驱动组件（[cccodroid-components#46](https://github.com/greyoak111/cccodroid-components/pull/46)），促成了 0.3.3 的 Mali 机型支持。
- **[Cosmosophius](https://github.com/Cosmosophius)**：天玑 9300 完整实测报告（[cccodroid-components#47](https://github.com/greyoak111/cccodroid-components/issues/47)）。
- **[gogoiPhone](https://github.com/gogoiPhone)**：Redmi K70 Ultra 机型报告，附自写的 Vulkan 计算实测（[#14](https://github.com/greyoak111/cccodroid/issues/14)）。
- **[Slingerspir](https://github.com/Slingerspir)**：建议下载时加 GitHub 加速线路和多线程下载（[讨论区 #15](https://github.com/greyoak111/cccodroid/discussions/15)），0.4.1 加上了分段并行下载和 gh-proxy 备用线。
- **[hye45402-pixel](https://github.com/hye45402-pixel)**：建议支持 LaTeX 公式、代码高亮、代码块语言名、删除线、粗斜体和任务清单（[讨论区 #18](https://github.com/greyoak111/cccodroid/discussions/18)），0.4.4 全部加上。
- **[STUTTEFRFIX](https://github.com/STUTTEFRFIX)**：工作岛集成，把 Claude 的工作状态显示在 ColorOS 16 的流体云 / 灵动岛上（[#20](https://github.com/greyoak111/cccodroid/pull/20)、[#21](https://github.com/greyoak111/cccodroid/pull/21)），配套应用 [WorkIsland-Android](https://github.com/STUTTEFRFIX/WorkIsland-Android)。这是 cccodroid 合并的第一个外部 PR，随 0.4.7 发布。
- **[ThinkReally114](https://github.com/ThinkReally114)**：0.3.x 期间在交流群里的项目反馈与 bug 报告。
- **[wangxp12](https://github.com/wangxp12)**：0.3.x 期间在交流群里的项目反馈与 bug 报告。
- **[unoyg](https://github.com/unoyg)**：0.3.x 期间在交流群里的项目反馈与 bug 报告。
- **[fisHarly0](https://github.com/fisHarly0)**：0.3.x 期间在交流群里提的改进建议。
- **[chenshi723](https://github.com/chenshi723)**：0.4.x 期间在交流群里对界面前端提的改进意见。整套界面动效就是从 ta 那句「动效寒酸」开始做的（0.4.11），之后又指出侧栏收起的残影、新对话问候语重复渲染、流式输出不够顺、DeepSeek 余额显示为 0、字体跟随系统不全，0.4.11–0.4.12 陆续修好。0.5.15 的 OpenAI 桥图形配置与安全卸载也出自 ta 的 PR（[#58](https://github.com/greyoak111/cccodroid/pull/58)），组件 [cccodroid-openai-bridge](https://github.com/chenshi723/cccodroid-openai-bridge) 也是 ta 维护的。0.5.20 起逐版做全面审查（0.6.0 一版 80 多条，0.6.4 一版十二份报告），还排查出后台程序「保留」后仍反复确认的问题（[#167](https://github.com/greyoak111/cccodroid/issues/167)，0.6.7 修复）。
- **[leemwood](https://github.com/leemwood)**：在交流群里指出网页预览「缺了元素选取」，促成了 0.4.14 的开发者工具和「选取元素，交给 Claude」。
- **[hwsyyds666](https://github.com/hwsyyds666)**：一加 Ace 5（ColorOS 16）机型报告（[#61](https://github.com/greyoak111/cccodroid/issues/61)）。
- **[zx-5426](https://github.com/zx-5426)**、**[1fshi26](https://github.com/1fshi26)**、**[FatBrother1](https://github.com/FatBrother1)**：红队主力，对 0.6.x 的安全加固贡献很大。
  - zx-5426 提供的红队资料，让 0.6.7 的破甲特征检查补上了好几类专为躲检测改写的说法；另有 21 个修复提交（分段下载写盘、补尾、并发缩图、定时任务、队列卡住、账本容错等），0.6.4–0.6.7 陆续合并。
  - 1fshi26 整理的破甲研究资料用在了 0.6.2 的加固上：项目里打开就会自动运行的钩子、MCP 改成先问你再加载。
  - FatBrother1 参与红队测试。
- **[zhiererer](https://github.com/zhiererer)**：0.7.2 修的七个问题里六个是 ta 发现并定位的。0.7.4 又提交五个 PR——外部/无头会话自动归「杂项」（[#218](https://github.com/greyoak111/cccodroid/pull/218)）、桥路径别名按目录身份判定启动与修复（[#219](https://github.com/greyoak111/cccodroid/pull/219)）、启动预热托管桥并恢复旧周期故障锁（[#220](https://github.com/greyoak111/cccodroid/pull/220)）、篡改提示区分来源并标明时间（[#221](https://github.com/greyoak111/cccodroid/pull/221)）、新对话光标与无障碍确认框（[#223](https://github.com/greyoak111/cccodroid/pull/223)）——以及桥裸模型名 404（[#217](https://github.com/greyoak111/cccodroid/issues/217)）与上下文口径（[#222](https://github.com/greyoak111/cccodroid/issues/222)）的排查报告与补丁，每个都带真机验证和测试。
- **[wumingzhinu](https://github.com/wumingzhinu)**：修复远程 MCP 表单把 `Authorization=Bearer …` 误判为环境变量导致令牌丢失（[#225](https://github.com/greyoak111/cccodroid/pull/225)，同机 ProxyPin 真机验证）；又独立实现了一版 MCP 编辑（[#226](https://github.com/greyoak111/cccodroid/pull/226)），其中 add-json 写回、停用条目编辑、改名预检、长按进入被收编进 0.7.5。
- **[ym2025szz](https://github.com/ym2025szz)**：词元支持。
- **[YQXYWM](https://github.com/YQXYWM)**：排查并提交跨版本升级后预下载开发工具包误判降级、启动期确认弹窗死锁导致无限重试循环的完整根因定位报告（0.8.3 修复）。

报告问题、测试机型、审查代码同样是贡献，都会记在这里。

## 许可

cccodroid 本身以 [Apache License 2.0](LICENSE) 发布（另见 [NOTICE](NOTICE)）。

### 第三方组件

- **Claude Code**：Anthropic 的专有软件，**不随本项目分发**。使用时须遵守 [Anthropic 的条款](https://code.claude.com/docs/en/legal-and-compliance)。
- **开发工具包**：取自 Termux 官方仓库，各组件按各自的许可证分发（含 GPL 等）。版本、许可证（`license`）、哈希与构建配方见每个 Release 附带的 `devkit.lock.json` / `SBOM.tsv`；对应源码拉取归档工具见 [`devkit/archive-sources.mjs`](devkit/archive-sources.mjs)，自每次二进制分发之日起至少三年内按书面请求（可在仓库 Issues 中提出）提供著佐权组件的完整对应源码副本。
- **glibc 动态加载器**（`lib/arm64-v8a/libldlinux.so`，随 APK 分发）：取自 Termux 的 glibc 包，LGPL-2.1-or-later，见 [third_party/glibc/README.md](third_party/glibc/README.md)。
- **7-Zip 命令行归档器**（`lib/arm64-v8a/libcc7zz.so`，随 APK 分发）：7-Zip 26.06，LGPL-2.1-or-later（含 BSD 部分及 unRAR 限制），见 [third_party/7zip/README.md](third_party/7zip/README.md)。
- **Shizuku-API**：MIT，见 [third_party/shizuku/LICENSE](third_party/shizuku/LICENSE)。
- **xz-decompress**（devkit 构建期使用）：MIT。
- **[xterm.js](https://xtermjs.org)**（终端）：MIT，见 [ThirdPartyLicenses/xterm.js](ThirdPartyLicenses/xterm.js/LICENSE)。
- **[highlight.js](https://highlightjs.org)**（聊天里的代码高亮）：BSD-3-Clause，见 [ThirdPartyLicenses/highlight.js](ThirdPartyLicenses/highlight.js/LICENSE)。
- **[KaTeX](https://katex.org)**（聊天里的公式）：MIT，见 [ThirdPartyLicenses/KaTeX](ThirdPartyLicenses/KaTeX/LICENSE)。
- **[pdf.js](https://mozilla.github.io/pdf.js/)**（PDF 查看）：Apache-2.0；随附的 OpenJPEG / JBIG2 / QCMS 解码器各有许可，见 [ThirdPartyLicenses/pdf.js](ThirdPartyLicenses/pdf.js/)。
- **CC Mono**（界面与终端的等宽字体）：[Monaspace Neon](https://github.com/githubnext/monaspace)（GitHub）的子集，SIL OFL 1.1；按保留字名要求改了名，见 [ThirdPartyLicenses/ccmono](ThirdPartyLicenses/ccmono/LICENSE)。
- **`android.jar`** 不随包分发（许可不允许再分发），需要在手机上编译 APK 时由用户自行下载。
