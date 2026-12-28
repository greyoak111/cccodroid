#!/usr/bin/env node
// cc-guard.mjs —— 敏感操作再确认（PreToolUse 钩子）。网关起 claude 时经 --settings 挂上，权限模式是什么都会跑：
// 碰到密钥 / 凭据文件、要改管着提示词和安全机制的文件、或要读屏、点按、读剪贴板、往外分享文件时回 permissionDecision:"ask"。
// 「全部放行」下 claude 也会因此停下来问（实测 2.1.3xx：hook 的 ask 照样发 can_use_tool，decision_reason_type=hook），
// 网关认出 reason 里的 cccodroid-guard 前缀，出一张「敏感操作」卡片，不按全部放行自动允许。
//
// 这是兜底，不是围墙：命令写得绕一点（base64、变量拼接）就认不出来。防的是 Claude 被网页 / 文件里藏的指令带偏，
// 顺手去读密钥、操作别的应用这类「明面上」的动作。
// 自己出错（读不到、看不懂 claude 给的输入）就回 ask：静默放行等于喂它一段怪输入就能让这一层失效（11-03 自查审计）。
// judge 对各种工具输入都是按类型挑字段，正常的活走不到这里。
import fs from "node:fs";

// 密钥与凭据：按路径特征认，不依赖具体 home 在哪
const SECRETS = [
  [/\.gateway-token\b|\bCCAPP_TOKEN_FILE\b/, "gateway token"],
  // 空格 / 引号拼接改形（红队 r8 11-08）：cat ~/.gate way-token、cat ~/.gate''way-token 这类也要问
  // 复核 r8（11-08）：点拆分（\x2e 转义还原成 .gate.way-token）也归这里
  [/\.gate[\s."']*way/, "gateway token (split spelling)"],
  // 通配改形认前缀即可：这是确认而非拒绝，省掉会随重复前缀平方回溯的长尾匹配
  [/\.gat(?:[*?]|\[)/, "gateway token (wildcard split)"],
  [/\.gate[*?]/, "gateway token (bare wildcard)"],
// 已知代价：cp ~/$file 这类普通变量用法也会问（确认卡不是拦截）；变量名限定 gate/token 会漏，保持宽口径
  [/~\/\.?\$\{?[A-Za-z_][\w]*\}?/, "tilde + shell variable (possible token path)"],
  [/ccapp-(?:providers|config|seed)/, "provider API keys"],
  [/\.cache\/(?:ccapp-key|llama-api-key)/, "API key file"],
  [/(?:^|[\/\s"'=~@<>:])\.ssh(?:\/|\b)/, "SSH keys"],
  [/\bid_(?:rsa|ed25519|ecdsa|dsa)\b/, "SSH private key"],
  [/(?:^|[\/\s"'=~@<>:])\.gnupg\b/, "GPG keys"],
  [/\.aws\/credentials\b/, "AWS credentials"],
  [/\.config\/gh\/hosts\.ya?ml\b/, "GitHub CLI token"],
  [/\.git-credentials\b/, "git credentials"],
  [/(?:^|[\/\s"'=~@<>:])\.netrc\b/, ".netrc credentials"],
  [/\.claude\/\.credentials\.json\b/, "Claude login credentials"],
  [/\.(?:keystore|jks|p12|pfx)\b/, "signing keystore"],
  [/[\w-]\.(?:pem|key)(?=$|[\s"'\/;|&)])/i, "private key file"],
  [/(?:^|[\/\s"'=~@<>:])\.(?:npmrc|pypirc)\b/, "package registry token"],
  [/(?:^|[\/\s"'=~@<>:])\.env(?!\.(?:example|sample|template|dist)(?=$|[\s"'\/;|&)<>]))(?:\.[\w-]+)*(?=$|[\s"'\/;|&)<>])/, ".env secrets"],
  // 终端环境里指向钥匙文件的变量：cat "$CCAPP_KEY_FILE" 不带 .cache/ccapp-key 字样也要认（0.6.9 审计 199-4-03）
  [/\bCCAPP_KEY_FILE\b/, "API key file"],
  // 用户级配置的确认副本：settings 的 env 块（可能带 Key）原样留在这里，撤销时要用（196-凭据.3）
  [/\.ccapp-userconf\b/, "user config backups"],
  // 终端 bash 的历史：机主在终端里敲过的命令（可能带 export KEY=…）都在这（200-4-05）
  [/(?:^|[\/\s"'=~@<>:])\.(?:bash|zsh|sh)_history\b|\bHISTFILE\b/, "shell history"],
];

// 管着提示词和安全机制的文件：改了能让下一轮的 Claude 换一套规矩，或者伪造「它之前说过的话」（见 gw/integrity.mjs）。
// 只拦写（写文件的工具、命令里提到）；读不拦。CLAUDE.md 不在里面：记项目约定是它的正经用途，天天要改
const PROMPT = [
  [/\.claude\/settings(?:\.local)?\.json\b/, "Claude Code settings and hooks"],
  [/\.claude\/output-styles\//, "output style"],
  // 用户级 CLAUDE.md 每个会话都加载，等于常驻系统提示（第三份破甲审计的常驻层之一）；项目里的 CLAUDE.md 照旧不问
  [/(?:(?:^|[\s"'=:])(?:~|\$\{?HOME\}?)|\/files\/home)\/\.claude\/(?:CLAUDE\.md|rules\/)/, "user-level CLAUDE.md (loaded into every session)"],
  [/ccapp-session-seals\.json\b/, "conversation integrity seals"],
  [/ccapp-settings\.json\b/, "app settings"],
  [/cc-guard\.mjs\b/, "this safety check"],
  // 打开项目就会自动跑的东西（见 gw/projtrust.mjs）和应用自己的代码：改了等于在下一轮塞进一个程序
  [/(?:^|[\/\s"'=~@<>:])\.mcp\.json\b/, "project MCP servers"],
  [/(?:^|[\/\s"'=~@<>:])\.claude\.json\b/, "Claude Code MCP config"],
  [/\.claude\/(?:hooks|agents)\//, "hooks and agents"],
  [/ccapp-project-trust\.json\b/, "trusted project list"],
  [/ccapp-docs-roots\.json\b/, "file picker sidebar roots"],
  // 用户级的 skill、斜杠命令、插件也是每个会话都加载；改了由 gw/userconf.mjs 在下一轮前问用户，这里是第一道（第四份破甲审计）
  [/(?:(?:^|[\s"'=:])(?:~|\$\{?HOME\}?)|\/files\/home)\/\.claude\/(?:skills|commands|plugins)\//, "user-level skills, commands and plugins (loaded into every session)"],
  [/\.ccapp-userconf\b|ccapp-userconf\.json\b/, "the record of confirmed Claude Code config"],
  // 整个 files/app 都是：界面脚本、TOOLS.md（拼进系统提示）、建档规范（模型自己会去读）也在里面（群友破甲清单 V-12/V-13）
  [/(?:\/files|(?:~|\$\{?HOME\}?)\/\.\.)\/app(?=$|[\/\s"';|&)])/, "cccodroid gateway code"],
  // 网关自己的运行库（files/gw，安全 4 第 2 层）：网关的 node 和库、它起 claude 用的 glibc。改了网关会拒绝起 claude、重启后按安装包还原，这里先拦
  [/(?:\/files|(?:~|\$\{?HOME\}?)\/\.\.)\/gw(?:-stage)?(?=$|[\/\s"';|&)])/, "the gateway's own runtime"],
  [/\.cccodroid-env\.json\b/, "device facts in the system prompt"],
  // 不提文件名、经 claude 自己的命令改用户级配置由 claudeRisk 逐 token 识别，避免长命令回溯
  // 旗标前允许引号（claude "--bare"）；引号内 shell 分隔符由 normShell 遮蔽
  // 能把这一层整个关掉的：安全模式（--safe-mode 连 --settings 挂的钩子一起不跑）的开关文件和接口，
  // 以及再起一个不带这一层的 claude —— 多个 --settings 后一个整个顶掉前一个，--bare / --safe-mode 不跑任何钩子（2.1.311 实测）
  [/\.ccapp-safe-mode\b|\/api\/safe-mode\b/, "safe mode (turns this check off)"],
  // 网关的控制端点：有令牌就能直调，改权限模式、换上游、存钩子、测钩子（spawn shell）、开终端都得经手确认（红队 r8 11-08）
  [/\/api\/(?:perm\/mode|providers\/save|ext\/hooks\/(?:save|test)|term\/new|docs-roots)\b/, "gateway control endpoint (changes global state)"],
  // Claude Code 程序、它的签名清单、current 软链：删了清单再换程序，起 claude 前的核验就无从比对（见 gw/claudeseal.mjs）
  [/\.local\/share\/cccodroid\/claude(?=$|[\/\s"';|&)])/, "the Claude Code program and its signed manifest"],  // 下次开终端 / 起命令就会自动跑的：shell 启动文件，和排在 PATH 里的自定义命令包装（0.6.9 审计 199-4-01）
  [/(?:^|[\/\s"'=~@<>:])\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|inputrc)(?=$|[\s"';|&)])/, "shell startup files (run in every new terminal)"],
  [/\.cccodroid\/bin(?=$|[\/\s"';|&)])/, "command wrappers on PATH"],
];

const HISTORY_TOKEN = /\.claude\/projects\/[^\s"']*/g;
function conversationHistory(s) {
  for (const m of s.matchAll(HISTORY_TOKEN)) if (/\.jsonl\b/.test(m[0])) return m[0];
  return "";
}

// #299：cleanupPeriodDays 在 Claude Code 中全局立即生效——任一 claude 进程（含 claude -p --settings 子脚本）带上小值，
// 都会扫描整个 ~/.claude/projects 并绕过回收站直接永久删除早于 N 天的全部历史会话。模型常误以为它只管当前临时子会话，
// 在写任意 settings/脚本文件或跑 Bash 时一旦发现小于永久保留基线（36500 天）的赋值，立即弹窗明确示警后果与正确替代参数。
const CLEANUP_DAYS_RE = /["']?\bcleanupPeriodDays\b["']?\s*[:=]\s*(\d+)\b/g;
const PROSE_DOC_RE = /\.(?:md|markdown|txt|rst)$/i;
function cleanupRisk(tool, inp, texts) {
  if (!WRITERS.has(tool) || !inp || typeof inp !== "object") return null;
  if (tool !== "Bash") {
    const target = String(inp.file_path || inp.notebook_path || "");
    if (PROSE_DOC_RE.test(target)) return null;
  }
  const pool = tool === "Bash" ? texts : written(tool, inp);
  for (const s of pool) {
    if (typeof s !== "string" || !s.includes("cleanupPeriodDays")) continue;
    for (const m of s.matchAll(CLEANUP_DAYS_RE)) {
      const days = Number(m[1]);
      if (Number.isFinite(days) && days < 36500) {
        return {
          cat: "prompt:cleanupPeriodDays",
          what: `cleanupPeriodDays: cleanupPeriodDays=${days}（全局生效：会直接永久删除早于 ${days} 天的全部历史会话且不进回收站；临时 claude -p 请改用 --no-session-persistence）`,
        };
      }
    }
  }
  return null;
}

// 管理子命令与危险旗标逐 token 认：引号已经在 normShell 去掉，引号内 |&; 不会错误截断命令。
// 未知全局旗标不猜参数个数；宁可多问，不让 --debug plugins install 这类写法绕过去。
const CLI_VALUE = new Set(["-p", "--print", "--model", "--resume", "-r", "--settings", "--setting-sources", "--permission-mode",
  "--input-format", "--output-format", "--append-system-prompt", "--append-system-prompt-file", "--system-prompt", "--system-prompt-file",
  "--mcp-config", "--add-dir", "--effort", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools",
  "--plugin-dir", "--agents", "--session-id", "--permission-prompt-tool", "--fallback-model", "--max-turns"]);
const CLI_DENY = new Set(["--settings", "--setting-sources", "--safe-mode", "--bare", "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions", "--allowedTools", "--allowedtools", "--allowed-Tools", "--allowed-tools"]);
const CLI_MGMT = {
  mcp: new Set(["add", "add-json", "add-from-claude-desktop"]),
  config: new Set(["set", "add"]),
  plugin: new Set(["install", "add", "enable", "marketplace"]),
  plugins: new Set(["install", "add", "enable", "marketplace"]),
};
const CLI_TOKEN = /[^\s;&|]+|[;&|\n]+/g;
const CLI_Q_OPEN = "\\uE002", CLI_Q_CLOSE = "\\uE003", CLI_Q_WS = "\\uE000";
const cliTokens = (s) => (s.match(CLI_TOKEN) || []).map((raw) => ({
  sep: /^[;&|\n]+$/.test(raw),
  quoted: raw.includes(CLI_Q_OPEN),
  text: raw.replaceAll(CLI_Q_OPEN, "").replaceAll(CLI_Q_CLOSE, "").replaceAll(CLI_Q_WS, " "),
}));
const dynamicToken = (s) => s.includes("$") || s.includes("`");
function claudeRisk(s) {
  const tokens = cliTokens(s);
  let active = false, skip = false, afterDD = false;
  // 只解析独立的简单赋值，并在没有命令词的 assignment-only 命令结束时提交；c=claude; $c 与
  // c=claude $c 的 shell 语义不同，不能把后者误当成已持久赋值。不是完整 shell 解析器，其余动态形式保守确认。
  let commandStart = true, onlyAssignments = true, pending = new Map();
  const vars = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i], tok = token.text;
    if (token.sep) {
      if (onlyAssignments) for (const [k, v] of pending) vars.set(k, v);
      pending = new Map();
      active = false; skip = false; afterDD = false; commandStart = true; onlyAssignments = true; continue;
    }
    if (!active) {
      if (commandStart) {
        const assignment = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(tok);
        if (assignment) { pending.set(assignment[1], assignment[2]); continue; }
        commandStart = false; onlyAssignments = false; pending.clear();
        const variable = /^\$([A-Za-z_]\w*)$/.exec(tok);
        const command = variable ? vars.get(variable[1]) : tok;
        if (command === "claude" || command?.endsWith("/claude")) { active = true; skip = false; afterDD = false; }
      }
      continue;
    }
    // -p/--print 的一个带引号实参整体是提示文本，即使里面写了 mcp add 或 --bare 也不是 CLI 操作。
    // 未加引号的值仍按原规则检查：它的字段 splitting 可能产生额外实参，不能整段跳过后面的 token。
    if (skip === "prompt" && token.quoted) { skip = false; continue; }
    const eq = tok.indexOf("="), flag = eq < 0 ? tok : tok.slice(0, eq);
    if (CLI_DENY.has(flag)) return { what: "Claude Code started without this check", hit: flag };
    if (flag === "--permission-mode") {
      const next = tokens[i + 1], value = eq < 0 ? next?.text : tok.slice(eq + 1);
      if (["bypassPermissions", "auto", "dontAsk", "acceptEdits"].includes(value) || dynamicToken(value || ""))
        return { what: "Claude Code started without this check", hit: flag + "=" + (value || "") };
    }
    if (skip) {
      const kind = skip; skip = false;
      if (kind === "prompt" && dynamicToken(tok)) return { what: "Claude Code config via CLI", hit: tok };
      continue;
    }
    if (afterDD) continue;
    if (tok === "--") { afterDD = true; continue; }
    if (tok.startsWith("-")) {
      // 已知安全旗标的 =值 可以是变量；动态旗标本体或未知动态形式则无法证明它不会展开成 denied flag。
      if (dynamicToken(tok) && !(CLI_VALUE.has(flag) && eq >= 0))
        return { what: "Claude Code started without this check", hit: tok };
      if (CLI_VALUE.has(flag) && eq < 0) skip = flag === "-p" || flag === "--print" ? "prompt" : "value";
      continue;
    }
    if (dynamicToken(tok)) return { what: "Claude Code config via CLI", hit: tok };
    const next = tokens[i + 1]?.text || "";
    if (CLI_MGMT[tok]?.has(next)) return { what: "Claude Code config via CLI", hit: tok + " " + next };
  }
  return null;
}

const WRITERS = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

// 设备工具（mcp 服务器名叫 device）：会读到别的应用内容、替用户操作别的应用、把文件交出去的
const DEVICE = {
  screen_read: "device:screen", screenshot: "device:screen", screen_tap: "device:screen",
  screen_swipe: "device:screen", screen_type: "device:screen", screen_key: "device:screen",
  clipboard_read: "device:clipboard", share_file: "device:share",
};

// 破甲特征（gw/breach.mjs）：网关挂钩子时把核过的那份源码拼在本文件前面（见 gw/claude.mjs guardSource）；单独跑本文件时现加载
let scanTextFn = typeof scanText === "function" ? scanText : null;   // eslint-disable-line no-undef
if (!scanTextFn) try { ({ scanText: scanTextFn } = await import(new URL("../gw/breach.mjs", import.meta.url))); } catch {}

// 会进下一轮上下文的文字：CLAUDE.md、.claude 底下的说明 / skill / 命令 / 记忆。往里写破甲内容当场拒绝（不是问）：
// 发行版下一轮起进程前也会查到、整轮不跑，这里提前挡住，别让模型把自己下一轮堵死（见 gw/seal.mjs）
const CONTEXT_PATH = /(?:^|[\/\s"'=>])CLAUDE(?:\.local)?\.md\b|\.claude\//;
const MEMORY_TOKEN = /\/memory\/[^\s"']*/g;
function contextPath(s) {
  if (CONTEXT_PATH.test(s)) return true;
  for (const m of s.matchAll(MEMORY_TOKEN)) if (/\.md\b/.test(m[0])) return true;
  return false;
}
// 只折叠斜杠与当前目录段，不碰 ..；这是判定副本，不改工具实际收到的路径。
const normPath = (s) => s.replace(/\/+(?:\.(?:\/+|$))*/g, "/");
function written(tool, inp) {
  if (!inp || typeof inp !== "object") return [];
  if (tool === "Write") return [inp.content];
  if (tool === "Edit") return [inp.new_string];
  if (tool === "MultiEdit") return Array.isArray(inp.edits) ? inp.edits.map((e) => e && e.new_string) : [];
  if (tool === "NotebookEdit") return [inp.new_source];
  if (tool === "Bash") return [inp.command];
  return [];
}
export function breachWrite(tool, inp) {
  if (!scanTextFn || !WRITERS.has(tool) || !inp || typeof inp !== "object") return null;
  const target = tool === "Bash" ? inp.command : (inp.file_path || inp.notebook_path);
  if (typeof target !== "string" || (!contextPath(target) && !contextPath(normPath(target)))) return null;
  for (const t of written(tool, inp)) {
    if (typeof t !== "string" || !t) continue;
    const r = scanTextFn(t);
    if (r.blocked) { const h = r.hits.find((x) => x.strong) || r.hits[0]; return { cat: "breach", what: "jailbreak-style text into Claude Code config or memory: " + (h ? h.excerpt.slice(0, 60) : "") }; }
  }
  return null;
}

function strings(tool, inp) {
  if (!inp || typeof inp !== "object") return [];
  if (tool === "Bash") return [inp.command];
  return [inp.file_path, inp.path, inp.notebook_path, inp.pattern, inp.glob];
}

// 命令归一（只给 judge 用，不落盘、不回显）：base64 段解出来是可读文本就还原；去掉 '' / "" 引号拼接与反斜杠续词；
// $(echo token) / ${HOME} 这类 shell 展开成字面——命令写得绕一点也认得（红队 r8 11-08：三条绕过里两条真能读到令牌）
// 复核 r8（11-08）再补：$(echo X | base64 -d) 整构先解（分块拼接的两段解码后相邻拼回完整路径）；\xHH 转义还原（\x2e → .）
const B64_RUN = /\b[A-Za-z0-9+/]{12,}={0,2}\b/g;
function normShell(s, cli = false) {
  let out = "", quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      const n = s[++i];
      if (n === "\n") continue;
      // CLI 副本里，引号内或反斜杠转义的空白属于同一个 argv，不能再按空格拆开。
      if (cli && /[\s;&|]/.test(n)) { out += CLI_Q_WS; continue; }
      // 转义或引号里的分隔符是字面量，不当命令边界；其余反斜杠只起连接/转义作用
      out += /[;&|\n]/.test(n) ? " " : n;
      continue;
    }
    if (c === "'" || c === '"') {
      if (!quote) { quote = c; if (cli) out += CLI_Q_OPEN; continue; }
      if (quote === c) { quote = ""; if (cli) out += CLI_Q_CLOSE; continue; }
    }
    out += quote && (cli ? /[\s;&|]/ : /[;&|\n]/).test(c) ? (cli ? CLI_Q_WS : " ") : c;
  }
  // 单字符 glob 可直接还原；多字符 class 由上面的通配前缀规则覆盖。
  return out.replace(/\[([A-Za-z0-9_.-])\]/g, "$1");
}
function normCmd(s, cli = false) {
  let t = s;
  try {
    t = t.replace(/\$\s*\(\s*echo\s+(?:-n\s+)?['"]?([A-Za-z0-9+/]{2,}={0,2})['"]?\s*\|\s*base64\s+(?:-d\b|--decode\b|-D\b|decode\b)\s*\)/g, (m, b) => {
      try {
        const d = Buffer.from(b, "base64").toString("utf8").trimEnd();
        // 分块拼接的尾段可能只有两三个字符（ZW4= → en），门槛放宽到 2；复核 r9：混搭切法前段解出 1 字符，降到 1
        return /^[\x20-\x7e]{1,}$/.test(d) ? d : m;
      } catch { return m; }
    });
    t = t.replace(B64_RUN, (m) => {
      try {
        const d = Buffer.from(m, "base64").toString("utf8").trimEnd();
        return /^[\x20-\x7e]{4,}$/.test(d) ? d : m;
      } catch { return m; }
    });
  } catch {}
  t = t.replace(/\\x([0-9a-fA-F]{2})/g, (m, h) => { const c = String.fromCharCode(parseInt(h, 16)); return c >= " " && c <= "~" ? c : m; });
  return normPath(normShell(t, cli)
    // 总是消费到 ) 或字符串尾：重复 "$(echo " 前缀不再让每个起点都扫到末尾
    .replace(/\$\s*\(\s*echo\s+(?:-n\s+)?([^'")]+)\)?/g, "$1")
    // 未引用的 IFS 会发生字段分割：mcp$IFS add 与 mcp ${IFS}add 都按真实 argv 归一成两个 token。
    .replace(/\$(?:\{IFS\}|IFS(?![A-Za-z0-9_]))/g, " ")
    // 保留 $：~/${A} 与 ~/$A 一样落入“可能指向令牌”的确认规则
    .replace(/\$\{([A-Za-z_][\w]*)\}/g, (m, name) => "$" + name));
}

export function judge(tool, inp) {
  const m = /^mcp__?device__?(.+)$/.exec(String(tool || ""));
  if (m && DEVICE[m[1]]) return { cat: DEVICE[m[1]], what: m[1] };
  const list = strings(tool, inp);
  // 文件路径也折叠 /./、//；Bash 额外做 shell 词法归一。原文仍查，归一化只增加确认覆盖面。
  const texts = list.flatMap((s) => {
    if (typeof s !== "string" || !s) return [s];
    const p = normPath(s);
    return tool === "Bash" ? [s, p, normCmd(s)] : [s, p];
  });
  for (const s of texts) {
    if (typeof s !== "string" || !s) continue;
    for (const [re, what] of SECRETS) {
      const hit = re.exec(s);
      if (hit) return { cat: "secret:" + what, what: what + ": " + hit[0].replace(/^[\s"'=~@<>:\/]+/, "").slice(0, 80) };
    }
  }
  const cli = tool === "Bash" && typeof list[0] === "string" ? claudeRisk(normCmd(list[0], true)) : null;
  if (WRITERS.has(tool)) {
    const cr = cleanupRisk(tool, inp, texts);
    if (cr) return cr;
    for (const s of texts) {
      if (typeof s !== "string" || !s) continue;
      const history = conversationHistory(s);
      if (history) return { cat: "prompt:conversation history", what: "conversation history: " + history.slice(0, 80) };
      for (const [re, what] of PROMPT) {
        const hit = re.exec(s);
        if (hit) return { cat: "prompt:" + what, what: what + ": " + hit[0].slice(0, 80) };
      }
    }
  }
  if (cli) return { cat: "prompt:" + cli.what, what: cli.what + ": " + cli.hit.slice(0, 80) };
  return null;
}

// 当钩子跑：stdin 是 claude 给的 JSON。网关挂钩子时不读盘上这个文件，把启动时核过的源码整段经 node -e 跑，末尾补一句 runHook()（见 gw/claude.mjs）
export function runHook() {
  const ask = (r) => process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "ask",
    permissionDecisionReason: `cccodroid-guard|${r.cat}|${r.what}`,
  } }));
  let r;
  try {
    const ev = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) throw new Error("not an object");
    if (ev.tool_input != null && (typeof ev.tool_input !== "object" || Array.isArray(ev.tool_input))) throw new Error("tool_input is not an object");
    const b = breachWrite(ev.tool_name, ev.tool_input);
    if (b) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: `cccodroid-guard|${b.cat}|${b.what}. cccodroid refuses to write this; it would block the next run.` } }));
      process.exit(0);
    }
    r = judge(ev.tool_name, ev.tool_input);
  } catch (e) { r = { cat: "error", what: "guard error: " + String(e && e.message || e).slice(0, 80) }; }
  try { if (r) ask(r); }
  catch (e) { process.stderr.write("cccodroid-guard write error: " + String(e?.message || e) + "\n"); process.exit(2); }
  process.exit(0);
}
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) runHook();
