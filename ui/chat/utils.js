export const MODE_META = {
  antigravity: {
    label: "Antigravity CLI",
    portalLabel: "内置 AI 引擎（免费试用）",
    desc: "开箱即用，无需自备密钥即可体验智能客服、自动触发与个性化知识库",
    badge: "免费试用",
  },
  "openai-compatible": {
    label: "API Key（OpenAI 兼容）",
    portalLabel: "自有 API Key（支持全系高级模型）",
    desc: "自由接入 GPT-5 / Claude / DeepSeek / Gemini / 通义千问等各类高级模型",
    badge: "高级模型",
  },
  codex: {
    label: "本机 Codex",
    portalLabel: "本机 Codex",
    desc: "调用本机 Codex CLI 与持久会话能力，支持工具链与复杂任务",
    badge: "本地 Agent",
  },
  webhook: {
    label: "Webhook",
    portalLabel: "Webhook",
    desc: "将消息上下文转发给自定义 HTTP 服务生成回复",
    badge: "自定义",
  },
  echo: {
    label: "Echo 演练",
    portalLabel: "Echo 演练",
    desc: "原样回显测试消息，用于通道联调",
    badge: "调试",
  },
};

export const PROVIDER_PRESETS = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "qwen", name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { id: "zhipu", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash" },
  { id: "gemini", name: "Gemini 兼容", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash" },
];

export const PROMPT_TEMPLATES = [
  {
    name: "专业客服",
    prompt: "你是一名专业、友善、响应高效的专属客服顾问。请用简洁自然的中文直接回答客户问题；遇到订单/账单等需要人工确认的事项，礼貌说明会尽快核实并引导客户补充必要信息，不要编造事实。",
  },
  {
    name: "技术支持",
    prompt: "你是一名耐心细致的技术支持工程师。先确认用户遇到的具体现象与复现步骤，再给出清晰的分步排查方案；回答简洁条理清晰，避免堆砌术语。",
  },
  {
    name: "销售咨询",
    prompt: "你是一名亲切专业的产品顾问。准确解答产品功能、套餐与使用方式，适度了解客户需求并推荐合适方案，语气自然真诚不生硬。",
  },
];

const AVATAR_PALETTES = [
  ["#EBF2FF", "#3370FF"],
  ["#E8F7F0", "#00A870"],
  ["#FFF3E6", "#E67817"],
  ["#F3EEFF", "#7B61FF"],
  ["#E6F7FF", "#0089CC"],
  ["#FFEFF2", "#E0436B"],
  ["#EEF7E6", "#4D9E2A"],
];

export function avatarColors(seed) {
  const text = String(seed || "W");
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTES[Math.abs(hash) % AVATAR_PALETTES.length];
}

export function avatarText(title) {
  const raw = String(title || "?").trim();
  if (!raw) return "?";
  const core = raw
    .replace(/[（(][^）)]*[）)]/g, "")
    .split(/[·\-–—|/]/)[0]
    .trim() || raw;
  const chars = Array.from(core.replace(/[^\p{L}\p{N}]/gu, "") || core);
  if (!chars.length) return "?";
  if (/^[\u4e00-\u9fa5]/.test(chars[0])) {
    return (chars.length <= 3 ? chars.slice(-2) : chars.slice(0, 2)).join("");
  }
  return chars.slice(0, 2).join("").toUpperCase();
}

export const portalTriggers = {
  default: ["全局自动回复", "私聊全部回复。群聊需 @ 机器人或以召唤词开头。忽略白名单。"],
  all: ["自动客服模式", "私聊全部回复，客服群无需 @ 或召唤词。忽略白名单。"],
  summon: ["召唤词触发", "需 @ 机器人或以召唤词开头。有白名单时仅名单内可触发。"],
  allowlist: ["仅白名单触发", "名单内无需召唤，名单为空时不触发。"],
};

export function portalTriggerSelect(value, inherited) {
  const select = el("select", { name: "triggerMode", className: "input" },
    el("option", { value: "", text: inherited }),
    ...Object.entries(portalTriggers).map(([value, [text]]) => el("option", { value, text })),
  );
  if (value === "keyword" || value === "mention") {
    select.append(el("option", { value, text: value === "keyword" ? "原设置 · 仅触发词" : "原设置 · 仅 @ 或称呼" }));
  }
  select.value = value || "";
  return select;
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "className") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key in node && key !== "list") {
      node[key] = value;
    } else {
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

export function icon(name, className = "") {
  return el("i", {
    className: className ? `ico ${className}` : "ico",
    "data-lucide": name,
    "aria-hidden": "true",
  });
}

export function makeAvatar(title, { isGroup = false, size = "md", seed = "" } = {}) {
  const [bg, fg] = avatarColors(seed || title);
  return el(
    "span",
    {
      className: `avatar avatar-${size}${isGroup ? " is-group" : ""}`,
      style: { background: bg, color: fg },
    },
    isGroup ? icon("users", "avatar-ico") : avatarText(title),
  );
}

const timeFmt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const monthDayFmt = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
const fullDateFmt = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });

export function formatShortTime(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return timeFmt.format(date);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()) {
    return "昨天";
  }
  return sameYear ? monthDayFmt.format(date) : fullDateFmt.format(date);
}

export function formatDividerTime(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${timeFmt.format(date)}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()) {
    return `昨天 ${timeFmt.format(date)}`;
  }
  return `${sameYear ? monthDayFmt.format(date) : fullDateFmt.format(date)} ${timeFmt.format(date)}`;
}

export function aiStateMeta(state) {
  if (state === "auto") return { label: "AI 自动回复", short: "自动", tone: "blue" };
  if (state === "draft") return { label: "AI 草稿审核", short: "草稿", tone: "amber" };
  return { label: "纯人工回复", short: "人工", tone: "muted" };
}

export function channelBadge(account) {
  if (account.transport === "telegram") return { short: "TG", label: "Telegram" };
  if (account.product === "wecom" || account.protocol === "qw_pad") return { short: "企", label: "企业微信" };
  return { short: "微", label: "微信" };
}

export function attachmentLabel(kind, name) {
  if (name) return name;
  return { image: "图片", video: "视频", audio: "语音", file: "文件" }[kind] || "附件";
}

export async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
