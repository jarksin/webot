import { createProvider } from "./providers.js";

export function trialProviderConfig(config) {
  const trial = config.portal;
  return trial.trialBackend === "openai-compatible"
    ? { mode: "openai-compatible", llmBaseUrl: trial.trialBaseUrl,
        llmApiKey: trial.trialApiKey, llmModel: trial.trialModel }
    : { mode: "antigravity", agyModel: trial.trialModel || config.assistant.agyModel };
}

export function publicTrialSettings(config) {
  const trial = config.portal;
  return {
    mode: trial.trialBackend, model: trial.trialModel,
    baseUrl: trial.trialBaseUrl, apiKeyConfigured: Boolean(trial.trialApiKey),
    limit: trial.trialLimit,
    systemPrompt: trial.systemPrompt, rechargeHint: trial.rechargeHint,
  };
}

export function trialSettingsPatch(input, current) {
  const fail = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("试用后端配置无效");
  const fields = { mode: "trialBackend", model: "trialModel", baseUrl: "trialBaseUrl",
    apiKey: "trialApiKey", limit: "trialLimit", systemPrompt: "systemPrompt", rechargeHint: "rechargeHint" };
  const next = { ...current };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(fields, key)) fail("未知试用后端配置");
    if (key === "limit") {
      if (!Number.isInteger(value) || value < 0) fail("试用额度必须为非负整数");
    } else if (typeof value !== "string" || value.length > (key === "systemPrompt" ? 16000 : key === "apiKey" ? 2000 : 1000)) {
      fail("试用后端配置无效");
    }
    if (key === "apiKey" && !value.trim()) continue;
    next[fields[key]] = typeof value === "string" ? value.trim() : value;
  }
  if (!["antigravity", "openai-compatible"].includes(next.trialBackend)) fail("不支持的试用后端");
  if (next.trialBackend === "openai-compatible") {
    let url;
    try { url = new URL(next.trialBaseUrl); } catch { fail("API Base URL 无效"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) fail("API Base URL 无效");
    if (!next.trialApiKey || !next.trialModel) fail("请配置平台 API Key 和默认模型");
  }
  return next;
}

export async function testTrialBackend(config) {
  const started = Date.now();
  const backend = trialProviderConfig(config);
  const provider = createProvider({ ...config.assistant, ...backend,
    platformSystemPrompt: config.portal.systemPrompt, timeoutMs: 30_000 },
    { requesterAccess: () => "public" });
  await provider.reply({ message: { text: "请仅回复 OK" } });
  return { mode: backend.mode, model: config.portal.trialModel, latencyMs: Date.now() - started };
}
