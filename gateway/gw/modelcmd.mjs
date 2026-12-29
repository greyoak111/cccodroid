import { LAST_LANG, log, tr, tz } from "./config.mjs";
import { effectiveAutoCompact, updateSettings } from "./settings-store.mjs";
import { PROVIDER, providerById } from "./providers.mjs";
import { CLAUDE_EFFORT, defaultCompactLine, effortLevelsOf, fetchModels, normEffort } from "./models.mjs";
import { effectiveModel, setSessModel } from "./sessmodel.mjs";

// 本地命令不经过 sendJson：在 reply 前按最近一次请求的界面语言即时翻译（#280）。
const L = (k, v) => tr(LAST_LANG, tz(k, v));

// ── /model 与 /effort：由网关本地处理 ─────────────────────────────────
// 为什么不让 claude 自己处理：它自带的 /model 只改「当前会话」，
// 而 GUI 每次调用都是新进程 —— 下一条消息就忘了。所以由网关记：
// 0.3.16 起：在会话里打 → 只改这个会话（sid）；新会话里打（还没会话号）→ 改全局默认。
/** 网关自己处理的命令：不交给 claude，也就不能插进正在跑的进程（queue.mjs 的 tryInject） */
export const LOCAL_CMD_RE = /^\/(model|models|effort|autocompact)(?:\s+([\s\S]*))?$/i;
export async function handleLocalCommand(name, arg, reply, sid, stopped = () => false, sessionProject = "") {
  // 清单、档位、校验都按这个会话真跑的那家：钉的 → 项目默认 → 全局（和 run.mjs、/api/models 同一套，#78）
  const now = effectiveModel(sid, null, undefined, sessionProject);
  const P = providerById(now.provider) || PROVIDER;
  const { list: models } = await fetchModels(false, P, { guess: true, withSource: true });   // 只是读清单：走 10 分钟缓存，项目那家清单地址慢时别每次干等
  // 等清单期间用户点了停止：这条命令就算撤回了，迟到的清单不能再改型号、强度或压缩线（#142-1）
  if (stopped()) return reply(L("已停止，没有改动。"), name === "models" ? "model" : name);
  const curId = now.model, curEff = now.effort;
  // 只认同名的：指定的型号不在清单里就当不知道窗口，别借默认或第一项的（#82）；没指定才按那家默认 / 第一项
  const want = curId || P.defaultModel;
  const cur = want ? models.find((m) => m.id === want) : (!P.nativeModels ? models[0] : undefined);
  const commit = (patch) => {
    // 等清单期间这个会话真跑的那家可能被改了（比如项目默认接口 A→B，审查 #122-2）：这里选中的型号是按旧那家的
    // 清单校验的，不能再写到新那家名下。同一家里型号、思考强度被别处（会话面板、设置页）改了也一样：
    // 那是更晚的选择，旧命令不能盖掉它。三样有一样变了就作废这次命令，让用户按现在的设置重来。
    const n = effectiveModel(sid, null, undefined, sessionProject), nowP = providerById(n.provider) || PROVIDER;
    if (nowP.id !== P.id || n.model !== now.model || n.effort !== now.effort) return false;
    if (sid) { setSessModel(sid, patch, null, sessionProject); return true; }
    const changes = {};
    if (patch.model !== undefined) changes.model = patch.model || null;
    if (patch.effort !== undefined) changes.effort = patch.effort || null;
    return updateSettings(changes) || "write_failed";
  };
  const staleReply = (tag, res) => reply(
    res === "write_failed"
      ? L("没改成：设置没能写入磁盘（存储可能满了或没有权限）。")
      : L("没改成：等型号清单的时候，这个会话的接口、型号或思考强度在别处被改过了。请按现在的设置重新执行一遍。"),
    tag
  );
  const scope = sid ? L("（只改这个会话）") : L("（改的是全局默认）");
  const join = (items) => items.join(L("、"));
  const modelWindow = (m) => m && m.context_window ? `${Math.round(m.context_window / 1024)}k` : L("未知");
  const modelEfforts = (m) => m && Array.isArray(m.effort?.supported_levels)
    ? (m.effort.supported_levels.length ? m.effort.supported_levels.join(" / ") : L("不支持"))
    : (P.custom && !P.local && !P.login ? `${CLAUDE_EFFORT.join(" / ")}${L("（自定义接口手动指定）")}` : L("未知"));

  // ── /autocompact ──
  // 交给 claude 自己处理的话：它写进 ~/.claude/settings.json，但我们下发的 CLAUDE_CODE_AUTO_COMPACT_WINDOW
  // 优先级更高（它会说 "env is set and takes precedence"），界面上的压缩线也要切一次模型才刷新。
  // 所以由网关接住：存进设置（和设置页那一栏是同一个值），下一轮起生效，前端收到 run_end 就刷新刻度。
  if (name === "autocompact") {
    const win = Number(cur && cur.context_window) || 0;
    const fmt = (n) => (n >= 1e6 ? +(n / 1e6).toFixed(2) + "M" : Math.round(n / 1000) + "k");
    if (!arg) {
      const v = effectiveAutoCompact(), d = v ? null : defaultCompactLine(win, P);
      const line = v ? fmt(v) + " tokens" : d ? L("默认 {n} tokens（第三方型号按窗口的八成）", { n: fmt(d) }) : L("默认（由 claude 按模型窗口决定）");
      const window = win ? L("　（当前模型窗口 {n}）", { n: fmt(win) }) : "";
      return reply(
        L("自动压缩线：**{line}**{window}\n\n用法：`/autocompact 400k`、`/autocompact 1m`；恢复默认：`/autocompact off`。设置页「自动压缩」一栏是同一个值。", { line, window }),
        "autocompact"
      );
    }
    const a = arg.trim().toLowerCase();
    let n = null;
    if (!/^(off|default|reset|auto|0)$/.test(a)) {
      const m = a.match(/^(\d+(?:\.\d+)?)\s*([km]?)$/);
      if (!m) return reply(L("看不懂 `{arg}`。写成 `400k`、`1m` 或纯数字；恢复默认用 `off`。", { arg: arg.trim() }), "autocompact");
      n = Math.round(Number(m[1]) * (m[2] === "m" ? 1e6 : m[2] === "k" ? 1e3 : 1));
      if (n < 10000) return reply(L("{n} 太小了，压缩线至少 10k。", { n: fmt(n) }), "autocompact");
    }
    const persisted = updateSettings({ autoCompactWindow: n }, { keepOnFailure: true });
    log(`⌘ /autocompact → ${n || "(默认)"}`);
    return reply(
      (n ? L("自动压缩线已设为 **{n} tokens**，下一轮起生效。", { n: fmt(n) }) : L("自动压缩线已恢复默认（由 claude 按模型窗口决定），下一轮起生效。")) +
      (n && win && n > win ? L("\n\n> **注意**：比当前模型的窗口（{n}）还大，实际会先撞上窗口上限。", { n: fmt(win) }) : "") +
      (persisted ? "" : L("\n\n> **注意**：设置没能写入磁盘，只在本次运行内生效；重启后会恢复。")),
      "autocompact",
      { autoCompactSet: !!(n && n > 0), autoCompactWindow: n }
    );
  }

  // ── /model ──
  if (name === "model" || name === "models") {
    if (!arg) {
      // 原生厂商（claude 自己认识模型）：不列清单，也不劝你手选
      if (!models.length) {
        return reply(L("当前厂商：**{provider}**（claude 原生）\n\n> 该厂商由 claude 自己决定模型，未提供可切换的模型清单 —— `/model` 在此不适用。\n> 若要指定，可直接写进 `ccapp-providers.json` 的 `defaultModel`。", { provider: P.label || P.id }), "model");
      }
      const lines = models.map((m) => {
        const on = m.id === curId ? "**▸** " : "　　";
        const img = (m.input_modalities || []).includes("image") ? L(" · 支持图片") : "";
        return L("{on}`{id}` — {name}\n　　上下文 {window}{img} · effort {eff}", { on, id: m.id, name: m.name || "", window: modelWindow(m), img, eff: modelEfforts(m) });
      }).join("\n\n");
      const note = P.nativeModels
        ? L("> 模型名由 claude 自己解析，写错会直接报错。")
        : L("> 第三方厂商对不认识的名字**可能静默回落**，所以这里挡一道，免得你以为切成功了。");
      return reply(
        L("当前厂商：**{provider}**\n当前模型：**{model}**　（effort **{effort}**）\n\n可用模型：\n\n{lines}\n\n用法：`/model <id>`　切换思考强度：`/effort`\n\n{note}", {
          provider: P.label || P.id, model: curId || L("(由 claude 决定)"), effort: curEff || L("默认"), lines, note,
        }),
        "model"
      );
    }
    const t = arg.toLowerCase().trim();
    const exact = models.find((m) => m.id.toLowerCase() === t);
    const named = models.filter((m) => (m.name || "").toLowerCase() === t);
    const partial = models.filter((m) => m.id.toLowerCase().includes(t));
    const matches = exact ? [exact] : named.length ? named : partial;
    if (matches.length > 1) return reply(L("有多个模型匹配 `{arg}`：{models}。请用完整模型 ID，避免切错。", {
      arg, models: join(matches.slice(0, 20).map((m) => "`" + m.id + "`")),
    }), "model");
    const target = matches[0];
    if (!target) {
      if (!models.length) {
        return reply(L("当前厂商（**{provider}**）未提供模型清单，`/model` 不适用。\n> 原生厂商由 claude 自己决定模型；要指定就改 `ccapp-providers.json` 的 `defaultModel`。", { provider: P.label || P.id }), "model");
      }
      return reply(
        L("没有模型 `{arg}`。\n\n可用：{models}\n\n（{provider} 收到不认识的名字可能静默回落，所以这里挡住，免得你以为切成功了）", {
          arg, models: join(models.map((m) => "`" + m.id + "`")), provider: P.label || P.id,
        }),
        "model"
      );
    }
    const eff = normEffort(target, curEff, P);
    const effChanged = eff !== curEff;
    const cr = commit({ model: target.id, effort: eff || "" });
    if (cr !== true) return staleReply("model", cr);
    return reply(
      L("已切换到 **{model}**{name}\n\n- 上下文窗口：{window}\n- 输入模态：{modalities}\n- effort 档位：{levels}\n{effortChange}\n下一条消息生效{scope}。", {
        model: target.id, name: target.name ? "（" + target.name + "）" : "", window: modelWindow(target),
        modalities: (target.input_modalities || []).join(" / "), levels: modelEfforts(target),
        effortChange: effChanged ? (eff
          ? L("- **注意**：原 effort 该模型不支持，已调为 `{eff}`\n", { eff })
          : L("- **注意**：原 effort 没有该型号的官方支持证据，已回到模型默认\n")) : "", scope,
      }),
      "model"
    );
  }

  // ── /effort ──
  if (name === "effort") {
    const levels = effortLevelsOf(cur, P);
    const dflt = cur && cur.effort && cur.effort.default_level;
    if (!levels.length) {
      return reply(cur && cur.effort
        ? L("当前模型 **{model}** 官方明确不支持调节思考强度；不会发送 `--effort`。", { model: curId || L("默认") })
        : L("当前模型 **{model}** 的官方思考档位未知；不会猜测档位，也不会发送 `--effort`。", { model: curId || L("默认") }), "effort");
    }
    if (!arg) {
      const lines = levels.map((l) =>
        `${l === curEff ? "**▸** " : "　　"}\`${l}\`` + (l === dflt ? L("　（模型默认）") : "")).join("\n");
      return reply(
        L("当前模型 **{model}** 的思考强度：**{effort}**\n\n{lines}\n\n用法：`/effort <level>`\n\n> 档位越高思考越久、通常质量越好。实测首字延迟：`low` ≈ 0.9s，`max` ≈ 2.3s。", {
          model: curId || L("默认"), effort: curEff || L("(未设置)"), lines,
        }),
        "effort"
      );
    }
    const t = arg.toLowerCase().trim();
    if (levels.includes(t)) {
      const cr = commit({ effort: t });
      if (cr !== true) return staleReply("effort", cr);
      return reply(L("思考强度已设为 **{effort}**（模型 {model}）。\n\n下一条消息生效{scope}。", { effort: t, model: curId || L("默认"), scope }), "effort");
    }
    return reply(L("`{arg}` 不是有效档位。**{model}** 支持：{levels}", {
      arg, model: curId || L("默认模型"), levels: join(levels.map((l) => "`" + l + "`")),
    }), "effort");
  }

  return reply(L("未知命令 /{name}", { name }), name);
}
