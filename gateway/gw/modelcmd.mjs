import { SETTINGS, saveSettings } from "./settings-store.mjs";
import { effectiveModel, flushSessModel, sessModel, setSessModel } from "./sessmodel.mjs";
import { PROVIDER, providerById } from "./providers.mjs";
import { defaultCompactLine, effortLevelsOf, fetchModels, normEffort } from "./models.mjs";
import { effectiveAutoCompact, setAutoCompact } from "./stream.mjs";
import { projectById, projectOfDir } from "./projects.mjs";

export const LOCAL_CMD_RE = /^\/(model|effort|autocompact)(?:\s+([\s\S]*))?$/i;
const SAVE_ERR = "⚠️ 设置文件没写进去（存储满了或没权限），下面改的只在这次运行里有效，重启后会还原。";
const fmt = (n) => (n >= 1e6 ? +(n / 1e6).toFixed(2) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : String(n));

export async function handleLocalCommand(cmd, arg, finish, sid, aborted) {
  const res = await runLocalCommand(`/${String(cmd || "").toLowerCase()}${arg ? " " + arg : ""}`, sid);
  if (aborted && aborted()) return false;
  if (finish) finish(res.text || "", res);
  return true;
}

export async function runLocalCommand(line, sid) {
  const m = LOCAL_CMD_RE.exec(String(line || "").trim());
  if (!m) return { text: "" };
  const cmd = m[1].toLowerCase(), arg = (m[2] || "").trim();
  const cur = effectiveModel(sid);
  const P = providerById(cur.provider) || PROVIDER;
  const effSaved = SETTINGS.effort || "";
  const curId = cur.model, curEff = cur.effort || effSaved;
  const sessPin = sid && sessModel(sid);

  const stale = () => {
    const after = effectiveModel(sid), nowP = providerById(after.provider) || PROVIDER;
    return nowP.id !== P.id || after.model !== cur.model || after.effort !== cur.effort;
  };
  const staleReply = (k) => ({ text: "没改成：等待模型清单期间会话或接口已切换，请按当前设置重试。", [k]: undefined });

  if (cmd === "autocompact") {
    const list = await fetchModels(false, P).catch(() => []);
    const info = list.find((x) => x.id === (curId || P.defaultModel));
    const win = info?.context_window || 1048576;
    if (!arg) {
      const v = effectiveAutoCompact(), d = !v ? defaultCompactLine(win, P) : null;
      return {
        text:
          `自动压缩线：**${v ? fmt(v) + " tokens" : d ? `默认 ${fmt(d)} tokens` : "默认（由 Antigravity 按模型窗口决定）"}**${win ? `（当前模型窗口 ${fmt(win)}）` : ""}\n\n` +
          `用法：\n- \`/autocompact 160k\` 或 \`/autocompact 160000\`：自定义压缩阈值\n- \`/autocompact auto\`：恢复默认`,
        compactWindow: v,
      };
    }
    const low = arg.toLowerCase();
    let n = null;
    if (!["off", "auto", "default", "reset", "none", "0"].includes(low)) {
      const km = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(low);
      if (!km) return { text: `格式不对：**${arg}**。请写数字或带 \`k\`，如 \`/autocompact 200k\` 或 \`/autocompact auto\`。` };
      const u = km[2] ? km[2].toLowerCase() : "";
      n = Math.round(parseFloat(km[1]) * (u === "m" ? 1e6 : u === "k" ? 1e3 : 1));
    }
    const saved = setAutoCompact(n);
    return {
      text: (n ? `自动压缩线已设为 **${fmt(n)} tokens**。` : "自动压缩线已恢复默认。") + (saved ? "" : "\n\n" + SAVE_ERR),
      compactWindow: effectiveAutoCompact(),
    };
  }

  if (cmd === "model") {
    const list = await fetchModels(false, P).catch(() => []);
    if (!arg) {
      const shown = list.slice(0, 30);
      const bullets = shown.map((x) => {
        const w = x.context_window ? ` *(${fmt(x.context_window)})*` : "";
        const mark = x.id === curId ? " ← 当前" : "";
        return `- \`${x.id}\` — ${x.name}${w}${mark}`;
      }).join("\n");
      return {
        text:
          `当前模型：**${curId || "(默认)"}**（思考强度 **${curEff || "high"}**）\n\n` +
          (list.length ? `可选模型（${P.label || P.id}）：\n${bullets}\n\n` : "") +
          `用法：\`/model <模型 id>\` · \`/model default\``,
      };
    }
    if (["default", "reset", "clear"].includes(arg.toLowerCase())) {
      if (stale()) return staleReply("model");
      let saved = true;
      if (sid && sessPin) { setSessModel(sid, { provider: sessPin.provider === P.id ? undefined : sessPin.provider, model: "" }); saved = flushSessModel(); }
      else { SETTINGS.model = null; saved = saveSettings(); }
      const n = effectiveModel(sid);
      return {
        text: `已恢复默认模型（${n.model || "默认"}）。` + (saved ? "" : "\n\n" + SAVE_ERR),
        model: n.model,
        effort: n.effort,
      };
    }
    if (stale()) return staleReply("model");
    const hit = list.find((x) => x.id === arg) || list.find((x) => x.id.toLowerCase() === arg.toLowerCase());
    const id = hit ? hit.id : arg;
    let saved = true;
    if (sid) { setSessModel(sid, { provider: P.id, model: id }); saved = flushSessModel(); }
    else { SETTINGS.model = id; saved = saveSettings(); }
    return {
      text: `已切换到模型 **${id}**。` + (saved ? "" : "\n\n" + SAVE_ERR),
      model: id,
    };
  }

  if (cmd === "effort") {
    const list = await fetchModels(false, P).catch(() => []);
    const info = list.find((x) => x.id === (curId || P.defaultModel));
    const ok = effortLevelsOf(info, P);
    if (!arg) {
      return { text: `当前思考强度：**${curEff || "high"}**。\n可选档位：${ok.map((x) => `\`${x}\``).join(" · ")}` };
    }
    if (stale()) return staleReply("effort");
    const lv = arg.toLowerCase();
    if (["auto", "default", "reset", "clear"].includes(lv)) {
      let saved = true;
      if (sid) { setSessModel(sid, { effort: "" }); saved = flushSessModel(); }
      else { SETTINGS.effort = null; saved = saveSettings(); }
      return { text: "思考强度已恢复默认。", effort: null };
    }
    const mapped = normEffort(info, lv, P);
    if (!mapped) return { text: `不支持的思考强度：**${arg}**。可选：${ok.join(" / ")}` };
    let saved = true;
    if (sid) { setSessModel(sid, { effort: mapped }); saved = flushSessModel(); }
    else { SETTINGS.effort = mapped; saved = saveSettings(); }
    return {
      text: `思考强度已设为 **${mapped}**。` + (saved ? "" : "\n\n" + SAVE_ERR),
      effort: mapped,
    };
  }
  return { text: "" };
}
