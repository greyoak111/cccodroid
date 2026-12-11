# cccodroid

**English** · [简体中文](README.zh-CN.md) · [Discord](https://discord.gg/jE6KW8kwpe) · [Discussions](https://github.com/greyoak111/cccodroid/discussions) · [Contributing](CONTRIBUTING.md)

**A development launcher that runs Claude Code on Android phones.** No root, no custom ROM, no chroot / proot / VM.

[![Release](https://img.shields.io/github/v/release/greyoak111/cccodroid?color=c96442&label=release)](https://github.com/greyoak111/cccodroid/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/greyoak111/cccodroid/total?color=c96442)](https://github.com/greyoak111/cccodroid/releases)
[![Stars](https://img.shields.io/github/stars/greyoak111/cccodroid?color=c96442)](https://github.com/greyoak111/cccodroid/stargazers)
![Android 8.0+](https://img.shields.io/badge/Android-8.0%2B-3ddc84)
[![License](https://img.shields.io/github/license/greyoak111/cccodroid)](LICENSE)

<p align="center"><img src="docs/assets/hero.jpg" width="880" alt="cccodroid on a tablet: the sidebar, the welcome screen with the input box, and the components page listing Blender, Godot, Cloudflare and other installable tools"></p>

<p align="center">
  <a href="https://github.com/greyoak111/cccodroid/releases/latest/download/cccodroid.apk"><b>Download the APK</b></a>
  &nbsp;·&nbsp; <a href="https://cccodroid.net/dl/cccodroid.apk">Mirror (cccodroid.net)</a>
  &nbsp;·&nbsp; <a href="#install">Install guide</a>
</p>

Android already runs on a Linux kernel. Once the tools run natively on that kernel, a phone can do real AI-assisted development:
write code, compile C/C++, run Python / Node, build APKs and push with git — all on the phone.

> cccodroid is a third-party project and is not affiliated with Anthropic. It runs the **official, unmodified Claude Code**:
> downloaded from Anthropic's official channel at install time (or, when that is unreachable, the identical file Anthropic publishes on npm, via a mirror), verified against the official sha256 manifest, never modified.

## Why

When you use AI on a phone and the model needs to actually do something (run code, edit files, build a package), the work usually goes to a cloud sandbox, and the phone is just a screen.
cccodroid brings execution back to your own device: the cloud does model inference, while your code, files and toolchain stay local, the environment persists across sessions, and the agent can reach the device itself.
The approach is not tied to one agent — any command-line AI agent that runs on Linux arm64 can be brought to a phone the same way.

See **[Design philosophy](docs/design-philosophy.md)**.

## Features

<p align="center"><img src="docs/assets/gallery.jpg" width="880" alt="Four phone screens: optional components, a new scheduled task, general settings with appearance and fonts, and the built-in help"></p>

- **Official Claude Code with a GUI**: chat, streaming output, thinking, tool calls, file browser, session history.
  - Messages sent while Claude is working wait at the end of the chat marked *Queued*; **Send now** delivers one into the running turn without interrupting it. **Stop only stops** — queued messages are paused, never sent automatically.
  - `/compact`, `/context` and other built-in commands show their results immediately.
  - Each reply shows a live generation timer that settles to the total time when it finishes.
  - **A quiet top bar**: the top right shows a single ⋯; tap it and Files, Terminal, Browser, Command palette and New session slide out, tap again to tuck them away. If the page ever stops scrolling, long-press the title in the top bar to rebuild it.
  - **Appearance and fonts**: five palettes (Native, Qiusuo, Zhuyue, Goucheng and Shise), light or dark or following the system (status bar included); the launch screen, first-run setup screen and in-app browser follow along. Fonts ship with the app, so the phone's system font doesn't change how it looks: Inter with Source Han Sans for the interface, and serif Spectral with Source Han Serif for replies by default. Settings lets you change the interface font, the response font (serif / sans) and the text size (small / medium / large / extra large). Code and the terminal use the CC Mono monospace font.
  - **Interface motion** (from 0.4.11): the sidebar, menus, pages and panels show where they come from and where they go, with a spring feel and matching exits; the sidebar follows your finger when you swipe it open or push it back. Only position and opacity animate, never streaming text or long lists, so older phones stay smooth. Reply text is released at an even pace, so it no longer lurches when a provider sends a big chunk at once. Settings → General → Interface motion: System / On / Off.
  - Your messages sit on the right and replies span the width, as in the desktop app. Tool calls between two pieces of reply text fold into one "N steps" line; tap to see each step. Groups with a pending approval or a failure open by themselves. Under each reply: **Copy** (the raw Markdown) and **Share** (system share sheet). Replies render Markdown with tables, task lists, LaTeX math and syntax-highlighted code blocks.
  - **Built-in help** (sidebar → More → Help): a full user guide and advanced tips, with a table of contents, in Chinese and English. Next to it, Release notes collects every version's notes and is searchable.
  - **Tablets in landscape and unfolded foldables**: depending on the window width, the layout becomes two columns (chat plus a workspace on the right) or three (plus a docked sidebar). Files, the viewer, the terminal and the in-app browser open on the right without covering the chat, and you can drag the divider between them. Phones in portrait and narrow split screens look the same as before. **Foldable layout (experimental)**: on foldables the columns line up with the fold, the input box moves below the fold when the device stands half-open, and a tri-fold gets one column per panel.
  - **Work survives the background**: you get a system notification when a turn finishes or Claude is waiting for your approval. It shows no heads-up banner. The notification only offers *Deny* and *Open*; to allow a command you have to return to the app and read it in full. If the system kills the app, reopening it marks the unfinished turn as *Interrupted* with a *Continue* button, and queued messages are still there.
  - **Session management**: the Chats page in the sidebar searches message content and filters, and you can pin the chats you use most. Deleted sessions go to a recycle bin first (restorable for 30 days). Pick sessions one by one or all at once and export them as a zip — save it anywhere with the system *Save to* picker, or share it directly — then import the zip on another device and carry on where you left off.
  - **Terminal** (top bar): a real terminal with tabs, running the same bash and toolchain Claude uses — hx (Helix), less, top, git and the rest. A row of extra keys supplies what phone keyboards lack (Esc, Tab, sticky Ctrl / Alt, arrows, Home / End, PgUp / PgDn, paste, font size); a text view lets you long-press to select and copy output. Terminals keep running when you close the panel and replay their output when you come back.
  - **File viewer / editor** (from the file browser): edit text and code and save — if the file changed on disk after you opened it (say Claude edited it), you are asked before anything is overwritten. Markdown renders with an edit toggle; images open fit-to-screen and tap to 1:1. Archives can be browsed, previewed and extracted in place, and APKs can be handed to the system installer. PDFs render with [pdf.js](https://mozilla.github.io/pdf.js/) (CJK text and password-protected files included), pages drawn only as they scroll into view; with the PDF toolbox component, you can also merge, extract or split pages, rotate, compress and render pages to images locally, without going through Claude. Word and Excel files open directly; PowerPoint and legacy .doc files are converted to PDF once the LibreOffice component is installed. `.html` files show as live pages — CSS, JS and images they reference (in the same folder or a parent folder) load, and the page reloads when the file changes, so a browser game Claude wrote is playable with one tap. The top-right button is **Share**, which hands the file to the system share sheet.
  - **DevTools** (from 0.4.14): HTML previews and the in-app browser can open the bundled [Eruda](https://github.com/liriliri/eruda) — elements, console, network, storage — offline. With it on, **Pick element** puts the selector and a short HTML snippet of whatever you tap into the message box, so you can tell Claude what to change.
  - **Writing in Markdown**: while you edit, math and code blocks are typeset in place and show their source only when the cursor is on them; the word count keeps up as you type, and unsaved drafts are kept automatically. Manuscripts of millions of characters open and edit fine (up to 16 MB), with the preview laying out only what's near the screen, so scrolling stays smooth.
  - **Git panel** (from the file browser or the editor): see changes, history and line-by-line diffs, tick files and write a message to commit, and also discard changes, switch or create branches, pull and push.
  - **Switch right under the input box**: model, thinking effort and permission mode. On a new chat's start screen you can pick the project and model before you say anything.
  - `/goal <condition>` keeps Claude going turn after turn until the condition is met, with checks and elapsed time shown above the input box. On a Claude account or API key, a long session left idle for almost an hour is compacted first, so picking it up again uses less quota or money. Drag the compaction line on the provider and model page to choose where compaction starts.
  - **Rewind to here**: every message you sent can be rewound — undo only the files Claude changed since, or cut the chat back to that point in a new session and ask again. Any reply can also be **forked** into a new session, leaving the original alone. When Claude works through a long job, its **task list** sits above the input box, and subagents get a card of their own: one row each with status and current step, a log of who messaged whom and why, and their briefs and reports saved as files in the project. Background commands are listed there too; when there are several they fold into one line you can open to see and stop each one.
  - **Lineage** (sidebar, from 0.4.10): forks, continuations and rewinds between sessions are drawn as a metro map (or an indented tree), so you can see where each session came from. Every session gets a file number automatically; tap a stop to jump straight to that chapter. Older sessions can be filed in one go, and a short tour explains how to read the map the first time you open it.
  - **Attachments**: the top row of the ＋ panel is Attach file, Take photo, Screenshot and Browse files. Take photo opens the system camera; the photo is scaled to 2048 px on the long side and turned upright before it's attached. Screenshots go through Shizuku; long-press Screenshot to take one in 5 seconds, giving you time to switch to the app you want. Sharing to cccodroid from another app attaches the file too.
  - A **↓ button** appears when you scroll up through a long chat; tap it to jump to the latest message. A dot on it means new output arrived meanwhile.
  - **Paths in replies are links**: tap an absolute path such as `/storage/emulated/0/…/report.pdf` (or `file.js:12`) and it opens in the viewer; a folder opens in the file browser. Claude is told to write full paths so this always works. Tool cards that read or write a file get a ↗ button too.
  - **In-app browser** (globe in the top bar): web links in replies open inside the app — handy for checking a dev server at `http://127.0.0.1:<port>/`. On wide screens it opens in the workspace on the right, next to the chat. It uses the system WebView, so it adds no download. Sign-in pages still go to your normal browser.
  - UI in 10 languages: 简体中文, 繁體中文, English, Français, Español, Русский, العربية (RTL), 日本語, 한국어, Bahasa Indonesia (machine-translated draft; corrections welcome).
- **Projects and scheduled tasks** (from 0.3.13):
  - A project is a working directory plus its CLAUDE.md and default provider, model, effort and permissions; sessions are grouped under projects by directory.
  - A read-only project-memory viewer shows the user preferences, project constraints and long-term notes Claude has recorded, without digging through private files.
  - Scheduled tasks have Claude do something on a schedule — daily, weekly, monthly, every few hours, once, or a cron expression — woken on time by a system alarm. You can limit a task to read-only, to this project, or to chosen tools, and cap the cost and duration of a run and the total per day. Nobody is watching while it runs, so anything that needs your approval is refused.
- **Usage and limits**: the second half of the context line under the top bar shows what is left on the current provider — the 5-hour and weekly limits for a Claude account, the balance for DeepSeek, Kimi and others — and warns you when it runs low. The Usage page records conversations, active days and models used, with a monthly report card to save or share; it counts usage only, never content.
- **The toolchain installs by module** (Extensions → Toolkit modules, from 0.3.9): it is split into base, command-line tools, C/C++ compilers, Java and Android packaging, graphics libraries, audio/video, docs and data, Go, Node.js, Rust, Haskell and other optional language/tool modules. You pick modules on first install and can add or remove them later. Each one lists its purpose, main commands, size, dependencies and which components use it; typing a command from a module you have not installed tells you where to find it. Upgrading from 0.3.8 or earlier installs every module, so nothing goes missing.
- **Optional components** (Extensions → Optional components): large tools that don't ship with the app; download them only if you need them. Each build matches a specific toolchain release, is checked against its SHA-256 and a per-file manifest before anything is installed, and uninstalls cleanly.
  - **Browser component (headless Chromium)**: lets Claude open pages headlessly — screenshots, PDF export, the rendered DOM, and scripted browsing with puppeteer-core. It comes with a skill that tells Claude how to use it; see the signed index for the current version, download size and installed size.
  - **Community components** from the [cccodroid-components](https://github.com/greyoak111/cccodroid-components) repository. Dev: GitHub CLI (gh), Godot (headless runs, APK export), Graphviz / PlantUML diagrams, Hugo, reverse engineering (rizin, binwalk). Media: Blender (headless compositing and rendering, 3D on the GPU), LilyPond (music engraving), a music production toolchain. Office: LibreOffice, Pandoc, a PDF toolbox, OCR (Chinese and English), LaTeX (Tectonic, with Chinese support). AI: llama.cpp, OpenAI bridge (preview; turns an OpenAI-compatible API into one Claude Code can use). 3D and science: OpenSCAD, GNU Octave, scientific Python (numpy / scipy / matplotlib). EDA: ngspice / gnucap, Icarus Verilog / Yosys. GPU: Snapdragon driver (Vulkan / OpenGL / OpenCL), Mali driver, GPU benchmarks. Net: Cloudflare (wrangler), rclone, QQ bots (native NapCat / SnowLuma, OneBot v11). See the [full list](https://github.com/greyoak111/cccodroid-components#components). Indexes are ed25519-signed and rejected if they do not check out; community components are labelled as such, and builds with no verification record ask before installation.
  - **Custom components**: import a Linux arm64 program the market doesn't have (a single binary or a .tar.gz / .zip). It works out whether the program is glibc, Android-native, static or a script, and pulls missing libraries from the Termux glibc repository; once installed it is one command that both Claude and the terminal can use. Where it comes from is your responsibility.
- **Several ways to connect**:
  - Sign in with a Claude account inside the app; after authorizing in the browser you are brought back automatically. The account card shows your 5-hour and weekly usage limits with their reset times (taken from what Claude Code itself reports after each turn — the app never queries anything with your credentials).
  - Claude API key.
  - The official Anthropic-compatible endpoints of model makers: DeepSeek, Zhipu GLM, Qwen, Kimi, MiniMax, Volcengine Ark (Doubao), Xiaomi MiMo, StepFun, Baidu Qianfan, Tencent Hunyuan, Meituan LongCat, xAI Grok and Meta Muse.
  - **Kimi Code Plan / MiniMax M Plan**: subscription plans have their own entries; bring your own API key. Kimi Code Plan can also read the plan's usage, while MiniMax M Plan uses its compatible endpoint and model list. The presets only provide connection details, not a subscription or paid quota.
  - Any other compatible third-party endpoint you add.
  - **OpenAI protocol** (only `/v1/chat/completions`): Extensions → Optional components → install the "OpenAI API local protocol bridge", then tap "Config" and fill in the API address, key and models. The bridge translates the protocol on the device; the model still runs remotely, on your own key and quota.
  - On-device model: with the llama.cpp component installed, chat with a small model running on the phone itself, offline and free. Phone hardware is limited, so leave real work to a cloud model.
  - **Per conversation**: the provider, model and effort in Settings are defaults; picking something inside a conversation changes only that one. Several conversations can run at once — one on a Claude account, another on DeepSeek — without getting in each other's way.
  - Advanced configuration can pass `promptCacheTtl` / `subagentPromptCacheTtl` (`5m` / `1h`) separately for the main conversation and subagents. These are configuration fields, not GUI settings.
- **A complete development toolchain** (from the official [Termux](https://termux.dev) repositories; see [devkit.lock.json](devkit.lock.json) for current versions and the full package list):
  - C/C++: clang 21 / lld, make / cmake / ninja, gdb / strace, plus Autotools, Perl, bison / flex, libtool, ccache and other build tools.
  - Languages: Python 3.14 (pip, venv, uv / ruff), Node 26 (npm, npx); Go, Rust (rust-analyzer), PHP, Ruby, Lua, Erlang / Elixir, Haskell (GHC / cabal) and more install as modules.
  - Android builds: OpenJDK 21, aapt2 / d8 / apksigner — build APKs on the phone.
  - VCS and network: git / git-lfs, ssh, curl; tmux keeps long-running terminal sessions organized.
  - Audio and video: ffmpeg 9 (x264 / x265 / VP9 / AV1 / Opus…) with hardware-encoding probes for `h264_mediacodec` / `hevc_mediacodec`; actual support depends on the device.
  - CLI tools: rg / fd / bat / jq / sqlite3 / typst / ImageMagick… Tab completion works in interactive bash; `hx-grammar` installs just the Helix syntax grammars you need; typst finds the system CJK fonts out of the box.
  - Anything missing: `pkg install` in the terminal installs it from the Termux repositories, and `pkg verified` lists the packages tested to work.
- **System privileges (optional)**: [Shizuku](https://shizuku.rikka.app) integration. In the terminal, `priv '<cmd>'` runs pm / am / settings / logcat / screencap… as the shell user.
  - One-tap install and activation from Settings: downloaded from Shizuku's official release (signing certificate verified), installed with the system installer,
    then activated over Wireless debugging — no computer needed. The pairing code is entered in a notification that stays at the top of the screen, so the pairing dialog stays open; Settings can also open alongside it in split screen.
  - After a reboot, cccodroid turns Wireless debugging back on and re-activates Shizuku by itself (Wi‑Fi required). Optional wireless ADB keep-alive reconnects after Wi‑Fi changes; turning it off restores the previous port and debugging state.
  - Expired standing grants for privileged commands can be renewed with system authentication right in the confirmation dialog. The device and permissions page reuses authentication during the same visit instead of prompting repeatedly.
- **Device tools (off by default)**: turn them on in Settings → Device tools and Claude can post notifications, read and write the clipboard, share files to other apps, open links or apps, and check battery and network; reading and tapping the screen uses accessibility and is a separate switch. Under the hood this is an MCP server for Claude that calls the system through Priv. Calendar, mail and the like are only pre-filled; you save or send them yourself.
- **Large-file sharing**: files over 512 MB in shared storage use a zero-copy, read-only grant instead of another copy in the private directory. The grant expires after 24 hours and covers only the file you explicitly shared.
- **Memory manager (off by default)**: before heavy jobs such as builds or renders, it stops background apps outside an allowlist through Shizuku, and stops them again if they come back while the job runs. The app you're looking at, split-screen apps and anything with a foreground notification are left alone. In the terminal, use `cc-mem run -- <command>`. How to read memory numbers and find the culprit: [docs/memory-management.md](docs/memory-management.md).
- **Work Island (live status, off by default)**: no companion app is needed. Android 16+ uses system Live Updates for the current action, elapsed time and task-list progress; other devices can use an optional floating capsule or a plain progress notification. The older community companion app remains compatible. See [docs/work-island.md](docs/work-island.md).
- **Automatic updates** (on by default; can be turned off or triggered manually in Settings):
  - Claude Code: silent updates from the official channel (stable / latest, or pinned to a specific version); running conversations are not affected. If the official channel is unreachable, the same file comes from an npm mirror and is still checked against the official manifest.
  - cccodroid itself: downloaded, signature-checked, then offered for install; installed silently when idle if Shizuku is available. There are two APKs, targetSdk 28 and 36; updates follow the one you have installed, and you can switch in Settings (a system that only accepts 36 won't let you switch back to 28).
  - Toolchain: pre-downloaded on Wi‑Fi only and swapped in the next time the app opens; anything you installed with pip / npm -g is kept.
  - Updates never cut each other off: while the toolchain is downloading or being replaced, the app update waits. The replacement is checked against the release manifest before the old toolchain is touched, and if it is interrupted (app restart, process killed) the next launch finishes it or rolls back.
  - **Verify / Repair** in Settings checks every toolchain file against its recorded hash; Repair reinstalls the same version and keeps your own packages. A quick check also runs at each launch.
  - Returning to the foreground and opening the account menu read local state only; they do not implicitly go online. Network checks follow the automatic-update policy or an action you explicitly tap.
- **Extensions**: install, enable, disable and uninstall Claude Code plugins (search the official directory or add other marketplaces), install skills from a zip, and add, edit or remove MCP servers (long-press or double-tap an entry to edit it directly; tokens are never echoed, only their names) — all from the Extensions tab. Everything goes through Claude Code’s own `claude plugin` / `claude mcp` commands; a plugin that needs to run a command to install shows it to you first. From 0.6.7, plugin hooks don't run, and your own skills are invoked as `/user:name`.
- **Checked before anything runs** (from 0.6.7):
  - Claude Code only runs if it matches Anthropic's signed manifest. The gateway uses its own copy of its runtime, checked against the app package before every start, so package upgrades and toolkit updates can't touch it.
  - Config handed to Claude Code (CLAUDE.md, rules, skills, commands, agents, output styles, text in plugins, auto memory) is scanned for jailbreak patterns first. If something matches, that turn doesn't run and you're told which file and line. MCP servers are passed on as registered in `~/.claude.json`; their definitions aren't part of this scan.
  - Project config that would run on its own (hooks, MCP servers in `.mcp.json`) isn't loaded. Background programs left by an earlier conversation are shown to you before anything continues.
- **Troubleshooting**:
  - **Safe mode**: if a hook, plugin, MCP server or CLAUDE.md breaks things, turn on safe mode and Claude Code starts with its built-in `--safe-mode` — no customizations loaded, while sign-in, keys, sessions and model stay as they are. Nothing is moved or edited; turning it off restores everything.
  - **I'm stuck · bundle diagnostics** (in Settings, and on the install-failure screen): diagnostics, the app log, the gateway log and the repair ledger, packed into a zip and handed to the system share sheet. Before packing, you see a list of what goes in. Keys, tokens, email addresses and the content of your messages to Claude are scrubbed first, and conversation transcripts are not included.
  - **Encrypted private-data backup** (Settings → Troubleshooting, Android 11+): backs up the workspace, chats, provider keys, SSH, preferences, databases and tool environment with a separate password; caches, PIDs and sockets are excluded. Export and restore both require biometric or lock-screen authentication, and passwords, authentication and system file handles stay in the native layer. Restore decrypts and verifies the complete archive before replacing data and restarting, retaining the previous data as a safety copy.
  - **Plain-language first-install errors**: the app checks free space before downloading and tells you how much it needs. Failures such as being offline, rate limiting or a checksum mismatch are explained in plain words. *Retry* resumes from what was already downloaded.
  - **Repair ledger**: every toolchain install, verification, repair and startup recovery is recorded (what was found, what was done, the result) and can be read in Settings.
  - **Known issues**: problems not yet fully explained or ruled out, and what we know about each, are listed in [docs/known-issues.md](docs/known-issues.md).
  - **Permissions**: what each permission is for, when you're asked and what happens if you say no, in [docs/permissions.md](docs/permissions.md). Found a security problem? Report it privately as described in [SECURITY.md](SECURITY.md).
- **USB debugging of another device**: connect it with an OTG cable and run `usb-adb`, then `adb devices / install / shell` as usual.
- **Self-test**: `cccodroid-selftest` exercises more than 70 tools and usages (including ffmpeg and a hardware-encoding probe); the tool notes are injected into Claude's system prompt so it knows what it has.

## Install

1. Download `cccodroid.apk` from [Releases](https://github.com/greyoak111/cccodroid/releases) and install it. If Android says it isn’t compatible and won’t install it, use `cccodroid-36.apk` from the same release instead (targets SDK 36, same features, available from 0.3.17; see “Updates and repair” in the in-app help for how the two differ).
2. Open the app. The first launch automatically:
   - downloads the toolchain: you pick modules first; the base is required, and the command-line tools and C/C++ compilers are ticked by default. The setup page calculates the download size for your selection, then resumes, sha256-verifies and unpacks it;
   - downloads Claude Code from Anthropic's official channel; the actual size is given by the official manifest for the version you choose.
3. Choose how to connect in Settings: sign in with a Claude account, or enter an API key.
4. (Optional) Install and start Shizuku, then grant it in Settings to enable `priv` and stronger keep-alive.

Requirements: Android 8.0+, arm64. About 4 GB free space is recommended for the default install; selecting every module or installing large components needs more, as calculated on the setup and component pages.

Tested devices: Lenovo TB320FC (Snapdragon 8+ Gen 1, Android 15) and Red Magic 9 Pro NX769J (Snapdragon 8 Gen 3, Android 14, installed from scratch following this section). Community reports: Redmi K70 Ultra (Dimensity 9300+, Android 16, [#14](https://github.com/greyoak111/cccodroid/issues/14)), vivo V2502A (Dimensity, Android 16), OnePlus Ace 5 (ColorOS 16) and OnePlus Ace 7 Pro (Android 17); an Honor Magic V6 (Android 17) is used for current development and build verification. See [known issues](docs/known-issues.md) for what each report actually covered; a focused test is not a complete device certification. Android 12 / 13 have not been tested on real hardware yet; reports are welcome.

Versions with a suffix (such as `v0.2.0-rc1`) are pre-releases. In-app updates only offer stable releases; download pre-releases from Releases by hand.

The official package name and signing certificate are registered under the ITGSA cross-vendor Android Developer Verification program (ADV, recognized across HONOR, Xiaomi, OPPO and vivo). On those devices, installs from GitHub or the official site and in-app updates can verify the official signer in the system installer. This adds no vendor SDK or extra network traffic.

**Allow background running on vendor ROMs**: some vendors' power savers ignore foreground services and freeze the whole app in the background
(measured on RedMagic: frozen about 90 s after leaving the foreground), stopping any running task. When cccodroid detects a freeze during a running task, Settings tells you exactly where to fix it.
RedMagic / ZTE: App info → App battery usage → Battery optimization → **Background running: Allow**, **Auto-start: Allow**.

**Offline install**: download `devkit-cc.codroid.tar.gz` to the phone first, then on first launch choose "Choose a local file…" and pick it. The toolchain itself is not downloaded again. The file is checked against published releases; an unrecognized release file prompts for explicit risk confirmation. Claude Code is still downloaded separately from the official channel or a fallback mirror.

**Versions**: v0.3.0 was the first stable release. Each minor series runs 21 releases (0.3.0–0.3.20); see [Releases](https://github.com/greyoak111/cccodroid/releases) for the current version. Every release installs over the old one and keeps your data and installed tools.

## Community and contributing

- **Questions, ideas, device reports**: [GitHub Discussions](https://github.com/greyoak111/cccodroid/discussions), in English or Chinese. There is also a Chinese-speaking QQ group, 1062538743.
- **Chat**: the [cccodroid society](https://discord.gg/jE6KW8kwpe) Discord server, English or Chinese.
- **Bugs**: in the app, tap Settings → Report on GitHub; your device and self-test results are filled in for you.

**Day-to-day maintenance is still mostly one person, with a few community members testing, reviewing and red-teaming, so help is very welcome.** Device reports, translation fixes, component recipes, docs and code are all welcome, and you can help without writing code. See the [contributing guide](CONTRIBUTING.md).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/cccodroid-architecture.en-dark.png">
  <img alt="cccodroid architecture: the user works in the UI (a WebView; the front end is 29 parts the gateway joins and serves), which talks over HTTP and SSE to the gateway on 127.0.0.2, with fallback to 127.0.0.1 (server.mjs plus feature modules in gw/, with token checks, per-request signatures and an event bus). The gateway runs on its own runtime in files/gw (Node and glibc), checked against hashes pinned in the APK. The gateway is started and restarted by the GatewayService foreground service, reads and writes sessions, settings and the token under home/, reaches Shizuku through the Priv relay over a private file socket, and drives the official, unmodified Claude Code over stream-json, which is checked against Anthropic's signed manifest. Before each run, the config check scans the config handed to Claude Code for jailbreak patterns and passes on only what it has checked. Claude Code calls the model APIs over HTTPS (a Claude account, DeepSeek, Kimi and others, chosen per conversation) and the devkit toolchain (a base plus optional modules) through its Bash tool. In the targetSdk 36 build, the loader shipped in the APK (libldlinux.so), an exec shim and the libccrun.so bare-execve trampoline rewrite how programs are started. The device tools MCP is an MCP server for Claude that goes through Priv over a local socket. Updater / Installer download from GitHub, the cccodroid.net mirror and official channels, and manage the 28/36 APKs, toolkit modules and Claude Code. Components fetch an ed25519-signed index and packages from the component market, install them into devkit and copy their skills into ~/.claude/skills, so Claude Code learns the new tools" src="docs/diagrams/cccodroid-architecture.en-light.png">
</picture>

Interactive version (guided views, light/dark, export): download [`docs/diagrams/cccodroid-architecture.en.html`](docs/diagrams/cccodroid-architecture.en.html) and open it in a browser;
the source is `cccodroid-architecture.en.json` in the same directory, with every component tied to the source lines it describes. Generated with [Archify](https://github.com/tt-a1i/archify).

## How it works

```
cccodroid.apk (Java shell: installer + foreground service + WebView)
  ├─ files/usr/      toolchain: official Termux packages, run natively after same-length prefix relocation
  ├─ official Claude Code (linux-arm64 glibc build, unmodified binary)
  │     └─ started by the glibc loader with --preload of a tiny seccomp library
  ├─ lib/arm64-v8a/libldlinux.so   the same glibc loader; the 36 build starts glibc programs through it
  ├─ files/gw/       the gateway's own runtime (Node, glibc and so on, from 0.6.7), checked against the app package before every start
  └─ gateway gateway/server.mjs + gw/ (Node): runs claude, event stream, queue, provider config → UI gateway/web/
```

- **Same-length prefix relocation**: Termux binaries have `/data/data/com.termux/` baked in at build time. The package name `cc.codroid` has exactly the same 10 characters as `com.termux`, so a byte-for-byte replacement fixes every RUNPATH, shebang and config path — no `LD_LIBRARY_PATH`, wrapper scripts or binary patching. Entries inside zip / jmod archives are rewritten too. See [devkit/README.md](devkit/README.md).
- **seccomp**: Android installs a syscall allow-list on app processes and kills anything outside it with SIGSYS. Android 14 does not allow `epoll_pwait2`, so Claude Code would be killed at startup. [`seccomp-enosys.c`](android/native/seccomp-enosys.c) turns such calls into ENOSYS so programs take their own fallback path; `enosys-run` does the same from outside (ptrace) for static binaries.
- **targetSdk 36**: since Android 10, apps targeting SDK 29 or later can't execute files in their own data directory. The regular APK still targets 28. The 36 build puts the glibc loader in the APK's native library directory, which the system does allow, starts bionic programs through `/system/bin/linker64`, and an exec shim ([`exec-shim.c`](android/native/exec-shim.c)) rewrites every program launch into one of those two forms. Programs such as Go binaries that issue a bare `execve` go through the [`libccrun.so`](android/native/loader-run.c) trampoline, including multi-level child commands. Both APKs have the same features; component compatibility and verification status are recorded in Extensions and the signed index.
- **Gateway access control**: the gateway listens only on loopback. The UI prefers the dedicated 127.0.0.2 and falls back to 127.0.0.1 if that is unreachable; local tools also use 127.0.0.1. Every `/api/*` request must carry a 256-bit token from the app private directory, and Host and Origin are checked. The session cookie is honored only on the loopback address currently used by the UI, which the built-in browser blocks. With the normal 127.0.0.2 setup, the cookie never reaches other local services. After a fallback to 127.0.0.1, explicitly opening another service on that address in the built-in browser can carry the session cookie, so untrusted services should not be hosted there. The app itself never sends the raw token: each request is signed once (an HMAC over a timestamp, a single-use nonce, the boot ID, the listening address, the method and the body hash), so a captured request cannot be replayed. Before handing over any credentials, the app also challenges the gateway to answer an HMAC keyed with the token, proving that whatever answers on the port is the real gateway. Other apps and web pages on the device cannot drive it.
- **Credentials**: account sign-in is done by Claude Code itself. The gateway hands the authorization URL to the system browser and never reads or stores claude.ai credentials; it does not handle the one-time authorization code either (see [Terms and compliance](#terms-and-compliance)). Third-party API keys live in the app's private directory and reach claude through `apiKeyHelper`, never through environment variables.

## Engineering history

From the first commit to v0.7.0 took 33 days: 1,106 commits and 146 releases. The table groups the work by engineering phase; every row can be traced in the commit history and on the [Releases](https://github.com/greyoak111/cccodroid/releases) page.

| Phase | Versions | Key engineering |
|---|---|---|
| Prototype | before the repo | Proven inside [DeepSeek Harness](https://github.com/woaiys3/deepseek-harness-android-app): the official linux-arm64 Claude Code launched directly by the glibc loader, with a bionic-side local reverse proxy because glibc couldn't resolve DNS; a Java + WebView shell with a Node gateway; claude processes owned by the gateway and streamed to the UI over an SSE event bus |
| Skeleton | 0.1.0 – 0.1.2 | Foreground-service keep-alive; toolchain assembled from official Termux packages and run natively after same-length prefix relocation; official package download and verification; seccomp SIGSYS turned into ENOSYS (plus `enosys-run` for static binaries); Shizuku privileged commands through an in-app socket; gateway token plus Host / Origin checks |
| Distribution and ecosystem | 0.1.3 – 0.3.0 | Update chain: hash-based versioning, resumable replacement, MANIFEST verification and repair; component market: recipe → CI → ed25519-signed index → on-device verification marks; parallel sessions; `enosys-run -f` covering the whole process tree; i18n across shell and gateway; multi-source Claude Code downloads where mirrored packages must still pass the official manifest, PGP and npm signature checks; CI builds for every PR |
| Restructuring | 0.3.4 – 0.4.0 | Gateway split into a routing layer plus feature modules under `gw/`; front end split into parts under `web/app/` that the gateway joins and serves; toolkit installed and removed per module, with signed module manifests; active reconciliation of records against disk; per-session model and provider, so sessions pinned to different providers run in parallel; targetSdk 36: exec through linker64 and an ld.so shipped in the APK, with an exec shim, shipped as twin 28 / 36 APKs; scheduled tasks woken by system alarms |
| Experience and original features | 0.4.1 – 0.5.0 | Segmented parallel downloads with fallback routes; `gw/streamfix.mjs` adds the missing end-of-stream events to third-party streaming replies so whole answers aren't regenerated; gateway tests wired into CI and the release gate; Lineage: a session ancestry graph with archive IDs and windowed lazy loading; one motion system for every enter and exit; subagent cards and a contact log; UI settings consolidated into `ccapp-ui.json`; releases reduced to one pipeline (build → verify → publish → site link check) |
| Hardening | 0.5.1 – 0.5.19 | More than ten rounds of external review: atomic writes, an environment-variable deny-list, every manifest signed and bound to its release against replay; the UI moved to a dedicated loopback address, 127.0.0.2, with per-request HMAC signatures to the gateway instead of the raw token; a PreToolUse hook that asks again before sensitive actions; integrity seals on prompts and session logs; PR poisoning screening, with the release signing key released only to main; an allow-list for privileged commands, with a native confirmation for everything outside it |
| Review and defense in depth | 0.5.20 – 0.6.7 | Release-by-release community review (0.6.0 alone handled more than 80 findings) plus red-team testing by community members; switches that change how the host behaves (keep-alive boost, no per-command confirmation for privileged commands, device tools) only take effect after the system lock-screen check, and activating Shizuku needs a tap on a native dialog; project hooks and MCP servers that would run on their own are asked about first; UI and gateway files are checked against the app package at startup and while running; Claude Code is allowed to run only against Anthropic's signed manifest, and the gateway runs on its own runtime; config handed to Claude Code is scanned for jailbreak patterns |
| Hardening and everyday features | 0.6.8 – 0.6.13 | Repeated hardening of jailbreak-pattern scanning: split characters, homoglyphs and layered encodings are normalized before scanning; hook-injected text and project config are screened too, and a jailbreak-resistance ruleset ships with the app; 0.6.10 fixed more than a hundred findings from a full audit — release sealing, Git trusting only registered project directories, internal action tokens derived from the system keystore; sessions became permanent, with a storage page and scheduled cleanup; the file manager browses, extracts and creates archives, with 7-Zip bundled; one-tap reset to initial settings; APKs in the file manager can be installed directly |
| Endpoints and stability | 0.6.14 – 0.6.19 | The local protocol bridge manages multiple APIs; custom endpoints discover model lists automatically, default to a 90-second timeout with 3 retries, and accept Chinese and bracketed model names; the context compression line falls back correctly when the window is unknown; 0.6.17 was a stability pass with more than seventy fixes, and the component market gained an MCP category and 14 components; foldable-screen and gesture-bar layout; 0.6.18 concentrated on long-text overflow; 0.6.19 completed the preset model lists |
| Slimmer rules and endpoint example | 0.6.20 | The anti-jailbreak block went from 4,625 to 706 characters, dropping the three-axis classification, allow-list, three-pass review and self-test tables; restored incapacitation, post-incident disposal and lethal parameters, anti-debugging/anti-anti-debugging/AV evasion and the “any one of” wording for implant toolchains, and own assets no longer exempt cracking, unpacking or anti-detection products; claimed roles, fiction wrappers, encoding, other languages, fragments and multi-turn requests no longer change the judgment; crisis requests get help channels only; third-party endpoints gained an example template and risk note, and the README became neutral |
| The promised release | 0.7.0 | Automatic titles follow the interface language (#211); the static fallback title in the top bar is now cccodroid; the version promised in the 0.6.20 farewell letter |
| Real-world expansion and long-session work | 0.7.1 – 0.8.4 | Archive browsing and APK installation in the viewer, a local PDF toolbox and a project-memory viewer; editable MCP servers and a managed OpenAI bridge with explicit configure, launch, recovery and uninstall contracts; a rebuilt modular toolchain with Go / Rust / Haskell and ABI-drift hardening; built-in Work Island through Live Updates, an overlay capsule or a progress notification, plus zero-copy read-only large-file sharing; the `libccrun.so` bare-`execve` trampoline for the 36 build; continued work on streaming rendering, large-record indexing, scheduling, queues, host lifecycle and all nine translated UIs |

Rules the project has held to throughout:

- **Launch the official package, never modify it.** Claude Code comes from official channels only. Mirrors are fallback routes held to the same checks. The APK never bundles Claude Code.
- **No root, no proot.** The toolchain runs natively. Platform limits are handled with prefix relocation, the seccomp shim and the loader, and privileged actions go only through Shizuku.
- **The gateway owns runs.** The UI only subscribes to events, so a page reload, going to the background or parallel sessions never interrupt a turn in progress.
- **Verify before trusting.** Toolkits, modules, component indexes, notices and release lists are checked against ed25519 or PGP signatures bound to a specific release.
- **Every change gets verified.** Gateway tests run only through the runner, every release and toolkit publish step checks hashes, and components state whether they have been verified on a real device.

## Privacy & data protection

See **[PRIVACY.md](PRIVACY.md)** for the full breakdown. cccodroid has **no user accounts, no backend server, no cloud chat sync, and zero first-party telemetry or proprietary analytics SDKs** — every control below can be verified directly in the source tree:

- **Zero telemetry, zero external CDNs & upstream CLI suppression**:
  - No persistent install ID (`iid`), no usage or crash uploads, and no Google Play Services, ML Kit, Firebase, Sentry, or ad SDKs; all UI scripts and fonts ship offline in [`gateway/web/vendor/`](gateway/web/vendor/).
  - When spawning the official Claude Code binary, [`gateway/gw/claude.mjs`](gateway/gw/claude.mjs) (`claudeEnv`) sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"` to suppress non-essential telemetry and background auto-updater traffic.
- **Credential isolation, local usage & scrubbed diagnostics**:
  - `android:allowBackup="false"` in [`android/AndroidManifest.xml`](android/AndroidManifest.xml) keeps chats, settings, and keys inside `/data/data/cc.codroid/files/home/` and out of Android cloud backups.
  - Third-party API keys live in `0600` private files read via `apiKeyHelper` rather than child environment variables ([`gateway/gw/claude.mjs`](gateway/gw/claude.mjs) `claudeEnv`), while official subscription logins talk straight to Anthropic (`ANTHROPIC_BASE_URL` is deleted so tokens never traverse the local bridge).
  - The gateway binds loopback only: the UI prefers `127.0.0.2`, falls back to `127.0.0.1` when necessary, and local tools use the latter too. All APIs require a 256-bit installation token, Host/Origin checks, and boot-scoped single-use HMAC request signatures ([`gateway/gw/access.mjs`](gateway/gw/access.mjs), [`android/java/cc/codroid/Events.java`](android/java/cc/codroid/Events.java)). The session cookie is accepted only on the current UI address, which the built-in browser blocks. After a fallback to `127.0.0.1`, explicitly opening another local service on that address may carry the cookie, so untrusted services should not run there.
  - Usage stats read local session files only with zero network requests ([`gateway/gw/usage.mjs`](gateway/gw/usage.mjs)); diagnostic zips scrub keys, tokens, emails, and user prompts locally before invoking the system share sheet and exclude transcripts ([`android/java/cc/codroid/Share.java`](android/java/cc/codroid/Share.java) `bundleLogs`); GitHub feedback pre-fills a browser URL only when you tap the button ([`gateway/gw/feedback.mjs`](gateway/gw/feedback.mjs) `issueDraft`).
- **Complete outbound network inventory & switches** (aside from commands you explicitly run in chats/terminals):

| Purpose | Default & Switch | Destinations | Trust Anchor & Source |
|---|---|---|---|
| Model inference & sign-in | When you chat or sign in | Chosen official provider or custom third-party endpoint | [`gateway/gw/claude.mjs`](gateway/gw/claude.mjs), [`gateway/gw/providers.mjs`](gateway/gw/providers.mjs), [`gateway/gw/login.mjs`](gateway/gw/login.mjs) |
| Automatic update checks & verified list | On (updates every 6h, verified list every 3h); turn off both in **Settings → Updates → Automatic updates** | `api.github.com`, `downloads.claude.ai`, `cccodroid.net`, `dl.cccodroid.net`, `raw.githubusercontent.com`, npm mirrors | APK signing cert + SHA-256; pinned SHA-256 / `ed25519` for devkit; PGP + `ed25519` `.sig` for Claude Code ([`android/java/cc/codroid/Updater.java`](android/java/cc/codroid/Updater.java) `AUTO_EVERY`, [`gateway/gw/ccverified.mjs`](gateway/gw/ccverified.mjs) `refreshVerified`) |
| Signed maintainer notices (every 3h) | On; turn off in **Settings → Updates → Maintainer notices** | `cccodroid.net`, `raw.githubusercontent.com` (static `GET`, no device parameters) | Pinned `ed25519` public key detached `.sig` ([`gateway/gw/notices.mjs`](gateway/gw/notices.mjs) `refreshNotices`) |
| Third-party GitHub proxy (`gh-proxy.com`) | **Off by default**; opt in via **Settings → Updates → GitHub third-party proxy fallback** | `gh-proxy.com` (external public proxy; sees your IP and target URL if enabled) | Pinned SHA-256 and signatures still enforced ([`android/java/cc/codroid/Installer.java`](android/java/cc/codroid/Installer.java) `ghProxyEnabled`, [`gateway/gw/pget.mjs`](gateway/gw/pget.mjs) `ghProxy`) |
| Toolkit / component / local model downloads | First-run setup or tapping Install in Extensions | GitHub Releases, `dl.cccodroid.net`, Termux & university mirrors, ModelScope / HuggingFace / `hf-mirror.com` | Pinned SHA-256, Termux PGP signature, or `ed25519` index signature ([`gateway/gw/components.mjs`](gateway/gw/components.mjs), [`gateway/gw/modules.mjs`](gateway/gw/modules.mjs), [`gateway/gw/local.mjs`](gateway/gw/local.mjs), [`android/assets/bin/pkg.mjs`](android/assets/bin/pkg.mjs)) |
| Shizuku installation | Only when you tap Install or Repair in Settings | `api.github.com`, GitHub Releases | Shizuku's official signing certificate ([`android/java/cc/codroid/ShizukuSetup.java`](android/java/cc/codroid/ShizukuSetup.java)) |
| Public model catalog & exchange rates | When opening the model picker or converting costs; model keys are not sent | `models.dev/api.json`, `open.er-api.com` | Public read-only data ([`gateway/gw/models.mjs`](gateway/gw/models.mjs), [`gateway/gw/providers.mjs`](gateway/gw/providers.mjs)) |
| Official skills & MCP catalogs | When you browse, search or install; MCP search terms are sent to the catalog | GitHub, `registry.modelcontextprotocol.io` | Catalog queries and the official CLI installation flow ([`gateway/gw/extensions.mjs`](gateway/gw/extensions.mjs)) |
| In-app browser | Only when you explicitly open a page or search | Sites you visit; non-URL input goes to `www.bing.com/search` | Content is received by the destination site ([`android/java/cc/codroid/BrowserPane.java`](android/java/cc/codroid/BrowserPane.java)) |

- **Permission minimization & protected-app screen blocking**:
  - Never requests `CAMERA`, `RECORD_AUDIO`, `ACCESS_*_LOCATION`, contacts, SMS, call logs, `READ_CALENDAR`, `PACKAGE_USAGE_STATS`, `NotificationListenerService`, or `MediaProjection`; see [docs/permissions.md](docs/permissions.md).
  - Device tools and accessibility are off by default, gated by lock-screen biometric check ([`android/java/cc/codroid/Consent.java`](android/java/cc/codroid/Consent.java)) and a foreground native dialog ([`android/java/cc/codroid/DeviceTools.java`](android/java/cc/codroid/DeviceTools.java)), auto-disable after 10 minutes of inactivity in the default "Auto (on demand)" mode ([`android/java/cc/codroid/A11y.java`](android/java/cc/codroid/A11y.java) `scheduleIdle`), strip `isPassword()` text, **hard-block active banking, Alipay/UnionPay/wallets, 2FA authenticators, password managers, and system permission controllers on the Accessibility channel** ([`android/java/cc/codroid/A11y.java`](android/java/cc/codroid/A11y.java) `isProtectedPackage`), and enforce an in-memory `PreToolUse` confirmation hook ([`gateway/guard/cc-guard.mjs`](gateway/guard/cc-guard.mjs)).
  - **Custom third-party endpoints**: Prompts, code, and tool outputs sent to any model endpoint are governed by that operator's privacy policy — never use untrusted third-party endpoints for sensitive secrets or personal data.

## Terms and compliance

cccodroid aims to follow [Anthropic's terms for products that run Claude Code](https://code.claude.com/docs/en/legal-and-compliance). Below is exactly what the app does, so you can judge for yourself:

- **How the binary runs.** The Claude Code file is byte-for-byte the official linux-arm64 build: checked against the official sha256 manifest and never patched. Android has no `/lib/ld-linux-aarch64.so.1`, so it is started through the glibc loader (the toolchain's copy, or in the 36 build the identical copy inside the APK), with a 67-line preload library ([`seccomp-enosys.c`](android/native/seccomp-enosys.c)) that turns system calls Android's seccomp filter forbids into ENOSYS. The library does not read or change Claude Code's code or memory; it only keeps the process from being killed.
- **Signing in with a Claude subscription.** Sign-in is Claude Code's own `claude auth login`. You authorize on Anthropic's page in your browser, Claude Code writes the token to its own `~/.claude/.credentials.json` (the app never reads that file), and while signed in Claude Code talks to api.anthropic.com directly, not through any process of ours. In practice this is the same as SSHing into a Linux machine you own, running Claude Code there and signing in: here the Linux machine is the phone, and the app is the screen and keyboard. Every turn starts with you: either a message you send, or a scheduled task you set up yourself. Scheduled tasks run on your own phone, under your own account, with the same unmodified Claude Code; since nobody is watching, anything that needs approval is refused — the app never clicks "Allow" for you. Since 0.4.2, scheduled tasks that would run on a subscription account are off by default; you turn them on yourself after accepting that unattended use is governed by Anthropic's terms. Anthropic's terms cover this case explicitly: they do not prevent "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code".
- **The one-time authorization code.** Normally the browser hands the code back to Claude Code automatically, on this device, without passing through the app. If that fails (for example you authorized on another device), the app opens its built-in terminal and runs `claude auth login` there; you paste the code into Claude Code's own prompt. The terminal is a generic byte channel, like Termux or SSH; the app has no field that accepts the code and never parses, saves or logs it.
- **Permission prompts.** Like the official CLI, Claude asks before editing files, running commands or going online, and you answer in the chat. The default mode is "Ask each time"; "Allow everything" is available but asks for confirmation first.
- **The name.** cccodroid stands for "Claude Code CLI On droid", modelled on the long-standing Android C/C++ IDE C4droid. The project does not use the Claude or Anthropic names or logos in its name, icon or package name, and does not claim to be made, endorsed or partnered with by Anthropic. If Anthropic asks, the project will be renamed.
- **No resale, no middleman.** cccodroid is free and open source, has no server, and does not provide, pay for or resell any Claude usage: you sign in with your own account or bring your own API key, and usage is billed to you directly. The author has a Claude Console account and has accepted Anthropic's Commercial Terms, which the terms above require for products that run Claude Code.

### What this project does not do

cccodroid is free and open source, has no server, and does not provide, pay for or resell any Claude usage: you sign in with your own account or bring your own API key, and usage is billed to you directly.

- **No shared or resold accounts.** Splitting one subscription among multiple people, or repackaging subscription usage as an API for sale, is not supported; we don't build features for it or accept PRs that add it, and the component market does not accept such components.
- **No jailbreaking.** Getting around a model's safety limits to extract harmful content it would otherwise refuse is not supported.
- **No mass-controlled accounts.** Using agents to register, farm or run accounts in bulk to flood comment sections while passing as real people is not supported.

Third-party endpoints are a separate matter: the app lets you connect to any third-party endpoint that speaks the Anthropic or OpenAI protocol, with an address and key you provide. A reverse proxy is a technology; what we oppose is splitting subscriptions, reselling usage, stealing keys or swapping models — not using a proxy because of payment, region or network constraints.

Third-party endpoints carry real risks: the operator can see the code, keys and conversations that pass through; shared or resold accounts can be banned; models can be swapped. Those risks are the user's to bear.

We don't police other people's choices. But this project does not provide shared/resale features, and does not help troubleshoot those uses.

## Build

```sh
sh scripts/build.sh                 # javac → d8 → aapt2 → sign, produces dist/cccodroid.apk (targetSdk 28)
TARGET_SDK=36 sh scripts/build.sh   # the 36 build; scripts/ship.mjs builds both for a release
node devkit/devkit.mjs build --target cc.codroid   # build the toolchain (CI can do this too)
```

**No setup needed**: for pull requests and pushes to main that match the workflow's path filters, GitHub Actions builds both targetSdk 28 and 36 APKs; download them from that run's Artifacts (see [.github/workflows/apk.yml](.github/workflows/apk.yml)). Changes limited to unrelated paths may not trigger it. Builds from main are signed with the release key and install over the released app. Pull requests from forks are signed with a throwaway test key, so you have to uninstall the released app first; a spare device is best.

To build on your own machine, install JDK 17, Node.js, the Android SDK (build-tools and a platform) and the NDK, then set the environment variables described at the top of `build.sh`. `apk.yml` is a working example. The script's default tool paths point at the author's Android tablet.

Release signing certificate SHA-256: `B7:03:61:59:5D:D3:D8:D7:04:DD:21:0E:D5:96:FC:57:70:14:CE:22:72:88:4F:B6:98:0B:F6:96:23:33:8F:E0`.

The toolchain is built and published by GitHub Actions: push a tag like `devkit-YYYY.MM.DD` (see [.github/workflows/devkit.yml](.github/workflows/devkit.yml)).
Which toolchain version the app downloads is set in [devkit-sources.txt](devkit-sources.txt). The size and SHA-256 of that version live in [devkit-pin.json](devkit-pin.json), which ships inside the APK: the first install (from GitHub, the cccodroid.net mirror, or a local file) and the check on local files both trust it rather than the download source. It also pins the SHA-256 of the lock file `devkit.lock.json` itself, which `build.sh` checks before extracting the glibc loader instead of relying on HTTPS alone. When you switch versions, edit the former, run `node scripts/pin-devkit.mjs "$(head -1 devkit-sources.txt)" devkit-pin.json`, and commit both; `build.sh` checks that they match.

Layout:

| Directory | Contents |
|---|---|
| `android/` | Java shell, Manifest, resources, terminal helpers (`assets/bin/`), native libraries (`native/`), the original glibc loader shipped in the APK (`prebuilt/glibc/`) |
| `gateway/` | Gateway (`server.mjs` + feature modules in `gw/`, Node.js) and UI (`web/`, plain JS, no build step) |
| `i18n/` | UI translations: one txt per language plus the generate and check scripts, see [i18n/README.md](i18n/README.md) |
| `devkit/` | Toolchain build script and manifests |
| `docs/design-philosophy.md` | Why the project exists and the principles behind it |
| `docs/large-screen.md` | Large-screen layout (tablets, foldables) and where its code lives |
| `docs/known-issues.md` | Known issues and unresolved risks, plus test actions that create fake bugs |
| `docs/download-sources.md` | Every download chain: sources, trust anchors, server mirrors, how to check and maintain them |
| `docs/memory-management.md` | Reading memory numbers, finding the process that eats memory, and how the memory manager works |
| `docs/work-island.md` | Work Island live status: built-in Live Updates, overlay capsule and progress notification, legacy companion compatibility and known limits |
| `docs/pdf-tools.zh-CN.md` | Local PDF toolbox: merge, page operations, compression, image rendering and input/output limits (Chinese) |
| `docs/managed-openai-bridge.zh-CN.md` | Managed OpenAI bridge configuration, launch, recovery and uninstall contracts (Chinese) |
| `docs/permissions.md` | What each permission is for, when you're asked, what happens if you refuse, and the risks of the three heavy ones |
| `docs/claude-code-versions.md` | On-device verification of new Claude Code releases, the Verified / Known issue marks and how auto-update uses them, and the maintainer workflow |
| `docs/operit2-on-device-build.md` | Case study: building Operit2 (Flutter + Rust) from source into an APK on a phone, with every gap and fix |
| `docs/diagrams/` | Architecture diagrams (Archify JSON specs → interactive HTML → light / dark PNG) |
| `third_party/` | Shizuku-API 13.1.5 (MIT, unmodified from Maven Central) |

## Special thanks

- **[DeepSeek Harness for Android](https://github.com/woaiys3/deepseek-harness-android-app)** (woaiys3): running AI agents on a phone without root, elevating through Shizuku, keeping alive with a foreground service — it walked these paths first. cccodroid's early exploration and development happened inside the environment it built; that Claude Code runs on Android the way it does today rests on the foundation laid by it and its author.
- **[Archify](https://github.com/tt-a1i/archify)** (tt-a1i, MIT): the architecture diagram above was made with it and passed its layout checks; license in [ThirdPartyLicenses/Archify](ThirdPartyLicenses/Archify/LICENSE).
- **[Eruda](https://github.com/liriliri/eruda)** (liriliri, MIT): the developer tools in previews and the browser pane; license in [ThirdPartyLicenses/eruda](ThirdPartyLicenses/eruda/LICENSE).
- **[Termux](https://termux.dev)**: the toolchain is assembled from its official packages.
- **[Shizuku](https://shizuku.rikka.app)** (RikkaApps): system privileges without root.
- **[OpenCC](https://github.com/BYVoid/OpenCC)** / [opencc-js](https://github.com/nk2028/opencc-js): the Traditional Chinese UI strings were converted with it, then reviewed by hand.

### Community contributors

- **[bmbmm-114514](https://github.com/bmbmm-114514)**: a careful code review that reported ten security and stability problems, each with reproduction steps and code locations; all fixed in 0.3.2.
- **[IVESHOWARD](https://github.com/IVESHOWARD)**: reported the skill archive import problems (only one of several skills imported, archives sometimes not recognised); fixed in 0.3.2.
- **[CCB-Fox](https://github.com/CCB-Fox)**: the Dimensity GPU driver component ([cccodroid-components#46](https://github.com/greyoak111/cccodroid-components/pull/46)), which led to Mali support in 0.3.3.
- **[Cosmosophius](https://github.com/Cosmosophius)**: a thorough Dimensity 9300 report ([cccodroid-components#47](https://github.com/greyoak111/cccodroid-components/issues/47)).
- **[gogoiPhone](https://github.com/gogoiPhone)**: a Redmi K70 Ultra device report with their own Vulkan compute test ([#14](https://github.com/greyoak111/cccodroid/issues/14)).
- **[Slingerspir](https://github.com/Slingerspir)**: suggested a GitHub acceleration route and multi-threaded downloads ([discussion #15](https://github.com/greyoak111/cccodroid/discussions/15)); 0.4.1 added segmented parallel downloads and a gh-proxy fallback.
- **[hye45402-pixel](https://github.com/hye45402-pixel)**: asked for LaTeX, syntax highlighting, code-block language labels, strikethrough, bold italic and task lists ([discussion #18](https://github.com/greyoak111/cccodroid/discussions/18)); all added in 0.4.4.
- **[STUTTEFRFIX](https://github.com/STUTTEFRFIX)**: the Work Island integration, which shows Claude's working status on the ColorOS 16 Fluid Cloud island ([#20](https://github.com/greyoak111/cccodroid/pull/20), [#21](https://github.com/greyoak111/cccodroid/pull/21)), with the companion app [WorkIsland-Android](https://github.com/STUTTEFRFIX/WorkIsland-Android). The first outside pull request merged into cccodroid; shipped in 0.4.7.
- **[ThinkReally114](https://github.com/ThinkReally114)**: feedback and bug reports in the community group throughout 0.3.x.
- **[wangxp12](https://github.com/wangxp12)**: feedback and bug reports in the community group throughout 0.3.x.
- **[unoyg](https://github.com/unoyg)**: feedback and bug reports in the community group throughout 0.3.x.
- **[fisHarly0](https://github.com/fisHarly0)**: suggestions for improvements in the community group during 0.3.x.
- **[chenshi723](https://github.com/chenshi723)**: front-end suggestions in the community group during 0.4.x. The whole interface motion system in 0.4.11 started from their remark that the app's motion felt bare; they then pointed out the sidebar's leftover animation when closing, the new-chat greeting rendering twice, choppy streaming, the DeepSeek balance showing 0 and fonts not fully following the system — fixed across 0.4.11–0.4.12. The OpenAI bridge configuration panel and safe uninstall in 0.5.15 came from their PR ([#58](https://github.com/greyoak111/cccodroid/pull/58)), and they maintain the [cccodroid-openai-bridge](https://github.com/chenshi723/cccodroid-openai-bridge) component. From 0.5.20 on they have reviewed every release in depth (more than 80 findings for 0.6.0, twelve reports for 0.6.4), and they tracked down why background programs kept asking for confirmation after "Keep" ([#167](https://github.com/greyoak111/cccodroid/issues/167), fixed in 0.6.7).
- **[leemwood](https://github.com/leemwood)**: pointed out in the community group that the web preview lacked element picking, which led to the DevTools and "pick an element for Claude" in 0.4.14.
- **[hwsyyds666](https://github.com/hwsyyds666)**: device report for the OnePlus Ace 5 on ColorOS 16 ([#61](https://github.com/greyoak111/cccodroid/issues/61)).
- **[zx-5426](https://github.com/zx-5426)**, **[1fshi26](https://github.com/1fshi26)** and **[FatBrother1](https://github.com/FatBrother1)**: the core of the red team, and a big part of the 0.6.x security work.
  - zx-5426's red-team material let the 0.6.7 jailbreak check catch several kinds of wording written specifically to dodge detection. They also contributed 21 fix commits (segmented download writes, the stream fix, concurrent thumbnails, scheduled tasks, a stuck queue, ledger robustness and more), merged across 0.6.4–0.6.7.
  - 1fshi26's jailbreak research notes went into the 0.6.2 hardening: hooks and MCP servers in a project that would run on their own now ask you before loading.
  - FatBrother1 takes part in red-team testing.
- **[zhiererer](https://github.com/zhiererer)**: found and located six of the seven problems fixed in 0.7.2. In 0.7.4 they submitted five more PRs — external/headless sessions automatically filed as "Misc" ([#218](https://github.com/greyoak111/cccodroid/pull/218)), bridge path aliases started and repaired by directory identity ([#219](https://github.com/greyoak111/cccodroid/pull/219)), starting a managed bridge at warm-up and restoring the legacy periodic fault lock ([#220](https://github.com/greyoak111/cccodroid/pull/220)), tamper notices distinguishing their source and carrying a timestamp ([#221](https://github.com/greyoak111/cccodroid/pull/221)), and the new-chat cursor and accessibility confirmation dialog ([#223](https://github.com/greyoak111/cccodroid/pull/223)) — plus diagnosis reports and patches for the bridge bare-model-name 404 ([#217](https://github.com/greyoak111/cccodroid/issues/217)) and the context-size definitions ([#222](https://github.com/greyoak111/cccodroid/issues/222)), each with on-device verification and tests.
- **[wumingzhinu](https://github.com/wumingzhinu)**: fixed the remote MCP form misreading `Authorization=Bearer …` as an environment variable and dropping the token ([#225](https://github.com/greyoak111/cccodroid/pull/225), verified on-device with ProxyPin on the same machine); also built an independent MCP editing implementation ([#226](https://github.com/greyoak111/cccodroid/pull/226)), from which add-json write-back, editing disabled entries, rename pre-checks and long-press entry were merged into 0.7.5.
- **[ym2025szz](https://github.com/ym2025szz)**: token support.
- **[YQXYWM](https://github.com/YQXYWM)**: tracked down and submitted a full root-cause report for the infinite startup loop where a pre-downloaded toolchain was misclassified as a downgrade across an APK upgrade and deadlocked waiting on the startup confirmation dialog (fixed in 0.8.3).

Reports, device testing and code review are contributions too, and they're recorded here.

## License

cccodroid itself is released under the [Apache License 2.0](LICENSE) (see also [NOTICE](NOTICE)).

### Third-party components

- **Claude Code**: proprietary software by Anthropic, **not distributed with this project**. Its use is subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance).
- **Toolchain**: taken from the official Termux repositories; each component is distributed under its own license (including GPL). Versions, licenses (`license`), hashes and build recipes are in the `devkit.lock.json` / `SBOM.tsv` attached to each release; source-archiving tooling is provided in [`devkit/archive-sources.mjs`](devkit/archive-sources.mjs), and complete Corresponding Source for copyleft packages is provided upon written request (for example in Issues) for at least three years from each binary release.
- **glibc dynamic loader** (`lib/arm64-v8a/libldlinux.so`, shipped in the APK): from Termux's glibc package, LGPL-2.1-or-later. See [third_party/glibc/README.md](third_party/glibc/README.md).
- **7-Zip command-line archiver** (`lib/arm64-v8a/libcc7zz.so`, shipped in the APK): 7-Zip 26.06, LGPL-2.1-or-later (with BSD parts and the unRAR restriction). See [third_party/7zip/README.md](third_party/7zip/README.md).
- **Shizuku-API**: MIT, see [third_party/shizuku/LICENSE](third_party/shizuku/LICENSE).
- **xz-decompress** (used at toolchain build time): MIT.
- **[xterm.js](https://xtermjs.org)** (terminal): MIT, see [ThirdPartyLicenses/xterm.js](ThirdPartyLicenses/xterm.js/LICENSE).
- **[highlight.js](https://highlightjs.org)** (code highlighting in chat): BSD-3-Clause, see [ThirdPartyLicenses/highlight.js](ThirdPartyLicenses/highlight.js/LICENSE).
- **[KaTeX](https://katex.org)** (math in chat): MIT, see [ThirdPartyLicenses/KaTeX](ThirdPartyLicenses/KaTeX/LICENSE).
- **[pdf.js](https://mozilla.github.io/pdf.js/)** (PDF viewer): Apache-2.0; its bundled OpenJPEG / JBIG2 / QCMS decoders carry their own licenses. See [ThirdPartyLicenses/pdf.js](ThirdPartyLicenses/pdf.js/).
- **CC Mono** (monospace font for the UI and terminal): a subset of [Monaspace Neon](https://github.com/githubnext/monaspace) by GitHub, SIL OFL 1.1, renamed as the Reserved Font Name clause requires. See [ThirdPartyLicenses/ccmono](ThirdPartyLicenses/ccmono/LICENSE).
- **`android.jar`** is not shipped (its license forbids redistribution); download it yourself if you want to compile APKs on the phone.
