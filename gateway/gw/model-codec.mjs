/** 把不同厂商的 /models 响应归一成同一种形状。
 *  两家形状不同：DeepSeek 用 context_window/max_output_tokens/effort.supported_levels，
 *  官方 /v1/models 用 max_input_tokens/max_tokens/capabilities.*（能力位里带 supported 标记）。 */
export function normalizeModels(j) {
  const raw = Array.isArray(j && j.data) ? j.data
            : Array.isArray(j && j.models) ? j.models : [];
  return raw.filter((m) => m && m.id).map((m) => {
    const caps = m.capabilities || {};
    // 官方形状：effort 档位散在 capabilities.effort 底下，键名就是档位名
    // 只收形状对的：档位进命令行，supported_levels 不是数组的话 includes 直接抛错（v0514 复核）
    const LV = ["low", "medium", "high", "xhigh", "max"];
    let effort = null;
    if (Object.hasOwn(m, "effort")) {
      // 未声明和畸形声明必须分开；后者不允许再从目录或自定义接口默认档位补全。
      const levels = m.effort?.supported_levels, def = m.effort?.default_level;
      const lv = Array.isArray(levels) ? levels.filter((x) => LV.includes(x)) : [];
      effort = { supported_levels: lv, default_level: lv.includes(def) ? def : null };
    } else if (caps.effort && typeof caps.effort === "object") {
      const lv = LV.filter((k) => caps.effort[k]?.supported === true);
      if (lv.length || caps.effort.supported === false || LV.some((k) => typeof caps.effort[k]?.supported === "boolean"))
        effort = { supported_levels: lv, default_level: null };
    }
    // 只认已知的输入类型：这串会显示在界面上，厂商 / 第三方接口返回什么都不能原样透传（审查 v0.5.5 Web-M1）
    const rawMods = [m.input_modalities, m.modalities?.input].find((a) => Array.isArray(a) && a.length);
    const img = caps.image_input?.supported;
    const mods = rawMods?.filter((x) => ["text", "image", "audio", "video", "pdf", "document", "file"].includes(x));
    // id / 名字限长：清单可以是导入配置里的内嵌 data:，选中的 id 会进 claude 的命令行（v0514 复核）
    const model = {
      id: String(m.id).slice(0, 200),
      name: String(m.name || m.display_name || m.id).slice(0, 200),
      context_window: Number(m.context_window || m.contextWindow || m.max_input_tokens || m.limit?.context || m.context_length) || 0,
      max_output_tokens: Number(m.max_output_tokens || m.maxOutputTokens || m.max_tokens || m.limit?.output) || 0,
      input_modalities: mods?.length ? mods : img === true ? ["text", "image"] : ["text"],
      effort,
    };
    // 仅供紧随其后的目录合并使用；保持 /api/models 对外 JSON 形状不变。
    return Object.defineProperty(model, "inputModalitiesDeclared", { value: !!rawMods || typeof img === "boolean" });
  });
}

export const okWindow = (n) => Number.isInteger(n) && n >= 1024 && n <= 16777216;
// 模型名由上游决定：除了英文，也有第三方调用用中文、方括号标价格（如「中转的中转:[特价C]claude-fable-5」）。
// 只挡空白、逗号和控制 / 格式字符（换行、零宽、双向覆盖），其余交给上游；长度仍限 128。
export const MODEL_ID_RE = /^[^\s,\p{Cc}\p{Cf}]{1,128}$/u;
/** 接口卡里另加的型号：[{ id, contextWindow }]。配置能分享导入、也能手改，按形状过一遍，最多 64 个 */
export function extraModelsOf(p) {
  const seen = new Set(), out = [];
  for (const e of Array.isArray(p && p.extraModels) ? p.extraModels : []) {
    const id = e && typeof e.id === "string" ? e.id.trim() : "";
    if (!MODEL_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, contextWindow: okWindow(Number(e.contextWindow)) ? Number(e.contextWindow) : 0 });
    if (out.length >= 64) break;
  }
  return out;
}

/** 一次 API 调用的【提示词总量】= 那一刻的上下文占用。
 *  三部分相加才是完整提示词：未命中缓存的 + 命中缓存的 + 本次写入缓存的。
 *  ⚠️ 千万不要拿 result 事件里的 usage 当上下文用 —— 那是整轮所有调用的累计和，
 *  一轮里几十次工具调用加起来能报出比窗口还大好几倍的数字。 */
export const promptTokens = (u) => u
  ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
  : 0;
