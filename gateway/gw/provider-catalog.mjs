// 配置文件缺失时的最小兜底：等价于历史行为（DeepSeek）
export const BUILTIN_PROVIDER = {
  id: "deepseek",
  label: "DeepSeek",
  baseUrl: "https://api.deepseek.com/anthropic",
  modelsUrl: "https://api.deepseek.com/models",
  modelsAuth: "bearer",      // 拉清单时的认证风格: bearer | x-api-key | none
  authStyle: "bearer",       // 给 claude 的变量: bearer→AUTH_TOKEN, x-api-key→API_KEY
  apiKey: "",
  nativeModels: false,       // true = claude 原生认识的厂商，不覆盖模型
  defaultModel: "deepseek-flash",
  fallbackModels: [],
};

// ── 内置厂商目录 ──────────────────────────────────────────────────────
// 都是各家**官方文档**给 Claude Code 用的 Anthropic 兼容端点（2026-11-13 逐个复核，并实测路由存在）：
//   DeepSeek  api-docs.deepseek.com/guides/agent_integrations/claude_code
//   智谱 GLM   docs.bigmodel.cn/cn/guide/develop/claude
//   通义千问   help.aliyun.com/zh/model-studio/claude-code
//   Kimi      platform.kimi.com/docs/guide/agent-support
//   Kimi Code Plan  www.kimi.com/code/docs/en/third-party-tools/claude-code.html（2026-12-10，订阅与按量 Key 不通用）
//   2026-10-26 补齐（官方文档 + 不带密钥探测 /v1/messages 回 401、对照路径 404）：
//   MiniMax   platform.minimaxi.com/docs/m-plan/claude-code.md（国内已换 api.minimax.cn）
//   MiniMax M Plan  platform.minimax.cn/docs/m-plan/usage-rules.md#api-query（订阅 Key 与按量 Key 不通用；额度接口只认订阅 Key）
//   火山方舟   docs.volcengine.com/docs/ark/coding-plan-personal-ai-claude-code（只有 Coding Plan 有 Anthropic 端点）
//   小米 MiMo  mimo.mi.com/docs/zh-CN/tokenplan/integration/claudecode
//   阶跃星辰   platform.stepfun.com/docs/zh/step-plan/integrations/claude-code.md
//   百度千帆   cloud.baidu.com/doc/qianfan-docs/s/6mh3e6gjp、cloud.baidu.com/doc/qianfan/s/Dmrabu8b6
//   腾讯混元   cloud.tencent.com/document/product/1823/130070（混元原平台迁到 TokenHub，按量地址不带 /anthropic）
//   美团 LongCat longcat.chat/platform/docs/zh/ClaudeCode.html
//   xAI Grok  docs.x.ai/openapi.json（POST /v1/messages "compatible with the Anthropic API"）
//   Meta Muse dev.meta.ai/docs/coding-agents
// 名字规矩：界面不是中文时显示 labelEn，所以厂商、线路都给英文名；模型显示名一律英文。
// claude 直连这些端点（ANTHROPIC_BASE_URL + 密钥变量），不需要协议转换。
// 配置文件只存用户自己的东西（密钥、选的线路、改过的默认模型）；目录本身随版本更新。
// 能力目录只写当前线路的证据。levels=[] 是官方明确不支持调节；省略 effort 是未知，二者都不能回退成通用五档。
const E_ALL = ["low", "medium", "high", "xhigh", "max"];
const E_LHM = ["low", "high", "max"];
const E_LMH = ["low", "medium", "high"];
const E_LMH_MAX = ["low", "medium", "high", "max"];
const E_LMH_X = ["low", "medium", "high", "xhigh"];
const E_LH = ["low", "high"];
const E_LHX = ["low", "high", "xhigh"];
const E_NONE = [];
const catalogModel = (id, name, context_window = 0, max_output_tokens = 0, levels = null, default_level = null) => ({
  id, name, context_window, max_output_tokens,
  ...(levels ? { effort: { supported_levels: [...levels], default_level } } : {}),
});
const pickModels = (all, ids) => ids.map((id) => all.find((m) => m.id === id)).filter(Boolean);

const DEEPSEEK_MODELS = [
  catalogModel("deepseek-flash", "DeepSeek V4.1 Flash", 1048576, 393216, E_LHM, "high"),
  catalogModel("deepseek-v4-pro", "DeepSeek V4 Pro", 1048576, 393216, E_LHM, "high"),
];
const GLM_MODELS = [
  catalogModel("glm-5.3", "GLM-5.3", 1000000, 131072, E_LHM, "max"),
  catalogModel("glm-5.3-flash", "GLM-5.3 Flash", 1000000, 131072, E_LHM, "max"),
  catalogModel("glm-5.3-flashx", "GLM-5.3 FlashX", 1000000, 131072, E_LHM, "max"),
  catalogModel("glm-5.3-flashx-legal", "GLM-5.3 FlashX Legal", 1000000, 131072),
  catalogModel("glm-5.2", "GLM-5.2", 1000000, 131072, E_ALL, "max"),
  catalogModel("glm-5.1", "GLM-5.1", 202752, 131072, E_NONE),
  catalogModel("glm-5", "GLM-5", 202752, 131072, E_NONE),
  catalogModel("glm-5-turbo", "GLM-5 Turbo", 202752, 131072, E_NONE),
  catalogModel("glm-4.7", "GLM-4.7", 202752, 131072, E_NONE),
  catalogModel("glm-4.7-flashx", "GLM-4.7 FlashX", 202752, 131072, E_NONE),
  catalogModel("glm-4.7-flash", "GLM-4.7 Flash", 202752, 131072, E_NONE),
  catalogModel("glm-4.6", "GLM-4.6", 202752, 131072, E_NONE),
  catalogModel("glm-4.5-air", "GLM-4.5 Air", 131072, 98304, E_NONE),
  catalogModel("glm-4.5-airx", "GLM-4.5 AirX", 0, 0, E_NONE),
  catalogModel("glm-4.5-flash", "GLM-4.5 Flash", 131072, 98304, E_NONE),
  catalogModel("glm-4-long", "GLM-4 Long", 0, 0, E_NONE),
  catalogModel("glm-4-flashx-250414", "GLM-4 FlashX 250414", 0, 0, E_NONE),
  // 官方参数表 32768、模型概览 16K 冲突：不把一个争议值冒充确定上限。
  catalogModel("glm-4-flash-250414", "GLM-4 Flash 250414 (official output docs conflict)", 0, 0, E_NONE),
];
const GLM_PLAN_MODELS = pickModels(GLM_MODELS, ["glm-5.2", "glm-4.7"]);

const QWEN_MODELS = [
  catalogModel("qwen4-max", "Qwen4 Max (output depends on thinking)", 1000000, 262144, E_LHX, "high"),
  catalogModel("qwen3.8-max", "Qwen3.8 Max", 1000000, 131072),
  catalogModel("qwen3.8-flash", "Qwen3.8 Flash", 1000000, 131072),
  catalogModel("qwen3.7-max", "Qwen3.7 Max", 1000000, 131072),
  catalogModel("qwen3.7-plus", "Qwen3.7 Plus", 1000000, 131072),
  catalogModel("qwen3.6-plus", "Qwen3.6 Plus", 1000000, 65536),
  catalogModel("qwen3.5-plus", "Qwen3.5 Plus", 1000000, 65536),
  catalogModel("qwen-plus", "Qwen Plus", 1000000, 32768),
  catalogModel("qwen-plus-latest", "Qwen Plus Latest", 1000000, 32768),
  catalogModel("qwen3.7-flash", "Qwen3.7 Flash (official output docs conflict)", 1000000, 0),
  catalogModel("qwen3.6-flash", "Qwen3.6 Flash", 1000000, 65536),
  catalogModel("qwen3.5-flash", "Qwen3.5 Flash", 1000000, 65536),
  catalogModel("qwen-flash", "Qwen Flash", 1000000, 32768),
  catalogModel("qwen3-coder-flash", "Qwen3 Coder Flash", 1000000, 65536),
  catalogModel("qwen3-vl-plus", "Qwen3 VL Plus", 262144, 32768),
  catalogModel("qwen3.8-2.4t-a95b", "Qwen3.8 2.4T A95B", 1000000, 131072),
  catalogModel("qwen3.8-27b", "Qwen3.8 27B", 1000000, 131072),
  catalogModel("qwen3.6-27b", "Qwen3.6 27B", 262144, 65536),
  catalogModel("qwen3.5-397b-a17b", "Qwen3.5 397B A17B (detail-page limits)", 262144, 65536),
  catalogModel("qwen3.5-122b-a10b", "Qwen3.5 122B A10B (detail-page limits)", 262144, 65536),
  catalogModel("qwen3.5-27b", "Qwen3.5 27B (detail-page limits)", 262144, 65536),
  catalogModel("qwen3.5-35b-a3b", "Qwen3.5 35B A3B (detail-page limits)", 262144, 65536),
  catalogModel("qwen3.8-max-0902", "Qwen3.8 Max 0902", 1000000, 131072),
  catalogModel("qwen3.7-max-2026-05-20", "Qwen3.7 Max 2026-05-20", 1000000, 131072),
  catalogModel("qwen3.7-max-2026-06-08", "Qwen3.7 Max 2026-06-08", 1000000, 131072),
  catalogModel("qwen3.7-plus-2026-05-26", "Qwen3.7 Plus 2026-05-26", 1000000, 131072),
  catalogModel("qwen3.6-plus-2026-04-02", "Qwen3.6 Plus 2026-04-02", 1000000, 65536),
  catalogModel("qwen3.5-plus-2026-04-20", "Qwen3.5 Plus 2026-04-20", 1000000, 65536),
  catalogModel("qwen3.5-plus-2026-02-15", "Qwen3.5 Plus 2026-02-15", 1000000, 65536),
  catalogModel("qwen3.7-flash-2026-07-15", "Qwen3.7 Flash 2026-07-15 (official output docs conflict)", 1000000, 0),
  catalogModel("qwen3.6-flash-2026-04-16", "Qwen3.6 Flash 2026-04-16", 1000000, 65536),
  catalogModel("qwen3.5-flash-2026-02-23", "Qwen3.5 Flash 2026-02-23", 1000000, 65536),
  catalogModel("qwen-flash-2025-07-28", "Qwen Flash 2025-07-28", 1000000, 32768),
  catalogModel("qwen4-max-preview", "Qwen4 Max Preview (retired; routed to Qwen4 Max)", 1000000, 262144, E_LHX, "high"),
];
const QWEN_CODING_MODELS = [
  ...pickModels(QWEN_MODELS, ["qwen3.7-plus", "qwen3.6-plus"]),
  catalogModel("kimi-k2.5", "Kimi K2.5 (Alibaba Coding Plan)", 0, 0),
  catalogModel("glm-5", "GLM-5 (Alibaba Coding Plan)", 0, 0),
  catalogModel("MiniMax-M2.5", "MiniMax M2.5 (Alibaba Coding Plan)", 0, 0),
  ...pickModels(QWEN_MODELS, ["qwen3.5-plus"]),
];
const QWEN_TOKEN_MODELS = [
  catalogModel("auto", "Auto (dynamic Token Plan router)", 0, 0),
  ...pickModels(QWEN_MODELS, ["qwen4-max", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash"]),
  catalogModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash (Token Plan)", 0, 0),
  catalogModel("deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 (Token Plan)", 0, 0),
  catalogModel("deepseek-v4-pro", "DeepSeek V4 Pro (Token Plan)", 0, 0),
  catalogModel("deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813 (Token Plan)", 0, 0),
  catalogModel("deepseek-v4-flash-0731", "DeepSeek V4 Flash 0731 (Token Plan)", 0, 0),
  catalogModel("glm-5.4", "GLM-5.4 (Token Plan)", 0, 0),
  catalogModel("glm-5.3", "GLM-5.3 (Token Plan)", 0, 0),
  catalogModel("glm-5.2", "GLM-5.2 (Token Plan)", 0, 0),
  ...pickModels(QWEN_MODELS, ["qwen4-max-preview"]),
];

const KIMI_MODELS = [
  catalogModel("kimi-k3.1-pro", "Kimi K3.1 Pro", 1048576, 1048576, E_LHM, "max"),
  catalogModel("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", 1048576, 1048576, E_LHM, "max"),
  catalogModel("kimi-k3", "Kimi K3", 1048576, 1048576, E_LHM, "max"),
];
const KIMI_PLAN_MODELS = [
  catalogModel("kimi-for-coding", "Kimi for Coding · K2.8 Preview", 1048576, 32768, E_LHM, "max"),
  catalogModel("kimi-for-coding-highspeed", "Kimi for Coding · K2.7 Code Highspeed", 262144, 32768, E_NONE),
  catalogModel("k3", "Kimi K3 (retires 2026-12-18; context is plan-dependent)", 1048576, 1048576, E_LHM, "high"),
  catalogModel("k3-256k", "Kimi K3 256K (retires 2026-12-18)", 262144, 262144, E_LHM, "high"),
  catalogModel("k3.1-pro", "Kimi K3.1 Pro (context is plan-dependent)", 1048576, 1048576, E_LHM, "high"),
  catalogModel("k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed (2x usage cost)", 1048576, 1048576, E_LHM, "high"),
];
const MINIMAX_MODELS = [
  catalogModel("MiniMax-M4", "MiniMax M4", 1000000, 0, E_ALL, "max"),
  catalogModel("MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", 1000000, 0, E_ALL, "max"),
  catalogModel("MiniMax-M3", "MiniMax M3 (legacy)", 1000000, 0, E_NONE),
];
const ARK_MODELS = [
  catalogModel("ark-code-latest", "Ark Code Latest (console-selected; dynamic capabilities)", 0, 0),
  catalogModel("doubao-seed-evolving", "Doubao Seed Evolving", 1048576, 262144, E_ALL, "high"),
  catalogModel("doubao-seed-2.1-pro", "Doubao Seed 2.1 Pro", 1048576, 262144, E_ALL, "high"),
  catalogModel("kimi-k3.1-pro", "Kimi K3.1 Pro", 1048576, 1048576, E_ALL, "max"),
  catalogModel("deepseek-v4-pro", "DeepSeek V4 Pro", 1048576, 393216, E_ALL, "high"),
  catalogModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1048576, 393216, E_ALL, "high"),
  catalogModel("deepseek-v4.1-flash-economy", "DeepSeek V4.1 Flash Economy", 1048576, 393216, E_ALL, "high"),
  catalogModel("doubao-seed-2.1-lite", "Doubao Seed 2.1 Lite", 1048576, 262144, E_ALL, "high"),
  catalogModel("deepseek-v4-flash", "DeepSeek V4 Flash", 1048576, 393216, E_ALL, "high"),
  catalogModel("glm-5.3", "GLM 5.3", 1000000, 131072),
  catalogModel("glm-5.3-flash", "GLM 5.3 Flash", 1048576, 131072, E_ALL, "max"),
  catalogModel("kimi-k2.8-preview", "Kimi K2.8 Preview", 1048576, 131072),
  catalogModel("doubao-seed-2.0-mini", "Doubao Seed 2.0 Mini", 262144, 131072, E_ALL, "medium"),
];
const MIMO_MODELS = [
  catalogModel("mimo-v2.6-pro", "MiMo V2.6 Pro", 1048576, 131072),
  catalogModel("mimo-v2.6-flash", "MiMo V2.6 Flash", 1048576, 131072),
  catalogModel("mimo-v2.6-pro-ultraspeed", "MiMo V2.6 Pro UltraSpeed (PAYG custom service; Plan Pro/Max)", 1048576, 131072),
];
const STEP_MODELS = [
  catalogModel("step-5", "Step 5", 1000000, 65536, E_ALL),
  catalogModel("step-5-preview", "Step 5 Preview", 1000000, 65536, E_LMH),
  catalogModel("step-3.7-flash", "Step 3.7 Flash", 256000, 256000, E_LMH, "medium"),
  catalogModel("step-3.5-flash-2603", "Step 3.5 Flash 2603", 256000, 256000, E_LH),
  catalogModel("step-3.5-flash", "Step 3.5 Flash", 256000, 256000),
  catalogModel("step-router-v1", "Step Router V1 (Step Plan only; dynamic capabilities)", 0, 0),
  catalogModel("step-1o-turbo-vision", "Step-1o Turbo Vision", 32768, 32768),
];
const STEP_PAYG_MODELS = pickModels(STEP_MODELS, ["step-5", "step-5-preview", "step-3.7-flash", "step-3.5-flash-2603", "step-3.5-flash", "step-1o-turbo-vision"]);
const STEP_PLAN_MODELS = pickModels(STEP_MODELS, ["step-5", "step-5-preview", "step-3.7-flash", "step-3.5-flash-2603", "step-3.5-flash", "step-router-v1"]);

const QIANFAN_MODELS = [
  catalogModel("qianfan-code-latest", "Qianfan Code Latest (Token Plan console-selected; dynamic capabilities)", 0, 0),
  catalogModel("ernie-5.5-flash-preview", "ERNIE 5.5 Flash Preview", 1048576, 1048576),
  catalogModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash (official output docs conflict)", 1048576, 0),
  catalogModel("deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 (official output docs conflict)", 1048576, 0),
  catalogModel("deepseek-v4-pro", "DeepSeek V4 Pro (official output docs conflict)", 1048576, 0),
  catalogModel("deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813 (official output docs conflict)", 1048576, 0),
  catalogModel("glm-5.3", "GLM 5.3", 1048576, 131072),
  catalogModel("glm-5.3-flash", "GLM 5.3 Flash", 1048576, 131072),
  catalogModel("kimi-k2.6", "Kimi K2.6 (retiring)", 262144, 262144),
  catalogModel("deepseek-v4-flash-0731", "DeepSeek V4 Flash 0731 (historical fallback)", 0, 0),
  catalogModel("deepseek-v4-flash", "DeepSeek V4 Flash (historical fallback)", 0, 0),
  catalogModel("glm-5.2", "GLM 5.2 (historical fallback)", 0, 0),
  catalogModel("glm-5.1", "GLM 5.1 (historical fallback)", 0, 0),
  catalogModel("qwen3.5-397b-a17b", "Qwen3.5 397B A17B", 262144, 65536),
  catalogModel("qwen3.5-122b-a10b", "Qwen3.5 122B A10B", 262144, 65536),
  catalogModel("qwen3.5-35b-a3b", "Qwen3.5 35B A3B", 262144, 65536),
  catalogModel("qwen3.5-27b", "Qwen3.5 27B", 262144, 65536),
  catalogModel("ernie-light-dt-1.0", "ERNIE Light DT 1.0", 1048576, 131072),
  catalogModel("ernie-5.1", "ERNIE 5.1", 131072, 65536),
  catalogModel("glm-5", "GLM 5 (historical fallback)", 0, 0),
  catalogModel("deepseek-v3.2", "DeepSeek V3.2", 0, 32768),
  catalogModel("deepseek-v3.1-250821", "DeepSeek V3.1 250821", 0, 0),
  catalogModel("deepseek-v3", "DeepSeek V3", 0, 8192),
  catalogModel("qwen3-coder-480b-a35b-instruct", "Qwen3 Coder 480B", 131072, 65536),
  catalogModel("qwen3-coder-30b-a3b-instruct", "Qwen3 Coder 30B", 131072, 32768),
  catalogModel("qwen3-next-80b-a3b-instruct", "Qwen3 Next 80B Instruct", 131072, 32768),
  catalogModel("qwen3-235b-a22b-instruct-2507", "Qwen3 235B Instruct", 131072, 32768),
  catalogModel("qwen3-30b-a3b-instruct-2507", "Qwen3 30B Instruct", 131072, 32768),
  catalogModel("qwen3-30b-a3b", "Qwen3 30B A3B", 32768, 8192),
  catalogModel("qwen3-32b", "Qwen3 32B", 32768, 8192),
  catalogModel("qwen3-14b", "Qwen3 14B", 32768, 8192),
  catalogModel("qwen3-8b", "Qwen3 8B", 32768, 8192),
  catalogModel("deepseek-v3.2-think", "DeepSeek V3.2 Think", 0, 32768),
  catalogModel("deepseek-v3.1-think-250821", "DeepSeek V3.1 Think 250821", 0, 0),
  catalogModel("deepseek-r1-250528", "DeepSeek R1 250528", 0, 0),
  catalogModel("deepseek-r1-distill-qwen-32b", "DeepSeek R1 Distill 32B", 0, 8192),
  catalogModel("deepseek-r1-distill-qwen-14b", "DeepSeek R1 Distill 14B", 0, 8192),
  catalogModel("qwen3-next-80b-a3b-thinking", "Qwen3 Next 80B Thinking", 131072, 32768),
  catalogModel("qwen3-235b-a22b-thinking-2507", "Qwen3 235B Thinking", 131072, 32768),
  catalogModel("qwen3-30b-a3b-thinking-2507", "Qwen3 30B Thinking", 131072, 32768),
  catalogModel("qwen3-vl-32b-instruct", "Qwen3-VL 32B Instruct", 131072, 32768),
  catalogModel("qwen3-vl-8b-instruct", "Qwen3-VL 8B Instruct", 131072, 32768),
  catalogModel("qwen3-vl-30b-a3b-instruct", "Qwen3-VL 30B Instruct", 131072, 32768),
  catalogModel("qwen3-vl-235b-a22b-instruct", "Qwen3-VL 235B Instruct", 131072, 32768),
  catalogModel("qwen3-vl-32b-thinking", "Qwen3-VL 32B Thinking", 131072, 32768),
  catalogModel("qwen3-vl-8b-thinking", "Qwen3-VL 8B Thinking", 131072, 32768),
  catalogModel("qwen3-vl-30b-a3b-thinking", "Qwen3-VL 30B Thinking", 131072, 32768),
  catalogModel("qwen3-vl-235b-a22b-thinking", "Qwen3-VL 235B Thinking", 131072, 32768),
];
const QIANFAN_PLAN_MODELS = pickModels(QIANFAN_MODELS, ["qianfan-code-latest", "ernie-5.5-flash-preview", "deepseek-v4.1-flash-1017", "deepseek-v4-pro-0813", "glm-5.3", "glm-5.3-flash", "ernie-light-dt-1.0"]);

const HUNYUAN_MODELS = [
  catalogModel("hy4-flash", "Hy4 Flash", 1048576, 65536),
  catalogModel("hy4", "Hy4", 1048576, 65536, ["high"], "high"),
  catalogModel("hy3", "Hy3", 256000, 128000, E_LH, "high"),
  catalogModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash (TokenHub)", 1000000, 384000),
  catalogModel("deepseek-v4-pro", "DeepSeek V4 Pro (TokenHub)", 1000000, 384000, E_LHM, "high"),
  catalogModel("glm-5.4", "GLM 5.4 (TokenHub)", 1000000, 131072),
  catalogModel("glm-5.3", "GLM 5.3 (TokenHub)", 1000000, 131072, E_LHM, "max"),
  catalogModel("kimi-k3.1-pro", "Kimi K3.1 Pro (TokenHub)", 1048576, 1048576),
  catalogModel("minimax-m4", "MiniMax M4 (TokenHub)", 1000000, 262144),
  catalogModel("minimax-m3.1-flash", "MiniMax M3.1 Flash (TokenHub)", 1000000, 524288),
  catalogModel("step-5", "Step 5 (TokenHub)", 1000000, 65536),
  catalogModel("step-5-preview", "Step 5 Preview (TokenHub)", 1000000, 65536),
  catalogModel("mimo-v2.6-pro", "MiMo V2.6 Pro (TokenHub)", 1048576, 131072),
  catalogModel("mimo-v2.6-flash", "MiMo V2.6 Flash (TokenHub)", 1048576, 131072),
  catalogModel("deepseek/deepseek-flash", "DeepSeek Flash (TokenHub direct)", 1000000, 384000),
  catalogModel("deepseek/deepseek-v4-flash-0731", "DeepSeek V4 Flash 0731 (TokenHub direct)", 1000000, 384000),
  catalogModel("deepseek/deepseek-v4-flash", "DeepSeek V4 Flash (TokenHub direct)", 1000000, 384000),
  catalogModel("deepseek/deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813 (TokenHub direct)", 1000000, 384000),
  catalogModel("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro (TokenHub direct)", 1000000, 384000),
  catalogModel("deepseek/deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision Exp (exact context unknown)", 0, 384000),
  catalogModel("deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017 (TokenHub)", 1000000, 384000),
  catalogModel("deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813 (TokenHub)", 1000000, 384000),
  catalogModel("deepseek-v4-flash-202605", "DeepSeek V4 Flash 202605 (exact limits unknown)", 0, 0),
  catalogModel("deepseek-v4-pro-202606", "DeepSeek V4 Pro 202606 (exact limits unknown)", 0, 0),
  catalogModel("glm-5.3-flash", "GLM 5.3 Flash (TokenHub)", 1000000, 131072, E_LHM, "max"),
  catalogModel("glm-5.3-flashx", "GLM 5.3 FlashX (TokenHub)", 1000000, 131072, E_LHM, "max"),
  catalogModel("glm-5.2", "GLM 5.2 (TokenHub)", 1000000, 131072, E_ALL, "max"),
  catalogModel("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro HighSpeed (TokenHub)", 1048576, 1048576),
  catalogModel("kimi-k3", "Kimi K3 (TokenHub)", 1048576, 1048576, E_LHM, "max"),
  catalogModel("kimi-k2.8-preview", "Kimi K2.8 Preview (TokenHub)", 1048576, 1048576),
  catalogModel("kimi-k2.7-code-highspeed", "Kimi K2.7 Code HighSpeed (TokenHub)", 262144, 262144),
  catalogModel("minimax-m3", "MiniMax M3 (TokenHub; official output not published)", 1048576, 0),
  catalogModel("kimi-k2.7-code", "Kimi K2.7 Code (Token Plan retires 2027-01-07)", 262144, 262144),
  catalogModel("kimi-k2.6", "Kimi K2.6 (TokenHub)", 262144, 262144),
  catalogModel("mimo-v2.5-pro", "MiMo V2.5 Pro (TokenHub)", 1048576, 131072),
  catalogModel("hunyuan-role-latest", "Hunyuan Role Latest (exact limits unknown)", 0, 0),
  catalogModel("hy-role", "Hy-Role (exact limits unknown)", 0, 0),
];
const HUNYUAN_PLAN_MODELS = [
  catalogModel("tc-code-latest", "Auto (Token Plan console-selected; dynamic capabilities)", 0, 0),
  ...pickModels(HUNYUAN_MODELS, ["deepseek-v4.1-flash-1017", "deepseek-v4-pro-0813", "hy4-flash", "hy4", "minimax-m3.1-flash", "minimax-m3", "glm-5.4", "glm-5.3", "glm-5.3-flash", "kimi-k3.1-pro", "kimi-k2.7-code", "kimi-k3", "mimo-v2.6-flash", "glm-5.2", "minimax-m4", "step-5", "hy3"]),
];

const LONGCAT_MODELS = [
  catalogModel("LongCat-2.5", "LongCat 2.5", 1048576, 262144),
  catalogModel("LongCat-2.5-Preview", "LongCat 2.5 Preview (current limits unknown)", 0, 0),
  catalogModel("LongCat-2.0", "LongCat 2.0 (catalog-assisted limits)", 1048576, 131072),
];
const XAI_MODELS = [
  catalogModel("grok-4.7", "Grok 4.7 (no official text-output cap)", 500000, 0, E_LMH_X, "high"),
  catalogModel("grok-4.6", "Grok 4.6 (no official text-output cap)", 500000, 0, E_LMH_X, "high"),
  catalogModel("grok-4.5", "Grok 4.5", 500000, 500000, E_LMH_X, "high"),
  catalogModel("grok-4.3", "Grok 4.3", 1000000, 30000, E_LMH_X, "low"),
  catalogModel("grok-4.20-0309-reasoning", "Grok 4.20 Reasoning", 1000000, 30000),
  catalogModel("grok-4.20-0309-non-reasoning", "Grok 4.20 Non-reasoning", 1000000, 30000),
  catalogModel("grok-4.20-multi-agent-0309", "Grok 4.20 Multi-Agent (beta)", 1000000, 30000),
];
const META_MODELS = [
  catalogModel("muse-wonder-1.0", "Muse Wonder 1.0 (preview)", 1048576, 131072, E_ALL, "max"),
  catalogModel("muse-spark-1.3", "Muse Spark 1.3", 1048576, 131072, E_ALL, "high"),
  catalogModel("muse-ember-1.1", "Muse Ember 1.1", 1048576, 524288, E_ALL, "max"),
  catalogModel("muse-ember-1.0", "Muse Ember 1.0", 1048576, 524288, E_ALL, "max"),
  catalogModel("muse-spark-1.2", "Muse Spark 1.2", 1048576, 131072),
  catalogModel("muse-spark-1.1", "Muse Spark 1.1", 1048576, 131072),
];

const HUAWEI_MODELS = [
  catalogModel("openpangu-2.1-pro", "openPangu 2.1 Pro (nominal 512K/128K; exact limits unknown)", 0, 0),
  catalogModel("openpangu-2.0-pro", "openPangu 2.0 Pro", 524288, 131072),
  catalogModel("openpangu-2.0-flash", "openPangu 2.0 Flash", 524288, 131072),
  catalogModel("glm-5.4", "GLM-5.4 (nominal 1M/128K; exact limits unknown)", 0, 0),
  catalogModel("glm-5.3", "GLM-5.3", 1000000, 131072),
  catalogModel("glm-5.2-arkts-spark", "GLM-5.2 ArkTS Spark (nominal 198K/128K; exact limits unknown)", 0, 0),
  catalogModel("glm-5.2", "GLM-5.2", 1000000, 131072),
  catalogModel("deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017", 1000000, 384000),
];
const HUAWEI_PLAN_MODELS = pickModels(HUAWEI_MODELS, ["glm-5.3", "deepseek-v4.1-flash-1017"]);
const JD_MODELS = [
  catalogModel("GLM-5.2", "GLM-5.2 (JoyMaaS; host limits unknown)", 0, 0),
  catalogModel("GLM-5.3", "GLM-5.3 (JoyMaaS; host limits unknown)", 0, 0),
  catalogModel("kimi-k3", "Kimi K3 (JoyMaaS; host limits unknown)", 0, 0),
];
const SENSENOVA_MODELS = [
  catalogModel("sensenova-6.8-flash", "SenseNova 6.8 Flash (Messages effort docs conflict)", 0, 0),
  catalogModel("sensenova-6.8-flash-lite", "SenseNova 6.8 Flash Lite", 262144, 65536, E_LMH, "high"),
  catalogModel("deepseek-flash", "DeepSeek V4.1 Flash (SenseNova)", 1048576, 393216, E_LHM, "high"),
];
// 完整 ID 使用原厂模型页与 Claude Code 型号配置；别名会随账户、组织和 pin 移动，能力保持未知。
// default_level 是 Claude Code 默认；官方只给 API 默认而没给 CC 默认时保留 null。
export const CLAUDE_MODELS = [
  ["opus", "Opus（当前别名）"], ["sonnet", "Sonnet（当前别名）"], ["haiku", "Haiku（当前别名）"], ["fable", "Fable（当前别名）"],
  ["claude-fable-5-2", "Fable 5.2", 1000000, 128000, E_ALL, "medium"],
  ["claude-opus-5-5", "Opus 5.5", 1000000, 128000, E_ALL, "medium"],
  ["claude-sonnet-5-5", "Sonnet 5.5", 1000000, 128000, E_ALL, "medium"],
  ["claude-haiku-5-5", "Haiku 5.5", 1000000, 128000, E_ALL, "medium"],
  ["claude-fable-5-1", "Fable 5.1", 1000000, 128000, E_ALL, "high"],
  ["claude-fable-5", "Fable 5", 1000000, 128000, E_ALL, "high"],
  ["claude-opus-5", "Opus 5", 1000000, 128000, E_ALL, "high"],
  ["claude-opus-4-8", "Opus 4.8", 1000000, 128000, E_ALL, "high"],
  ["claude-opus-4-7", "Opus 4.7", 1000000, 128000, E_ALL, "xhigh"],
  ["claude-opus-4-6", "Opus 4.6", 1000000, 128000, E_LMH_MAX, "high"],
  ["claude-opus-4-5-20251101", "Opus 4.5（已弃用，2027-01-22 退役）", 200000, 64000, E_LMH, null],
  ["claude-sonnet-5", "Sonnet 5", 1000000, 128000, E_ALL, "high"],
  ["claude-sonnet-4-6", "Sonnet 4.6", 1000000, 128000, E_LMH_MAX, "high"],
  ["claude-haiku-4-5-20251001", "Haiku 4.5", 200000, 64000, E_NONE, null],
  ["claude-mythos-5-2", "Mythos 5.2（受限）", 1000000, 128000, E_ALL, null],
  ["claude-mythos-5-1", "Mythos 5.1（受限）", 1000000, 128000, E_ALL, null],
  ["claude-mythos-5", "Mythos 5（受限）", 1000000, 128000, E_ALL, null],
].map(([id, name, context_window = 0, max_output_tokens = 0, levels, default_level = null]) => ({
  id, name, context_window, max_output_tokens, input_modalities: ["text", "image"],
  ...(levels ? { effort: { supported_levels: [...levels], default_level } } : {}),
}));
export const PROVIDER_CATALOG = {
  anthropic: {
    label: "Claude 账户登录", labelEn: "Claude account sign-in", group: "claude", login: true, nativeModels: true,
    baseUrl: "https://api.anthropic.com", authStyle: "x-api-key", defaultModel: null,
    hint: "用 Claude 订阅账户（Pro / Max / Team）。登录由 Claude Code 自己完成，网关不碰凭据。",
    hintEn: "Use a Claude subscription (Pro / Max / Team). Claude Code signs in by itself; the gateway never touches your credentials.",
  },
  "anthropic-key": {
    label: "Claude API Key", group: "claude", nativeModels: true,
    baseUrl: "https://api.anthropic.com", authStyle: "x-api-key",
    modelsUrl: "https://api.anthropic.com/v1/models", modelsAuth: "x-api-key", defaultModel: null,
    keyUrl: "https://platform.claude.com/settings/keys",
    hint: "Claude 开发者平台的 API Key，按量计费。",
    hintEn: "An API key from the Claude Developer Platform, billed per use.",
    fallbackModels: CLAUDE_MODELS,
  },
  deepseek: {
    label: "DeepSeek", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://api.deepseek.com/anthropic", modelsUrl: "https://api.deepseek.com/models",
    defaultModel: "deepseek-flash", fastModel: "deepseek-flash",
    keyUrl: "https://platform.deepseek.com/api_keys",
    catalog: "deepseek",
    fallbackModels: DEEPSEEK_MODELS,
  },
  glm: {
    label: "智谱 GLM", labelEn: "Zhipu GLM", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "glm-5.2", fastModel: "glm-4.7",
    extraEnv: { API_TIMEOUT_MS: "3000000" },
    endpoints: [
      { id: "cn", keyScope: "cn-payg", billingMode: "payg", catalog: "zai", label: "国内 · 按量／标准 API", labelEn: "China · Pay as you go", baseUrl: "https://open.bigmodel.cn/api/anthropic",
        modelsUrl: "https://open.bigmodel.cn/api/paas/v4/models", keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys", defaultModel: "glm-5.2", fastModel: "glm-4.7", fallbackModels: GLM_MODELS },
      { id: "cn-plan", keyScope: "cn-plan", billingMode: "subscription", billingKind: "glm", catalog: "zai-coding-plan", label: "国内 · Coding Plan", labelEn: "China · Coding Plan", baseUrl: "https://open.bigmodel.cn/api/anthropic",
        modelsUrl: "", keyUrl: "https://docs.bigmodel.cn/cn/guide/develop/claude", defaultModel: "glm-5.2", fastModel: "glm-4.7", fallbackModels: GLM_PLAN_MODELS },
      { id: "intl", keyScope: "intl", billingMode: "payg", catalog: "zai", label: "国际 · z.ai", labelEn: "International · z.ai", baseUrl: "https://api.z.ai/api/anthropic",
        modelsUrl: "https://api.z.ai/api/paas/v4/models", keyUrl: "https://z.ai/manage-apikey/apikey-list", defaultModel: "glm-5.2", fastModel: "glm-4.7", fallbackModels: GLM_MODELS },
    ],
    hint: "国内标准 API、个人 Coding Plan、团队 Coding Plan 的新建 Key 互不通用；同 URL 也要选对线路和对应 Key。Plan 的 Anthropic 清单只放官方 Claude Code 指南明确使用的 GLM-5.2／4.7。国际按量与 Plan 的 Key 隔离未核实，暂保留一个国际 Key 作用域。",
    hintEn: "New standard, personal-plan and team-plan keys in China are separate even though the URL is shared. The China Plan fallback follows the official Claude Code guide. International pay-as-you-go/plan key separation is not yet documented, so one international key scope remains.",
    fallbackModels: GLM_MODELS,
  },
  qwen: {
    label: "通义千问 Qwen", labelEn: "Alibaba Qwen", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
    defaultModel: "qwen4-max", fastModel: "qwen3.8-flash", catalog: "alibaba",
    endpoints: [
      { id: "payg", keyScope: "cn-payg", billingMode: "payg", label: "按量计费 · dashscope", labelEn: "Pay as you go · dashscope", baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic",
        modelsUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/models", defaultModel: "qwen4-max", fastModel: "qwen3.8-flash", fallbackModels: QWEN_MODELS },
      { id: "coding", keyScope: "cn-coding", billingMode: "subscription", label: "Coding Plan", baseUrl: "https://coding.dashscope.aliyuncs.com/apps/anthropic",
        defaultModel: "qwen3.7-plus", fastModel: "qwen3.7-plus", fallbackModels: QWEN_CODING_MODELS },
      { id: "token", keyScope: "cn-token", billingMode: "subscription", label: "Token Plan", baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic",
        defaultModel: "qwen4-max", fastModel: "qwen3.8-flash", fallbackModels: QWEN_TOKEN_MODELS },
    ],
    hint: "按量 sk-、Coding Plan sk-sp- 与 Token Plan 的 Key／地址不能混用。Coding 与 Token Plan 各有官方白名单，不能共用按量清单；auto 是动态路由，固定窗口和 effort 未知。",
    hintEn: "Pay-as-you-go, Coding Plan and Token Plan keys/URLs are separate. Each plan has its own official allowlist; auto is a dynamic router with no fixed context or effort metadata.",
    fallbackModels: QWEN_MODELS,
  },
  kimi: {
    label: "Kimi", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "kimi-k3.1-pro", fastModel: "kimi-k3.1-pro-highspeed",
    endpoints: [
      { id: "cn", keyScope: "cn-payg", billingMode: "payg", catalog: "moonshotai-cn", label: "国内 · 按量计费", labelEn: "China · Pay as you go", baseUrl: "https://api.moonshot.cn/anthropic",
        modelsUrl: "https://api.moonshot.cn/v1/models", keyUrl: "https://platform.kimi.com/console/api-keys", defaultModel: "kimi-k3.1-pro", fastModel: "kimi-k3.1-pro-highspeed", fallbackModels: KIMI_MODELS },
      { id: "intl", keyScope: "intl-payg", billingMode: "payg", catalog: "moonshotai", label: "国际 · 按量计费", labelEn: "International · Pay as you go", baseUrl: "https://api.moonshot.ai/anthropic",
        modelsUrl: "https://api.moonshot.ai/v1/models", keyUrl: "https://platform.moonshot.ai/console/api-keys", defaultModel: "kimi-k3.1-pro", fastModel: "kimi-k3.1-pro-highspeed", fallbackModels: KIMI_MODELS },
      { id: "cn-plan", keyScope: "cn-plan", billingMode: "subscription", billingKind: "kimi-plan", catalog: "kimi-code-plan-cn", authStyle: "x-api-key", modelsAuth: "bearer", label: "国内 · Kimi Code Plan", labelEn: "China · Kimi Code Plan", baseUrl: "https://api.kimi.com/coding",
        modelsUrl: "https://api.kimi.com/coding/v1/models", keyUrl: "https://www.kimi.com/code/console", defaultModel: "k3.1-pro", fastModel: "k3.1-pro", fallbackModels: KIMI_PLAN_MODELS },
      { id: "intl-plan", keyScope: "intl-plan", billingMode: "subscription", billingKind: "kimi-plan", catalog: "kimi-code-plan-global", authStyle: "x-api-key", modelsAuth: "bearer", label: "国际 · Kimi Code Plan", labelEn: "International · Kimi Code Plan", baseUrl: "https://api.kimi.ai/coding",
        modelsUrl: "https://api.kimi.ai/coding/v1/models", keyUrl: "https://www.kimi.ai/code/console", defaultModel: "k3.1-pro", fastModel: "k3.1-pro", fallbackModels: KIMI_PLAN_MODELS },
    ],
    hint: "按量与 Kimi Code Plan 分区、分 Key、分模型 ID。按量 K3 默认 effort=max，Plan K3/K3.1 默认 high；Plan 的 k3.1-pro／k3 上下文随套餐为 256K 或 1M，以账户 /models 为准。",
    hintEn: "Pay-as-you-go and Kimi Code Plan use separate regions, keys and model IDs. PAYG K3 defaults to max effort; Plan K3/K3.1 defaults to high. Plan context can be 256K or 1M and follows the account /models response.",
    fallbackModels: KIMI_MODELS,
  },
  "kimi-plan": {
    label: "Kimi Code Plan", group: "third", authStyle: "x-api-key", modelsAuth: "bearer", mergedInto: "kimi", legacyHidden: true, billingMode: "subscription", billingKind: "kimi-plan",
    defaultModel: "k3.1-pro", fastModel: "k3.1-pro",
    endpoints: [
      { id: "cn", label: "国内 · kimi.com", labelEn: "China · kimi.com", baseUrl: "https://api.kimi.com/coding",
        modelsUrl: "https://api.kimi.com/coding/v1/models", keyUrl: "https://www.kimi.com/code/console", defaultModel: "k3.1-pro", fastModel: "k3.1-pro", fallbackModels: KIMI_PLAN_MODELS },
      { id: "intl", label: "国际 · kimi.ai", labelEn: "International · kimi.ai", baseUrl: "https://api.kimi.ai/coding",
        modelsUrl: "https://api.kimi.ai/coding/v1/models", keyUrl: "https://www.kimi.ai/code/console", defaultModel: "k3.1-pro", fastModel: "k3.1-pro", fallbackModels: KIMI_PLAN_MODELS },
    ],
    hint: "旧版独立 Kimi Code Plan 条目的内部兼容入口；新设置界面已并入 Kimi 主接口。",
    hintEn: "Internal compatibility entry for the legacy standalone Kimi Code Plan; new settings show it under Kimi.",
    fallbackModels: KIMI_PLAN_MODELS,
  },
  minimax: {
    label: "MiniMax", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "MiniMax-M4", fastModel: "MiniMax-M3.1-Flash",
    endpoints: [
      { id: "cn", keyScope: "cn-payg", billingMode: "payg", label: "国内 · 按量计费", labelEn: "China · Pay as you go", baseUrl: "https://api.minimax.cn/anthropic",
        modelsUrl: "https://api.minimax.cn/v1/models", keyUrl: "https://platform.minimax.cn/user-center/basic-information/interface-key", fallbackModels: MINIMAX_MODELS },
      { id: "intl", keyScope: "intl-payg", billingMode: "payg", label: "国际 · 按量计费", labelEn: "International · Pay as you go", baseUrl: "https://api.minimax.io/anthropic",
        modelsUrl: "https://api.minimax.io/v1/models", keyUrl: "https://platform.minimax.io/user-center/basic-information/interface-key", fallbackModels: MINIMAX_MODELS },
      { id: "cn-plan", keyScope: "cn-plan", billingMode: "subscription", billingKind: "minimax-plan", label: "国内 · M Plan / Token Plan", labelEn: "China · M Plan / Token Plan", baseUrl: "https://api.minimax.cn/anthropic",
        modelsUrl: "https://api.minimax.cn/v1/models", keyUrl: "https://platform.minimax.cn/console/plan", defaultModel: "MiniMax-M4", fastModel: "MiniMax-M3.1-Flash", fallbackModels: MINIMAX_MODELS },
      { id: "intl-plan", keyScope: "intl-plan", billingMode: "subscription", billingKind: "minimax-plan", label: "国际 · M Plan / Token Plan", labelEn: "International · M Plan / Token Plan", baseUrl: "https://api.minimax.io/anthropic",
        modelsUrl: "https://api.minimax.io/v1/models", keyUrl: "https://platform.minimax.io/console/plan", defaultModel: "MiniMax-M4", fastModel: "MiniMax-M3.1-Flash", fallbackModels: MINIMAX_MODELS },
    ],
    hint: "按量与 M Plan / Token Plan 分区、分 Key；同一线路组共用 URL，额度识别按所选线路而不是 Host。M3.1 Flash 始终思考。",
    hintEn: "Pay-as-you-go and M Plan / Token Plan use separate regional keys. They share URLs, so quota follows the selected line rather than the host. M3.1 Flash always thinks.",
    fallbackModels: MINIMAX_MODELS,
  },
  "minimax-plan": {
    label: "MiniMax M Plan", group: "third", authStyle: "bearer", modelsAuth: "bearer", mergedInto: "minimax", legacyHidden: true, billingMode: "subscription", billingKind: "minimax-plan",
    defaultModel: "MiniMax-M4", fastModel: "MiniMax-M3.1-Flash",
    endpoints: [
      { id: "cn", label: "国内 · minimax.cn", labelEn: "China · minimax.cn", baseUrl: "https://api.minimax.cn/anthropic",
        modelsUrl: "https://api.minimax.cn/v1/models", keyUrl: "https://platform.minimax.cn/console/plan", fallbackModels: MINIMAX_MODELS },
      { id: "intl", label: "国际 · minimax.io", labelEn: "International · minimax.io", baseUrl: "https://api.minimax.io/anthropic",
        modelsUrl: "https://api.minimax.io/v1/models", keyUrl: "https://platform.minimax.io/console/plan", fallbackModels: MINIMAX_MODELS },
    ],
    hint: "旧版独立 MiniMax M Plan 条目的内部兼容入口；新设置界面已并入 MiniMax 主接口。",
    hintEn: "Internal compatibility entry for the legacy standalone MiniMax M Plan; new settings show it under MiniMax.",
    fallbackModels: MINIMAX_MODELS,
  },
  ark: {
    label: "火山方舟（豆包）", labelEn: "Volcengine Ark (Doubao)", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding", keyScope: "cn-plan", billingMode: "subscription", billingKind: "ark-plan",
    keyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    defaultModel: "ark-code-latest", fastModel: "doubao-seed-2.1-lite",
    extraEnv: { API_TIMEOUT_MS: "3000000" },
    hint: "火山方舟 Coding Plan（个人版）。ark-code-latest 是动态路由，窗口与思考档位由控制台当前所选模型决定；切换后 3–5 分钟生效。",
    hintEn: "Volcengine Ark Coding Plan (personal). ark-code-latest is a dynamic route whose context and effort depend on the console-selected model; changes take 3–5 minutes.",
    fallbackModels: ARK_MODELS,
  },
  mimo: {
    label: "小米 MiMo", labelEn: "Xiaomi MiMo", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "mimo-v2.6-pro", fastModel: "mimo-v2.6-flash",
    endpoints: [
      { id: "payg", keyScope: "payg", keyPrefixes: ["sk-"], billingMode: "payg", label: "按量计费", labelEn: "Pay as you go", baseUrl: "https://api.xiaomimimo.com/anthropic",
        modelsUrl: "https://api.xiaomimimo.com/v1/models", keyUrl: "https://platform.xiaomimimo.com/#/console/api-keys", fallbackModels: MIMO_MODELS },
      { id: "plan", keyScope: "plan", keyPrefixes: ["tp-"], billingMode: "subscription", billingKind: "mimo-plan", label: "Token Plan", baseUrl: "https://token-plan-cn.xiaomimimo.com/anthropic",
        keyUrl: "https://platform.xiaomimimo.com/#/console/plan-manage", fallbackModels: pickModels(MIMO_MODELS, ["mimo-v2.6-pro", "mimo-v2.6-flash"]) },
    ],
    hint: "按量 Key 以 sk- 开头，Token Plan 以 tp- 开头，两者不通用。UltraSpeed 是按量定制服务，不属于 Token Plan；V2.5 已下线。",
    hintEn: "Pay-as-you-go keys start with sk- and Token Plan keys with tp-; they are not interchangeable. UltraSpeed is a custom PAYG service, not part of Token Plan; V2.5 is retired.",
    fallbackModels: MIMO_MODELS,
  },
  stepfun: {
    label: "阶跃星辰", labelEn: "StepFun", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "step-5", fastModel: "step-3.7-flash",
    endpoints: [
      { id: "cn", keyScope: "cn-payg", billingMode: "payg", label: "国内 · 按量计费", labelEn: "China · Pay as you go", baseUrl: "https://api.stepfun.com",
        modelsUrl: "https://api.stepfun.com/v1/models", keyUrl: "https://platform.stepfun.com/interface-key", fallbackModels: STEP_PAYG_MODELS },
      { id: "cn-plan", keyScope: "cn-plan", billingMode: "subscription", billingKind: "step-plan", label: "国内 · Step Plan", labelEn: "China · Step Plan", baseUrl: "https://api.stepfun.com/step_plan",
        keyUrl: "https://platform.stepfun.com/interface-key", fallbackModels: STEP_PLAN_MODELS },
      { id: "intl", keyScope: "intl-payg", billingMode: "payg", label: "国际 · 按量计费", labelEn: "International · Pay as you go", baseUrl: "https://api.stepfun.ai",
        modelsUrl: "https://api.stepfun.ai/v1/models", keyUrl: "https://platform.stepfun.ai/interface-key", fallbackModels: [] },
      { id: "intl-plan", keyScope: "intl-plan", billingMode: "subscription", billingKind: "step-plan", label: "国际 · Step Plan", labelEn: "International · Step Plan", baseUrl: "https://api.stepfun.ai/step_plan",
        keyUrl: "https://platform.stepfun.ai/interface-key", fallbackModels: [] },
    ],
    hint: "国内按量与 Step Plan 分 Key、分模型清单。step-router-v1 是动态路由，不继承固定型号能力。国际线路保留，但当前公开文档不足以逐型号确认，按量线路以账户 /models 为准。",
    hintEn: "China PAYG and Step Plan use separate keys and model lists. step-router-v1 is dynamic and does not inherit fixed-model capabilities. International lines remain available, but per-model support is not currently proven by public docs; PAYG follows the account /models response.",
    fallbackModels: STEP_PAYG_MODELS,
  },
  qianfan: {
    label: "百度千帆", labelEn: "Baidu Qianfan", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    keyUrl: "https://console.bce.baidu.com/qianfan/ais/console/apiKey",
    defaultModel: "deepseek-v4-pro", fastModel: "deepseek-v4.1-flash",
    extraEnv: { API_TIMEOUT_MS: "600000" },
    endpoints: [
      { id: "payg", keyScope: "payg", billingMode: "payg", label: "按量计费", labelEn: "Pay as you go", baseUrl: "https://qianfan.baidubce.com/anthropic",
        modelsUrl: "https://qianfan.baidubce.com/v2/models", defaultModel: "deepseek-v4-pro", fastModel: "deepseek-v4.1-flash", fallbackModels: QIANFAN_MODELS },
      { id: "tokenplan", keyScope: "tokenplan", billingMode: "subscription", billingKind: "qianfan-plan", label: "Token Plan 个人版", labelEn: "Token Plan (personal)", baseUrl: "https://qianfan.baidubce.com/anthropic/tokenplan/personal",
        defaultModel: "qianfan-code-latest", fastModel: "qianfan-code-latest", fallbackModels: QIANFAN_PLAN_MODELS },
    ],
    hint: "按量与 Token Plan 分 Key、分模型清单。qianfan-code-latest 是控制台选择的动态路由；四个 DeepSeek 型号的官方输出上限存在页面冲突，保留未知而不任选一值。",
    hintEn: "PAYG and Token Plan have separate keys and model lists. qianfan-code-latest is a console-selected dynamic route. Official pages conflict on four DeepSeek output limits, so those limits remain unknown.",
    fallbackModels: QIANFAN_MODELS,
  },
  hunyuan: {
    label: "腾讯混元", labelEn: "Tencent Hunyuan", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    defaultModel: "hy4", fastModel: "hy4-flash",
    keyUrl: "https://console.cloud.tencent.com/tokenhub",
    extraEnv: { ENABLE_TOOL_SEARCH: "false" },
    endpoints: [
      { id: "cn", keyScope: "cn-payg", billingMode: "payg", label: "国内 · TokenHub 按量（广州）", labelEn: "China · TokenHub PAYG (Guangzhou)", baseUrl: "https://tokenhub.tencentmaas.com",
        modelsUrl: "https://tokenhub.tencentmaas.com/v1/models", fallbackModels: HUNYUAN_MODELS },
      { id: "cn-plan", keyScope: "cn-plan", billingMode: "subscription", billingKind: "hunyuan-plan", label: "国内 · Token Plan", labelEn: "China · Token Plan", baseUrl: "https://tokenhub.tencentmaas.com/plan/anthropic",
        keyUrl: "https://console.cloud.tencent.com/tokenhub", defaultModel: "tc-code-latest", fastModel: "hy4-flash", fallbackModels: HUNYUAN_PLAN_MODELS },
      { id: "intl", keyScope: "intl-payg", billingMode: "payg", label: "国际 · TokenHub 按量（新加坡）", labelEn: "International · TokenHub PAYG (Singapore)", baseUrl: "https://tokenhub-intl.tencentmaas.com",
        modelsUrl: "https://tokenhub-intl.tencentmaas.com/v1/models", fallbackModels: [] },
    ],
    hint: "国内按量与 Token Plan 分 Key、分地址、分模型清单；通用与 Hy Token Plan 共用 Plan Key。tc-code-latest 是动态路由。国际按量保留，以账户 /models 为准，不借国内逐型号清单。",
    hintEn: "China PAYG and Token Plan use separate keys, URLs and model lists; general and Hy Token Plan share the Plan key. tc-code-latest is dynamic. International PAYG follows the account /models response rather than borrowing the China catalog.",
    fallbackModels: HUNYUAN_MODELS,
  },
  longcat: {
    label: "美团 LongCat", labelEn: "Meituan LongCat", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://api.longcat.chat/anthropic", modelsUrl: "https://api.longcat.chat/openai/v1/models",
    keyUrl: "https://longcat.chat/platform/api_keys",
    defaultModel: "LongCat-2.5", fastModel: "LongCat-2.5",
    extraEnv: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "262144" },
    fallbackModels: LONGCAT_MODELS,
  },
  xai: {
    label: "xAI Grok", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://api.x.ai", modelsUrl: "https://api.x.ai/v1/models",
    keyUrl: "https://console.x.ai",
    defaultModel: "grok-4.7", fastModel: "grok-4.20-0309-non-reasoning",
    fallbackModels: XAI_MODELS,
  },
  meta: {
    label: "Meta Muse", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://api.meta.ai", modelsUrl: "https://api.meta.ai/v1/models",
    keyUrl: "https://dev.meta.ai/platform",
    defaultModel: "muse-wonder-1.0", fastModel: "muse-ember-1.1",
    extraEnv: { ENABLE_TOOL_SEARCH: "true" },
    hint: "Meta Model API 的 Wonder 系列仍在预览；可用性随所在国家和地区变化，具体以官方账户和控制台为准。",
    hintEn: "Meta's Wonder model family is still in preview; availability varies by country or region. Check the official account and console for current access.",
    fallbackModels: META_MODELS,
  },
  huawei: {
    label: "华为云 MaaS", labelEn: "Huawei Cloud MaaS", group: "third", authStyle: "x-api-key", modelsAuth: "bearer",
    defaultModel: "openpangu-2.1-pro", fastModel: "openpangu-2.0-flash",
    endpoints: [
      { id: "payg", keyScope: "payg", billingMode: "payg", authStyle: "x-api-key", label: "西南-贵阳一 · 按量计费", labelEn: "CN Southwest Guiyang1 · Pay as you go", baseUrl: "https://api.modelarts-maas.com/anthropic",
        keyUrl: "https://support.huaweicloud.com/access-tools-maas/access-tools-0005.html", defaultModel: "openpangu-2.1-pro", fastModel: "openpangu-2.0-flash", fallbackModels: HUAWEI_MODELS },
      { id: "plan", keyScope: "plan", billingMode: "subscription", billingKind: "huawei-plan", authStyle: "bearer", label: "西南-贵阳一 · Token Plan", labelEn: "CN Southwest Guiyang1 · Token Plan", baseUrl: "https://api.modelarts-maas.com/plan/anthropic",
        keyUrl: "https://support.huaweicloud.com/Token-plan-maas/tokenplan-maas-0003.html", defaultModel: "glm-5.3", fastModel: "deepseek-v4.1-flash-1017", fallbackModels: HUAWEI_PLAN_MODELS },
    ],
    hint: "仅西南-贵阳一。按量与 Token Plan 使用各自专属 Base URL 和 Key，不通用。官方只证明思考开关，未证明五档 effort；未公开的精确窗口／输出保持未知。",
    hintEn: "CN Southwest Guiyang1 only. PAYG and Token Plan use dedicated URLs and keys that are not interchangeable. Official docs prove thinking toggles, not five effort levels; unpublished exact limits remain unknown.",
    fallbackModels: HUAWEI_MODELS,
  },
  jd: {
    label: "京东云 JoyMaaS", labelEn: "JD Cloud JoyMaaS", group: "third", authStyle: "bearer", modelsAuth: "bearer", billingMode: "payg",
    baseUrl: "https://modelservice.jdcloud.com/anthropic", keyUrl: "https://docs.jdcloud.com/cn/joymaas/API-Key",
    defaultModel: "GLM-5.3", fastModel: "GLM-5.2",
    hint: "原生 Anthropic Messages 只列 GLM-5.2、GLM-5.3、kimi-k3。京东未公开这些宿主型号的窗口、输出与 Messages effort，不能借用原厂能力。",
    hintEn: "The native Anthropic Messages list contains only GLM-5.2, GLM-5.3 and kimi-k3. JD does not publish host-specific context, output or Messages effort capabilities, so original-vendor capabilities are not borrowed.",
    fallbackModels: JD_MODELS,
  },
  sensenova: {
    label: "商汤 SenseNova", labelEn: "SenseTime SenseNova", group: "third", authStyle: "bearer", modelsAuth: "bearer",
    baseUrl: "https://token.sensenova.cn", keyUrl: "https://platform.sensenova.cn/docs",
    defaultModel: "sensenova-6.8-flash-lite", fastModel: "sensenova-6.8-flash-lite",
    hint: "Base URL 不能带 /v1。Messages 文档对 effort 存在冲突：Flash Lite 仅采用 FAQ 无争议的 low/medium/high；Flash 档位保留未知。按量／订阅 Key 归属尚未证明，不擅自拆成两把。",
    hintEn: "Do not append /v1 to the base URL. Messages effort docs conflict: Flash Lite uses only the FAQ's uncontested low/medium/high; Flash remains unknown. PAYG/subscription key ownership is unproven, so no extra key scope is invented.",
    fallbackModels: SENSENOVA_MODELS,
  },
};
