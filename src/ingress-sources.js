import fs from "node:fs";
import path from "node:path";
import { normalizeGroupPolicies } from "./group-policy.js";

function stringList(value) {
  const items = Array.isArray(value)
    ? value
    : String(value || "").split(/[,;\n]+/);
  return [
    ...new Set(items.map((item) => String(item || "").trim()).filter(Boolean)),
  ];
}

function stringMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, displayName]) => [
        String(key || "").trim().toLowerCase(),
        String(displayName || "").trim(),
      ])
      .filter(([key, displayName]) => key && displayName),
  );
}

function boolean(value, fallback = false) {
  if (value == null || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

export function normalizeSourceAssistant(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  const mode = String(value.mode || "").trim();
  if (["codex", "antigravity", "openai-compatible", "webhook", "echo"].includes(mode)) out.mode = mode;
  for (const key of ["model", "workingDirectory", "llmBaseUrl", "llmApiKey", "agyModel", "systemPrompt"]) {
    const v = typeof value[key] === "string" ? value[key].trim() : "";
    if (v) out[key] = v;
  }
  if (typeof value.autoRun === "boolean") out.autoRun = value.autoRun;
  if (typeof value.autoSend === "boolean") out.autoSend = value.autoSend;
  return out;
}

export function normalizeSourceKnowledgeBase(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  if (typeof value.enabled === "boolean") out.enabled = value.enabled;
  const localDir = String(value.localDir || "").trim();
  if (localDir) out.localDir = localDir;
  if (value.maxNotes !== "" && value.maxNotes != null && Number.isFinite(Number(value.maxNotes))) {
    out.maxNotes = Math.max(1, Math.min(20, Math.trunc(Number(value.maxNotes))));
  }
  if (value.maxCharsPerNote !== "" && value.maxCharsPerNote != null && Number.isFinite(Number(value.maxCharsPerNote))) {
    out.maxCharsPerNote = Math.max(200, Math.min(20000, Math.trunc(Number(value.maxCharsPerNote))));
  }
  if (typeof value.requireApproved === "boolean") out.requireApproved = value.requireApproved;
  return out;
}

export function normalizeSource(value, env, defaults) {
  const id = String(value.id || value.source_id || "").trim();
  const selfId = String(value.self_wxid || value.selfId || "").trim();
  const portalInstanceId = String(value.portalInstanceId || "").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new Error(`invalid Pad source id: ${id || "<empty>"}`);
  }
  if (!selfId) throw new Error(`missing self_wxid for Pad source ${id}`);
  const accessTokenEnv = String(
    value.access_token_env || value.accessTokenEnv || "",
  ).trim();
  const environmentAccessToken = String(
    (accessTokenEnv && env[accessTokenEnv]) || "",
  ).trim();
  const inlineAccessToken = String(
    value.access_token || value.accessToken || "",
  ).trim();
  const accessTokenFile = String(
    value.access_token_file || value.accessTokenFile || "",
  ).trim();
  const fileAccessToken = accessTokenFile
    ? fs.readFileSync(path.resolve(accessTokenFile), "utf8").trim()
    : "";
  const defaultAccessToken =
    !portalInstanceId && selfId.toLowerCase() === String(defaults.selfId || "").trim().toLowerCase()
      ? String(defaults.accessToken || "").trim()
      : "";
  const accessToken =
    environmentAccessToken ||
    inlineAccessToken ||
    fileAccessToken ||
    defaultAccessToken;
  return {
    id,
    ...(portalInstanceId ? { portalInstanceId } : {}),
    displayName: String(value.display_name || value.displayName || id).trim(),
    protocol: value.protocol === "qw_pad" || (!value.protocol &&
      /\/qw(?:\/|$)/i.test(String(value.api_url || value.apiUrl || defaults.apiUrl || "")))
      ? "qw_pad" : "gw",
    selfId,
    wsUrl: String(value.ws_url || value.wsUrl || defaults.wsUrl || "").trim(),
    apiUrl: String(
      value.api_url || value.apiUrl || defaults.apiUrl || "",
    ).replace(/\/+$/, ""),
    accessTokenEnv,
    accessTokenFile,
    accessToken,
    credentialSource: environmentAccessToken
      ? "environment"
      : inlineAccessToken
        ? "inline"
        : fileAccessToken
          ? "file"
          : defaultAccessToken
            ? "legacy_default"
            : "",
    allowSelf: boolean(value.allow_self_chat ?? value.allowSelf, false),
    autoAcceptFriends: boolean(value.autoAcceptFriends, false),
    autoReceiveRedPackets: boolean(value.autoReceiveRedPackets, false),
    selfChatWithoutPrefix: boolean(
      value.self_chat_without_prefix ?? value.selfChatWithoutPrefix,
      false,
    ),
    selfChatPeers: new Set(
      stringList(value.self_chat_peers ?? value.selfChatPeers),
    ),
    mentionDisplayNames: stringMap(
      value.mention_display_names ?? value.mentionDisplayNames,
    ),
    acceptSelfChatPeerMessages: boolean(
      value.accept_self_chat_peer_messages ??
        value.acceptSelfChatPeerMessages,
      false,
    ),
    ignoreAllowlist: boolean(
      value.ignore_allowlist ?? value.ignoreAllowlist,
      false,
    ),
    groupMentionAnywhere: boolean(value.groupMentionAnywhere, false),
    keywordOnly: boolean(value.keyword_only ?? value.keywordOnly, false),
    allowlistOnly: boolean(value.allowlist_only ?? value.allowlistOnly, false),
    allowedChatIds: new Set(
      stringList(value.group_chat_ids ?? value.allowedChatIds),
    ),
    groupReplySenderIds: new Set(
      stringList(value.group_reply_sender_ids ?? value.groupReplySenderIds),
    ),
    groupHandoffSenderIds: new Set(
      stringList(value.group_handoff_sender_ids ?? value.groupHandoffSenderIds),
    ),
    blockedChatIds: new Set(
      stringList(value.blocked_chat_ids ?? value.blockedChatIds),
    ),
    allowedSenderIds: new Set(
      stringList(value.private_sender_ids ?? value.allowedSenderIds),
    ),
    blockedSenderIds: new Set(
      stringList(value.blocked_sender_ids ?? value.blockedSenderIds),
    ),
    privateNicknameAllowlist: new Set(
      stringList(
        value.private_nickname_allowlist ?? value.privateNicknameAllowlist,
      ),
    ),
    triggerKeywords: new Set(
      stringList(value.trigger_keywords ?? value.triggerKeywords),
    ),
    botNames: new Set(stringList(value.bot_names ?? value.botNames)),
    enabled: boolean(value.enabled, true),
    strictPolicy: true,
    groupPolicies: normalizeGroupPolicies(value.groupPolicies),
    assistant: normalizeSourceAssistant(value.assistant),
    knowledgeBase: normalizeSourceKnowledgeBase(value.knowledgeBase),
  };
}

export function loadPadSources(env, defaults, configuredSources) {
  if (Array.isArray(configuredSources)) {
    return validateSources(
      configuredSources.map((value) => normalizeSource(value, env, defaults)),
    );
  }
  const configuredPath = String(env.WEBOT_PAD_SOURCES_FILE || "").trim();
  if (!configuredPath) {
    if (!defaults.selfId) return [];
    return [
      {
        id: "default",
        displayName: "default",
        selfId: defaults.selfId,
        wsUrl: defaults.wsUrl,
        apiUrl: defaults.apiUrl,
        accessTokenEnv: "WEBOT_PAD_ACCESS_TOKEN",
        accessToken: defaults.accessToken,
        credentialSource: defaults.accessToken ? "legacy_default" : "",
        allowSelf: defaults.allowSelf,
        selfChatWithoutPrefix: false,
        selfChatPeers: new Set(),
        mentionDisplayNames: {},
        acceptSelfChatPeerMessages: false,
        ignoreAllowlist: false,
        allowedChatIds: defaults.allowedChatIds,
        blockedChatIds: new Set(),
        allowedSenderIds: defaults.allowedSenderIds,
        blockedSenderIds: new Set(),
        privateNicknameAllowlist: new Set(),
        enabled: true,
        strictPolicy: false,
      },
    ];
  }

  const configPath = path.resolve(configuredPath);
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const values = Array.isArray(parsed) ? parsed : parsed.sources;
  if (!Array.isArray(values) || !values.length) {
    throw new Error(`Pad source config has no sources: ${configPath}`);
  }
  const sources = values.map((value) => normalizeSource(value, env, defaults));
  return validateSources(sources);
}

function validateSources(sources) {
  const ids = new Set();
  const accounts = new Set();
  const instances = new Set();
  for (const source of sources) {
    const id = source.id.toLowerCase();
    const account = source.selfId.toLowerCase();
    if (ids.has(id)) throw new Error(`duplicate Pad source id: ${source.id}`);
    if (source.portalInstanceId) {
      if (instances.has(source.portalInstanceId)) throw new Error("duplicate Portal instance");
      instances.add(source.portalInstanceId);
    } else if (accounts.has(account)) {
      throw new Error(`duplicate Pad source self_wxid: ${source.selfId}`);
    } else {
      accounts.add(account);
    }
    ids.add(id);
  }
  return sources;
}

export function sourceForMessage(config, message) {
  const sources = config.pad.sources || [];
  const requested = String(message.sourceId || "").trim();
  if (requested) {
    return sources.find((source) => source.id === requested) || null;
  }
  return (
    sources.find((source) => source.id === "main") ||
    sources[0] ||
    config.pad
  );
}

export function configuredPadMentionDisplayName(config, message = {}) {
  const target = String(message.senderId || "").trim().toLowerCase();
  if (!target) return "";
  const sources = config?.pad?.sources || config?.sources || [];
  const source = sourceForMessage(
    config?.pad ? config : { pad: config },
    message,
  );
  const explicit = String(source?.mentionDisplayNames?.[target] || "").trim();
  if (explicit) return explicit;
  const account = sources.find(
    (candidate) =>
      String(candidate.selfId || "").trim().toLowerCase() === target,
  );
  return String(account?.displayName || "").trim();
}
