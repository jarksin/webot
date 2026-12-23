import { createHash, randomUUID } from "node:crypto";
import { directoryEntriesFromContacts, isDirectoryContactId } from "./contact-directory.js";
import { createProvider } from "./providers.js";
import { groupTriggerMode, PORTAL_TRIGGER_MODES, TRIGGER_MODES } from "./group-policy.js";
import { trialProviderConfig } from "./portal-trial.js";

const ALL_MODES = ["codex", "antigravity", "openai-compatible", "webhook", "echo"];
const PORTAL_MODES = ["antigravity", "openai-compatible"];
const PORTAL_TRIGGERS = { triggerMode: "default" };
const TRIGGER_LABELS = { default: "全局自动回复", all: "全部消息", summon: "召唤词触发", allowlist: "仅白名单触发", mention: "仅 @ 或机器人称呼", keyword: "仅触发词" };
const NICKNAME_PROBE_COOLDOWN_MS = 10 * 60_000;

export function parseArticleMessage(text, sourceLabel = "") {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const urlMatch = raw.match(/https?:\/\/[^\s<>"]+/);
  const url = urlMatch ? urlMatch[0] : "";
  const withoutTag = raw.replace(/^\[分享\]\s*/, "").replace(url, "").trim();
  const title = withoutTag || (url ? "公众号文章" : raw.slice(0, 80));
  return {
    title,
    url,
    source: sourceLabel && !/^gh_/i.test(sourceLabel) ? sourceLabel : "公众号",
    sourceId: sourceLabel,
  };
}

export function chatError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

const parseStringList = (val) => Array.isArray(val)
  ? [...new Set(val.map((item) => String(item || "").trim()).filter(Boolean))]
  : [...new Set(String(val || "").split(/[,，;；\n]+/).map((item) => item.trim()).filter(Boolean))];
const parseTriggerKeywords = (value) => {
  const keywords = parseStringList(value);
  if (keywords.length > 50 || keywords.some((item) => item.length > 100)) {
    throw chatError(400, "触发词数量或长度超出限制");
  }
  return keywords;
};

export function chatSettingKey(account, conversation = "") {
  return `chat:${JSON.stringify([account.transport, account.id, account.selfId, conversation])}`;
}

function portalProfileKey({ instanceId, product, selfId }) {
  return "portal-profile:" + JSON.stringify([instanceId, product, selfId]);
}

export function messageConversation(message) {
  return message.conversationId || `${message.chatType || "private"}:${message.chatId}`;
}

function belongsToAccount(message, account, protocol) {
  return message?.sourceId === account.id && message.transport === account.transport &&
    String(message.selfId || "").toLowerCase() === account.selfId.toLowerCase() &&
    (!protocol || (message.protocol || "gw") === protocol);
}

export function maskSecret(secret) {
  const value = String(secret || "").trim();
  if (!value) return "";
  if (value.length <= 8) return `${value.slice(0, 2)}••••`;
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

function validHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function chatOutboundMessage(target, text, delivery, origin) {
  if (!["pad", "telegram"].includes(target.transport) || !text || delivery?.dryRun) return;
  const result = delivery?.result;
  const data = result?.data || result?.Data || result || {};
  const nativeId = target.transport === "telegram" && data.message_id
    ? `telegram:${target.chatId.replace(/^tg:/, "")}:${data.message_id}`
    : data.new_message_id || data.new_msg_id || data.newMsgId || data.NewMsgId ||
      (target.protocol === "qw_pad" ? data.message_id || data.msg_id : null);
  return {
    transport: target.transport, protocol: target.protocol, sourceId: target.sourceId,
    selfId: target.selfId, senderId: target.selfId, sourceName: target.sourceName,
    chatId: target.chatId, chatName: target.chatName, chatType: target.chatType,
    conversationId: messageConversation(target), direction: "outgoing", text,
    messageId: nativeId ? String(nativeId) : `webot:${randomUUID()}`,
    timestamp: Date.now(), outboundOrigin: origin,
  };
}

export function recordChatOutbound(store, target, text, delivery, origin, retention) {
  const message = chatOutboundMessage(target, text, delivery, origin);
  if (message) store.ingestSyncedMessage(message, retention);
}

export class ChatWorkspace {
  constructor(app) {
    this.app = app;
    this.nicknameProbes = new Map();
    this.nicknameHydrating = new Set();
  }

  hydrateMissingNicknames(account, peerIds = []) {
    if (!account || account.transport !== "pad" || !account.enabled || !account.connected) return;
    if (account.protocol === "qw_pad") return;
    if (this.nicknameHydrating.has(account.id)) return;
    const source = this.app.config.pad?.sources?.find((item) => item.id === account.id);
    if (!source?.apiUrl || !source?.accessToken) return;
    const now = Date.now();
    const candidates = [...new Set(peerIds.map((id) => String(id || "").trim()))]
      .filter((id) => isDirectoryContactId(id))
      .filter((id) => {
        const key = `${account.id}:${id.toLowerCase()}`;
        return (now - (this.nicknameProbes.get(key) || 0)) > NICKNAME_PROBE_COOLDOWN_MS;
      })
      .slice(0, 20);
    if (!candidates.length) return;
    for (const id of candidates) {
      this.nicknameProbes.set(`${account.id}:${id.toLowerCase()}`, now);
    }
    this.nicknameHydrating.add(account.id);
    const fetchImpl = this.app.fetch || globalThis.fetch;
    void fetchImpl(`${source.apiUrl.replace(/\/$/, "")}/v1/contacts/detail`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Access-Token": source.accessToken,
      },
      body: JSON.stringify({ userName: candidates.join(",") }),
      signal: AbortSignal.timeout(15_000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (!body) return;
        const entries = directoryEntriesFromContacts(body, source.id)
          .filter((entry) => entry.displayName)
          .map((entry) => ({ ...entry, lastSeen: Date.now() }));
        if (entries.length) {
          this.app.caseStore.importDirectory(entries);
        }
      })
      .catch(() => {})
      .finally(() => {
        this.nicknameHydrating.delete(account.id);
      });
  }

  connectedFor(transport, sourceId) {
    if (transport === "pad") {
      const client = this.app.padClients?.find((item) => item.source.id === sourceId);
      return Boolean(client?.status?.()?.connected);
    }
    if (transport === "telegram") {
      const client = this.app.telegramClients?.find((item) => item.source.id === sourceId);
      return Boolean(client?.status?.()?.connected);
    }
    return false;
  }

  portalBinding(account) {
    return this.app.portalBindingForAccount?.(account) || null;
  }

  accounts() {
    const { config } = this.app;
    return ["pad", "telegram"].flatMap((transport) =>
      config.channels.has(transport) ? config[transport].sources.map((source) => ({
        id: source.id,
        transport,
        name: source.displayName,
        selfId: source.selfId || "",
        enabled: source.enabled,
        protocol: source.protocol || (transport === "pad" ? "gw" : ""),
        ...(transport === "pad" && source.protocol === "gw"
          ? { autoReceiveRedPackets: source.autoReceiveRedPackets } : {}),
        connected: this.connectedFor(transport, source.id),
      })) : [],
    );
  }

  account(transport, sourceId) {
    return this.accounts().find((account) => account.transport === transport && account.id === sourceId);
  }

  overrides(account, conversation = "") {
    return JSON.parse(this.app.caseStore.runtimeSetting(chatSettingKey(account, conversation), "{}"));
  }

  portalDefaults(userId) {
    const saved = userId && this.app.caseStore.runtimeSetting(`portal-defaults:${userId}`);
    return saved ? JSON.parse(saved) : null;
  }

  portalProfile(binding) {
    return JSON.parse(this.app.caseStore.runtimeSetting(portalProfileKey(binding), "{}"));
  }

  savePortalProfile(binding, userId, nickname) {
    const key = portalProfileKey(binding);
    const value = JSON.stringify({ userId, nickname });
    if (this.app.caseStore.runtimeSetting(key) !== value) this.app.caseStore.setRuntimeSetting(key, value);
  }

  managePortalDefaults({ operation, userId, settings, profiles = [] }) {
    if (operation !== "sync" && !userId) throw chatError(400, "缺少 Portal 用户");
    if (operation === "read") {
      const { autoRun, autoSend } = this.app.config.caseManagement;
      const replyMode = !autoRun ? "manual" : autoSend ? "auto" : "draft";
      return { settings: { ...PORTAL_TRIGGERS, replyMode, systemPrompt: "", ...this.portalDefaults(userId) } };
    }
    if (operation === "save") {
      if (!["auto", "draft", "manual"].includes(settings?.replyMode) ||
          typeof settings.systemPrompt !== "string" || settings.systemPrompt.length > 12000) {
        throw chatError(400, "全局配置无效");
      }
      const defaults = { replyMode: settings.replyMode, systemPrompt: settings.systemPrompt.trim() };
      if (settings.triggerMode) {
        if (!PORTAL_TRIGGER_MODES.includes(settings.triggerMode)) throw chatError(400, "触发规则无效");
        defaults.triggerMode = settings.triggerMode;
      }
      if (settings.triggerKeywords) defaults.triggerKeywords = parseTriggerKeywords(settings.triggerKeywords);
      if (settings.serviceChatIds) defaults.serviceChatIds = parseStringList(settings.serviceChatIds);
      for (const key of ["allowedSenderIds", "allowedChatIds", "blockedSenderIds", "blockedChatIds"]) {
        if (settings[key]) defaults[key] = parseStringList(settings[key]);
      }
      this.app.caseStore.setRuntimeSetting(`portal-defaults:${userId}`, JSON.stringify(defaults));
    } else if (operation !== "sync") throw chatError(400, "未知全局配置操作");
    const bindings = this.app.portalBindings();
    for (const profile of profiles) {
      const binding = bindings.find((b) => b.instanceId === profile.instanceId);
      if (binding && binding.selfId === profile.selfId && binding.product === profile.product) {
        this.savePortalProfile(binding, userId || profile.userId, profile.nickname);
      }
    }
    return operation === "save" ? { settings: this.portalDefaults(userId) } : {};
  }

  portalAssistant(account) {
    const binding = this.portalBinding(account);
    if (!binding) return {};
    const { userId } = this.portalProfile(binding);
    const saved = this.portalDefaults(userId);
    const source = this.app.padSourceFor(this.app.config, account.id);
    // Preserve older custom admission rules until the user chooses a trigger.
    const defaults = source?.portalInstanceId && source.ignoreAllowlist && !source.keywordOnly
      ? PORTAL_TRIGGERS : {};
    if (!saved) return defaults;
    return {
      ...defaults,
      autoRun: saved.replyMode !== "manual",
      autoSend: saved.replyMode === "auto",
      ...(saved.systemPrompt ? { systemPrompt: saved.systemPrompt } : {}),
      ...(saved.triggerMode ? { triggerMode: saved.triggerMode } : {}),
      ...(saved.triggerKeywords?.length ? { triggerKeywords: saved.triggerKeywords } : {}),
      ...(saved.serviceChatIds?.length ? { serviceChatIds: saved.serviceChatIds } : {}),
      globalLists: {
        allowedSenderIds: saved.allowedSenderIds, allowedChatIds: saved.allowedChatIds,
        blockedSenderIds: saved.blockedSenderIds, blockedChatIds: saved.blockedChatIds,
      },
    };
  }

  sourceAssistant(account) {
    if (!account) return {};
    const source = this.app.config[account.transport]?.sources?.find((item) => item.id === account.id);
    const a = source?.assistant;
    if (!a || typeof a !== "object") return {};
    return {
      ...(a.mode ? { mode: a.mode } : {}),
      ...(a.autoRun !== undefined ? { autoRun: a.autoRun } : {}),
      ...(a.autoSend !== undefined ? { autoSend: a.autoSend } : {}),
      ...(a.model ? { model: a.model } : {}),
      ...(a.agyModel ? { agyModel: a.agyModel } : {}),
      ...(a.llmBaseUrl ? { llmBaseUrl: a.llmBaseUrl } : {}),
      ...(a.llmApiKey ? { llmApiKey: a.llmApiKey } : {}),
      ...(a.systemPrompt ? { systemPrompt: a.systemPrompt } : {}),
      ...(a.workingDirectory ? { workingDirectory: a.workingDirectory } : {}),
    };
  }

  clearAccountOverridesForSource(source, transport = "pad", previous = {}) {
    if (!source?.id) return;
    const account = { transport, id: source.id, selfId: source.selfId || "" };
    const existing = this.overrides(account);
    if (!Object.keys(existing).length) return;
    if (transport === "telegram") {
      if (previous.autoRun !== source.assistant?.autoRun || previous.autoSend !== source.assistant?.autoSend) {
        delete existing.autoRun;
        delete existing.autoSend;
      }
      for (const key of Object.keys(existing)) {
        if (previous[key] !== source.assistant?.[key]) delete existing[key];
      }
    }
    this.app.caseStore.setRuntimeSetting(chatSettingKey(account, ""), transport === "telegram" ? JSON.stringify(existing) : "{}");
  }

  trialStatus(account, binding = this.portalBinding(account)) {
    const portal = this.app.config.portal || {};
    const baseLimit = binding?.trialLimit != null
      ? Math.max(0, Number(binding.trialLimit) || 0)
      : Math.max(0, Number(portal.trialLimit ?? 50));
    const extraQuota = Math.max(0, Number(binding?.extraQuota || 0));
    const limit = baseLimit + extraQuota;
    const used = this.app.caseStore.chatTrialUsed(account);
    const remaining = Math.max(0, limit - used);
    const model = portal.trialModel || this.app.config.assistant.agyModel || "";
    return {
      active: Boolean(binding),
      used,
      limit,
      remaining,
      exhausted: limit === 0 || used >= limit,
      model,
      rechargeUrl: binding?.rechargeUrl || portal.rechargeUrl || "",
      rechargeHint: portal.rechargeHint,
    };
  }

  effective(account, conversation = "", overrides, binding = this.portalBinding(account)) {
    const { assistant, caseManagement } = this.app.config;
    const defaultMode = binding ? "antigravity" : assistant.mode;
    const values = {
      mode: defaultMode,
      autoRun: caseManagement.autoRun !== false,
      autoSend: caseManagement.autoSend !== false,
      ...this.sourceAssistant(account),
      ...(binding ? this.portalAssistant(account) : {}),
      ...this.overrides(account),
    };
    if (conversation) {
      if (binding && conversation.startsWith("group:")) {
        const prefix = `group:${account.id}:`;
        const groupId = conversation.slice(conversation.startsWith(prefix) ? prefix.length : "group:".length);
        const group = this.app.padSourceFor(this.app.config, account.id)?.groupPolicies?.[groupId];
        if (groupTriggerMode(group)) {
          delete values.triggerMode;
          delete values.triggerKeywords;
        }
      }
      const local = this.overrides(account, conversation);
      Object.assign(values, local);
      // Selecting customer service directly in a group explicitly enrolls that group.
      if (local.triggerMode === "all") delete values.serviceChatIds;
    }
    if (values.mode === "antigravity" && !values.model && values.agyModel) {
      values.model = values.agyModel;
    }
    const result = { ...values, ...overrides };
    if (binding && result.mode === "antigravity") result.model = this.trialStatus(account, binding).model;
    return result;
  }

  workersPaused(account) {
    return this.app.caseStore.runtimeSetting(`workers-paused:${chatSettingKey(account)}`, "0") === "1";
  }

  autoReply(account) {
    return this.app.caseStore.runtimeSetting(`auto-reply:${chatSettingKey(account)}`, "1") === "1";
  }

  ownsPending(caseId, account, protocol) {
    const { caseStore } = this.app;
    const cursor = caseStore.workerSession(caseId)?.last_processed_message_id;
    const messages = caseStore.pendingMessages(caseId, cursor);
    return messages.length > 0 && messages.every(({ message }) => belongsToAccount(message, account, protocol));
  }

  workerControls(account, protocol, input) {
    const { caseManager, caseStore } = this.app;
    const key = chatSettingKey(account);
    const paused = this.workersPaused(account);
    const pending = [];
    for (const id of caseStore.pendingCaseIds(-1, account.id)) {
      if (caseManager.running.has(id) || !this.ownsPending(id, account, protocol)) continue;
      pending.push([id, caseStore.caseRow(id).last_message_id]);
    }
    const snapshot = createHash("sha256").update(JSON.stringify([key, pending])).digest("hex");
    if (Object.hasOwn(input, "autoReply")) {
      if (typeof input.autoReply !== "boolean") throw chatError(400, "Auto Reply 开关无效");
      caseStore.setRuntimeSetting(`auto-reply:${key}`, input.autoReply ? "1" : "0");
      if (!input.autoReply) {
        for (const run of caseManager.running.values()) {
          if (belongsToAccount(run.trigger, account, protocol)) run.draftOnly = true;
        }
      }
    }
    if (Object.hasOwn(input, "discard") && (input.discard !== true || !paused)) {
      throw chatError(409, "请先关闭 Workers，再丢弃排队任务");
    }
    if ((input.discard || (paused && input.paused === false)) && pending.length && input.snapshot !== snapshot) {
      throw chatError(409, "排队任务已变化，请刷新后重新确认");
    }
    if (input.discard) {
      for (const [id] of pending) caseManager.discardCase(id);
    }
    if (Object.hasOwn(input, "paused")) {
      if (typeof input.paused !== "boolean") throw chatError(400, "Worker 开关无效");
      caseStore.setRuntimeSetting(`workers-paused:${key}`, input.paused ? "1" : "0");
      if (paused && !input.paused) {
        for (const [id] of pending) {
          const cursor = caseStore.workerSession(id)?.last_processed_message_id || 0;
          if (caseManager.automaticTasks(id, cursor).length) caseManager.enqueue(id);
        }
      }
    }
    return {
      paused: this.workersPaused(account), autoReply: this.autoReply(account),
      discardable: input.discard ? 0 : pending.length, snapshot,
      ...(input.discard ? { discarded: pending.length } : {}),
    };
  }

  forMessage(message) {
    const account = this.account(message.transport, message.sourceId);
    if (!account) return {};
    const settings = this.effective(account, messageConversation(message));
    if (!this.autoReply(account)) settings.autoReply = false;
    if (this.workersPaused(account)) settings.workersPaused = true;
    return settings;
  }

  sanitizeOverrides(raw = {}) {
    const { llmApiKey, ...rest } = raw;
    return {
      ...rest,
      ...(llmApiKey ? { llmApiKeyConfigured: true, llmApiKeyMask: maskSecret(llmApiKey) } : {}),
    };
  }

  accountSummary(account, scopedAccount) {
    const binding = scopedAccount || this.portalBinding(account);
    const eff = this.effective(account, "", undefined, binding);
    const aiState = !eff.autoRun || this.workersPaused(account) ? "manual" :
      eff.autoSend && this.autoReply(account) && this.app.caseManager.autoReply() ? "auto" : "draft";
    return {
      ...account,
      aiState,
      mode: eff.mode,
      workersPaused: this.workersPaused(account),
      ...(scopedAccount ? {
        scoped: true, trial: this.trialStatus(account, scopedAccount),
        triggerMode: eff.triggerMode, selectedGroups: Boolean(eff.serviceChatIds?.length),
      } : {}),
    };
  }

  async request(action, input, scopedAccount) {
    if (action === "accounts") {
      const list = scopedAccount ? [scopedAccount] : this.accounts();
      return {
        scoped: Boolean(scopedAccount),
        accounts: list.map((item) => this.accountSummary(item, scopedAccount)),
      };
    }
    const account = scopedAccount || this.account(input.transport, input.sourceId);
    if (!account) throw chatError(404, "聊天账号不存在");
    const conversation = typeof input.conversation === "string" ? input.conversation : "";
    const protocol = scopedAccount?.product === "wecom" ? "qw_pad" :
      scopedAccount?.product === "personal" ? "gw" : "";

    if (action === "account-name") {
      if (scopedAccount) throw chatError(403, "请在本机后台修改账号名称");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > 100) throw chatError(400, "账号名称须为 1 至 100 个字符");
      const current = this.app.settingsStore.current();
      const section = current[account.transport];
      if (!section?.sources?.some((source) => source.id === account.id)) {
        throw chatError(409, "此账号由外部配置管理");
      }
      const result = await this.app.updateSettings({
        [account.transport]: {
          ...section,
          sources: section.sources.map((source) =>
            source.id === account.id ? { ...source, displayName: name } : source),
        },
      });
      return { account: { ...account, name }, apply: result.apply };
    }

    if (action === "workers") {
      const controls = this.workerControls(account, protocol, input);
      if (scopedAccount && this.effective(account).mode === "antigravity") {
        const trial = this.trialStatus(account, scopedAccount);
        if (trial.exhausted) controls.quotaNotice = trial.rechargeHint;
      }
      return controls;
    }

    if (action === "conversations") {
      const autoReply = this.autoReply(account) && this.app.caseManager.autoReply();
      const paused = this.workersPaused(account);
      const rawConversations = this.app.caseStore.chatConversations(account, protocol);
      const unnamedPeers = rawConversations
        .filter((chat) => chat.type !== "official" && !chat.name)
        .map((chat) => chat.peer);
      if (unnamedPeers.length) this.hydrateMissingNicknames(account, unnamedPeers);
      const conversations = rawConversations.map((chat) => {
        if (chat.type === "official") {
          const parsed = parseArticleMessage(chat.text, chat.sender);
          return {
            ...chat,
            text: parsed?.title || chat.text,
            aiState: "manual",
            hasOverride: false,
          };
        }
        const eff = this.effective(account, chat.id, undefined, scopedAccount || this.portalBinding(account));
        const convOverride = this.overrides(account, chat.id);
        return {
          ...chat,
          aiState: paused || !eff.autoRun ? "manual" : eff.autoSend && autoReply ? "auto" : "draft",
          hasOverride: Object.keys(convOverride).length > 0,
        };
      });
      return { conversations };
    }

    if (action === "contacts") {
      const contacts = this.app.caseStore.chatContacts(account, protocol, {
        type: input.type,
        query: input.query,
        limit: input.limit,
      });
      return {
        contacts,
        canSync: account.transport === "pad" && Boolean(account.enabled),
      };
    }

    if (action === "sync-contacts") {
      if (account.transport !== "pad") throw chatError(400, "当前渠道暂不支持同步通讯录");
      if (!account.enabled) throw chatError(409, "账号已停用，无法同步通讯录");
      try {
        const synced = await this.app.syncDirectory(account.id);
        return { synced };
      } catch (error) {
        throw chatError(502, `通讯录同步失败：${error.message}`);
      }
    }

    if (action === "case-list") {
      return { cases: this.app.caseStore.chatCaseList(account, protocol) };
    }

    if (action === "case-detail") {
      if (!conversation) throw chatError(400, "请选择 AI 会话");
      const detail = this.app.caseStore.chatConversationCase(account, conversation, protocol, Boolean(scopedAccount));
      if (!detail) throw chatError(404, "当前会话暂无关联 Case");
      const caseId = detail.caseId || (detail.drafts?.length
        ? this.app.caseStore.chatConversationCaseId(account, conversation, protocol, Boolean(scopedAccount)) : "");
      for (const draft of detail.drafts || []) {
        if (this.app.caseManager.draftSending(caseId, draft.id)) draft.status = "sending";
      }
      return { caseDetail: detail };
    }

    const rows = conversation && action !== "case-action"
      ? this.app.caseStore.chatMessages(account, conversation, protocol, input.before)
      : [];

    if (action === "messages") {
      if (!conversation) throw chatError(400, "请选择会话");
      const isOfficial = conversation === "official:subscriptions";
      const allowEmpty = input.allowEmpty === "1" || input.allowEmpty === true || isOfficial;
      if (!rows.length && !input.before && !allowEmpty) throw chatError(404, "会话不存在");
      const draftDetail = !input.before && !isOfficial
        ? this.app.caseStore.chatDraftDetail(account, conversation, protocol)
        : null;
      if (draftDetail) {
        draftDetail.sending = this.app.caseManager.draftSending(draftDetail.caseId, draftDetail.id);
      }
      const caseDetail = !input.before && !isOfficial
        ? this.app.caseStore.chatConversationCase(account, conversation, protocol, Boolean(scopedAccount))
        : null;
      const unnamedSenders = rows
        .filter((row) => !isOfficial && row.direction === "incoming" && row.sender_id && (!row.resolved_sender || row.resolved_sender === row.sender_id))
        .map((row) => row.sender_id);
      if (unnamedSenders.length) this.hydrateMissingNicknames(account, unnamedSenders);
      return {
        readOnly: isOfficial,
        messages: rows.slice(0, 50).reverse().map((row) => {
          const sender = row.resolved_sender || row.sender_name || row.sender_id;
          const article = isOfficial ? parseArticleMessage(row.text, sender) : null;
          return {
            id: row.id,
            text: row.display_text ?? row.text,
            at: row.timestamp,
            direction: row.direction,
            sender,
            origin: row.metadata.outboundOrigin || "",
            ...(article ? { article } : {}),
            attachments: row.attachments.map(({ kind, filename, name, url }) => ({
              kind,
              name: filename || name || "",
              ...(url ? { url } : {}),
            })),
          };
        }),
        more: rows.length > 50,
        ...(!input.before && {
          draft: draftDetail?.text || "",
          draftDetail,
          ...(caseDetail ? { caseDetail } : {}),
        }),
      };
    }

    if (action === "case-action") {
      if (scopedAccount && !["run", "stop", "discard"].includes(input.action)) {
        throw chatError(403, "Portal 不支持此操作");
      }
      if (!conversation) throw chatError(400, "请选择会话");
      const caseId = this.app.caseStore.chatConversationCaseId(account, conversation, protocol, Boolean(scopedAccount));
      if (!caseId) throw chatError(404, "当前会话暂无关联 Case");
      const row = this.app.caseStore.caseRow(caseId);
      if (scopedAccount) {
        const latest = this.app.caseStore.latestMessage(caseId)?.message;
        const run = this.app.caseManager.running.get(caseId);
        if (!belongsToAccount(latest, account, protocol) || (run && !belongsToAccount(run.trigger, account, protocol))) {
          throw chatError(404, "当前会话暂无关联 Case");
        }
      }
      if (input.action === "run") {
        if (scopedAccount) {
          if (this.workersPaused(account)) throw chatError(409, "请先开启 Workers");
          if (!account.enabled) throw chatError(409, "账号已停用，无法重跑");
          if (!this.app.caseStore.canRetryChatCase(caseId)) {
            throw chatError(409, "仅支持重跑尚未生成回复的失败会话");
          }
        }
        const result = this.app.runCase(caseId);
        if (scopedAccount && !result.queued) throw chatError(409, "任务已在队列中或正在运行");
        return { ran: true, ...result };
      }
      if (["stop", "discard"].includes(input.action) && input.updatedAt !== row.updated_at) {
        throw chatError(409, "会话已变化，请刷新后重试");
      }
      if (input.action === "stop") {
        if (!this.app.caseManager.running.has(caseId)) throw chatError(409, "此会话当前未运行");
        return { stopped: this.app.stopCase(caseId) };
      }
      if (input.action === "discard") {
        if (!["new", "waiting"].includes(row.status) || this.app.caseManager.running.has(caseId)) {
          throw chatError(409, "此会话不在排队中");
        }
        if (scopedAccount && !this.ownsPending(caseId, account, protocol)) {
          throw chatError(409, "当前会话没有可丢弃的任务");
        }
        this.app.discardCase(caseId);
        return { discarded: true };
      }
      if (input.action === "clear") {
        return { cleared: true, ...(await this.app.clearCaseContext(caseId)) };
      }
      throw chatError(400, "未知 Case 操作");
    }

    if (action === "draft-action") {
      if (!conversation) throw chatError(400, "请选择会话");
      const draftDetail = this.app.caseStore.chatDraftDetail(account, conversation, protocol);
      if (!draftDetail) throw chatError(404, "当前会话没有待处理的 AI 草稿");
      if (input.draftId !== undefined && input.draftId !== draftDetail.id) {
        throw chatError(409, "草稿已更新，请刷新会话后再操作");
      }
      if (input.action === "discard") {
        if (this.app.caseManager.draftSending(draftDetail.caseId, draftDetail.id)) {
          throw chatError(409, "回复正在发送");
        }
        this.app.caseStore.discardChatDraft(draftDetail.caseId, draftDetail.id);
        return { discarded: true };
      }
      if (input.action === "send") {
        if (!account.enabled) throw chatError(409, "聊天账号已停用，无法发送");
        try {
          const delivery = await this.app.caseManager.sendDraft(draftDetail.caseId, draftDetail.id);
          return { sent: true, dryRun: Boolean(delivery?.dryRun) };
        } catch (error) {
          throw chatError(502, error.message || "草稿发送失败");
        }
      }
      throw chatError(400, "未知草稿操作");
    }

    if (action === "send") {
      if (!account.enabled) throw chatError(409, "聊天账号已停用，无法发送");
      const value = typeof input.text === "string" ? input.text.trim() : "";
      if (!value || value.length > 10000) throw chatError(400, "请输入 1 至 10000 字的消息");
      let target;
      if (rows.length) {
        const row = rows[0];
        target = {
          transport: account.transport,
          sourceId: account.id,
          selfId: account.selfId || row.metadata.selfId,
          chatId: row.chat_id,
          chatName: row.chat_name,
          chatType: row.chat_type,
          conversationId: row.conversation_id,
          protocol: row.metadata.protocol || account.protocol || "gw",
          manual: true,
        };
      } else {
        const peer = typeof input.peer === "string" ? input.peer.trim() : "";
        const chatType = input.chatType === "group" || peer.endsWith("@chatroom") ? "group" : "private";
        if (!peer) throw chatError(409, "会话或聊天账号不可发送");
        const known = this.app.caseStore.chatContacts(account, protocol, { query: peer, limit: 50 })
          .find((item) => item.id.toLowerCase() === peer.toLowerCase());
        const targetConversation = conversation || `${chatType}:${peer}`;
        target = {
          transport: account.transport,
          sourceId: account.id,
          selfId: account.selfId,
          chatId: known?.id || peer,
          chatName: typeof input.chatName === "string" && input.chatName.trim()
            ? input.chatName.trim()
            : known?.name || peer,
          chatType: known?.chatType || chatType,
          conversationId: targetConversation,
          protocol: protocol || account.protocol || "gw",
          manual: true,
        };
      }
      const exactPadSelfChat = !scopedAccount && account.transport === "pad" &&
        target.chatType === "private" && account.selfId &&
        target.chatId.toLowerCase() === account.selfId.toLowerCase();
      if (exactPadSelfChat) target.conversationId = `self:${account.selfId}`;
      let delivery;
      try {
        delivery = await this.app.transports[account.transport].send(target, value);
      } catch {
        throw chatError(502, "发送未获确认，请查看账号状态和会话记录");
      }
      try {
        const message = chatOutboundMessage(target, value, delivery, "manual");
        if (message && exactPadSelfChat && this.account("pad", account.id)?.selfId === account.selfId) {
          void this.app.receive({
            ...message,
            chatId: account.selfId,
            replyTarget: account.selfId,
            sourceName: account.name,
            messageType: 1,
            messageKind: "text",
            mentions: [],
            exactSelfChat: true,
            selfConversation: true,
          }).catch((error) => {
            this.app.logger.error("manual self-chat message could not be processed", { error: error.message });
          });
        } else if (message) {
          this.app.caseStore.ingestSyncedMessage(message, this.app.caseManager.groupContextSettings());
        }
      } catch (error) {
        this.app.logger.error("manual chat delivery could not be added to history", { error: error.message });
      }
      return { dryRun: Boolean(delivery?.dryRun), conversationId: target.conversationId };
    }

    if (action === "test-backend") {
      const binding = scopedAccount || this.portalBinding(account);
      const eff = this.effective(account, conversation, undefined, binding);
      const started = Date.now();
      if (eff.mode === "echo") {
        return { mode: "echo", latencyMs: 0, summary: "Echo 回显模式就绪" };
      }
      if (eff.mode === "codex") {
        const codex = this.app.status()?.codex || {};
        if (!codex.configPresent && !codex.authPresent) {
          throw chatError(409, "未检测到本机 Codex 配置或认证，请先运行 codex login");
        }
        return {
          mode: "codex",
          latencyMs: Date.now() - started,
          model: eff.model || codex.effective?.model || "default",
          summary: `本机 Codex 已就绪（${codex.authPresent ? "认证正常" : "待认证"}）`,
        };
      }
      if (eff.mode === "antigravity") {
        const trial = this.trialStatus(account, binding);
        if (binding && trial.exhausted) {
          throw chatError(409, trial.rechargeHint);
        }
        const assistant = this.app.config.assistant;
        const provider = createProvider({
          ...assistant,
          mode: "antigravity",
          workingDirectory: eff.workingDirectory || assistant.workingDirectory,
          agyModel: eff.model || (binding ? trial.model : assistant.agyModel),
          ...(binding ? trialProviderConfig(this.app.config) : {}),
          ...(binding ? { platformSystemPrompt: this.app.config.portal.systemPrompt } : {}),
          timeoutMs: 30_000,
        }, { requesterAccess: () => (binding ? "public" : "owner") });
        try {
          const result = await provider.reply({
            message: { text: "请仅回复 OK" },
            history: [],
            conversationContext: [],
          });
          return {
            mode: "antigravity",
            latencyMs: Date.now() - started,
            model: result?.model || eff.model || trial.model,
            summary: `${binding ? "平台试用后端" : "Antigravity CLI"} 连通正常（${Date.now() - started}ms）`,
          };
        } catch (error) {
          throw chatError(error.statusCode === 429 ? 429 : 502, error.message || "Antigravity CLI 测试失败");
        }
      }
      if (eff.mode === "openai-compatible") {
        const assistant = this.app.config.assistant;
        const apiKey = eff.llmApiKey || (!binding ? assistant.llmApiKey : "");
        const baseUrl = eff.llmBaseUrl || assistant.llmBaseUrl;
        const model = eff.model || assistant.llmModel;
        if (!apiKey || !model) {
          throw chatError(409, "请先填写 API Key 和模型名称后再测试");
        }
        const provider = createProvider({
          ...assistant,
          mode: "openai-compatible",
          llmBaseUrl: baseUrl,
          llmApiKey: apiKey,
          llmModel: model,
          systemPrompt: "Reply with OK.",
          ...(binding ? { platformSystemPrompt: this.app.config.portal.systemPrompt } : {}),
          timeoutMs: 20_000,
        });
        try {
          await provider.reply({
            message: { text: "ping" },
            history: [],
            conversationContext: [],
          });
          return {
            mode: "openai-compatible",
            latencyMs: Date.now() - started,
            model,
            summary: `API Key 连通正常 · ${model}（${Date.now() - started}ms）`,
          };
        } catch (error) {
          throw chatError(502, `API 连接失败：${error.message}`);
        }
      }
      if (eff.mode === "webhook") {
        if (!this.app.config.assistant.webhookUrl) {
          throw chatError(409, "尚未配置 Webhook URL");
        }
        return { mode: "webhook", latencyMs: 0, summary: "Webhook 地址已配置" };
      }
      throw chatError(400, "不支持的 AI 后端");
    }

    if (action === "kb") {
      const kb = this.app.accountKnowledgeBase(account.id, account.transport);
      if (input.op === "save") {
        const rawTitle = String(input.title || "").trim();
        const rawBody = String(input.content || "").trim();
        if (!rawBody) throw chatError(400, "请填写知识库文档内容");
        const safeSlug = String(input.file || "")
          .trim()
          .replace(/^\/+/, "") ||
          `${(rawTitle || "note").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "note"}-${Date.now().toString(36)}.md`;
        const file = safeSlug.endsWith(".md") ? safeSlug : `${safeSlug}.md`;
        const hasFrontmatter = /^---\s*\n[\s\S]*?\n---/.test(rawBody);
        const fullContent = hasFrontmatter
          ? rawBody
          : `---\napproved: true\naudience: public\n---\n${rawTitle && !rawBody.startsWith("#") ? `# ${rawTitle}\n\n` : ""}${rawBody}\n`;
        const doc = await kb.writeDocument(file, fullContent);
        // Ensure this account's knowledgeBase points to its isolated directory and is enabled
        const current = this.app.settingsStore.current();
        const sources = current[account.transport]?.sources || [];
        const target = sources.find((s) => s.id === account.id);
        if (target && (!target.knowledgeBase?.localDir || target.knowledgeBase?.enabled !== true)) {
          await this.app.updateSettings({
            [account.transport]: {
              ...current[account.transport],
              sources: sources.map((s) =>
                s.id === account.id
                  ? {
                      ...s,
                      knowledgeBase: {
                        ...(s.knowledgeBase || {}),
                        enabled: true,
                        localDir: kb.config.localDir,
                        requireApproved: s.knowledgeBase?.requireApproved ?? false,
                      },
                    }
                  : s,
              ),
            },
          });
        }
        return { document: doc, notes: await kb.listDocuments() };
      }
      if (input.op === "delete") {
        const file = String(input.file || "").trim();
        if (!file) throw chatError(400, "请指定要删除的文档");
        await kb.deleteDocument(file);
        return { deleted: file, notes: await kb.listDocuments() };
      }
      if (input.file) {
        return { document: await kb.readDocument(String(input.file)) };
      }
      const notes = await kb.listDocuments().catch(() => []);
      return { notes };
    }

    const isGroupConv = conversation.startsWith("group:");
    const groupPrefix = `group:${account.id}:`;
    const groupId = isGroupConv
      ? conversation.slice(conversation.startsWith(groupPrefix) ? groupPrefix.length : "group:".length)
      : "";
    const localPadGroup = !scopedAccount && account.transport === "pad" && groupId &&
      !Object.hasOwn(Object.prototype, groupId);

    const supportsRedPackets = account.transport === "pad" && account.protocol === "gw" &&
      (!scopedAccount || scopedAccount.product === "personal");
    if (action === "settings" && input.change !== undefined) {
      const change = input.change;
      if (!change || typeof change !== "object" || Array.isArray(change)) {
        throw chatError(400, "聊天设置无效");
      }
      if (!supportsRedPackets && (change.rules?.autoReceiveRedPackets === true || change.autoReceiveRedPackets === true)) {
        throw chatError(403, "仅个人微信可开启自动抢红包");
      }
      const existing = this.overrides(account, conversation);
      const rulesOnly = Object.keys(change).length === 1 &&
        (Object.hasOwn(change, "groupTriggerRules") || Object.hasOwn(change, "rules"));
      const settings = rulesOnly ? { ...existing } : {};
      let sourcePatch = null;
      let groupTriggerPatch = null;
      let agentPolicyUpdate;
      for (const [key, value] of Object.entries(change)) {
        if (key === "clearLlmApiKey") continue;
        if (key === "groupTriggerRules") {
          if (!localPadGroup) throw chatError(403, "请在本机微信会话设置中编辑群规则");
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            throw chatError(400, "群触发规则无效");
          }
          groupTriggerPatch = {};
          for (const [field, entry] of Object.entries(value)) {
            if (field === "triggerMode" && (entry === "" || TRIGGER_MODES.includes(entry))) {
              groupTriggerPatch.triggerMode = entry;
              groupTriggerPatch.listenAll = false;
            } else if (field === "batchWindowMs" && Number.isInteger(entry) && entry >= 0 && entry <= 60_000) {
              groupTriggerPatch[field] = entry;
            } else if (field === "ignoreAcknowledgements" && typeof entry === "boolean") {
              groupTriggerPatch[field] = entry;
            } else if (["triggerKeywords", "mentionOnlySenderIds", "ignoredSenderIds"].includes(field) &&
                (typeof entry === "string" || Array.isArray(entry) && entry.every((id) => typeof id === "string"))) {
              groupTriggerPatch[field] = field === "triggerKeywords" ? parseTriggerKeywords(entry) : parseStringList(entry);
            } else {
              throw chatError(400, "群触发规则无效");
            }
          }
          continue;
        }
        if (!conversation && account.transport === "pad" && key === "rules" && value && typeof value === "object" && !Array.isArray(value)) {
          sourcePatch ||= {};
          for (const boolKey of ["ignoreAllowlist", "groupMentionAnywhere", "keywordOnly", "allowlistOnly", "autoAcceptFriends", "autoReceiveRedPackets"]) {
            if (typeof value[boolKey] === "boolean") sourcePatch[boolKey] = value[boolKey];
          }
          for (const listKey of ["allowedSenderIds", "allowedChatIds", "blockedSenderIds", "blockedChatIds", "triggerKeywords", "botNames"]) {
            if (value[listKey] !== undefined) sourcePatch[listKey] = parseStringList(value[listKey]);
          }
          continue;
        }
        if (!conversation && key === "kbEnabled" && typeof value === "boolean") {
          sourcePatch ||= {};
          sourcePatch.kbEnabled = value;
          continue;
        }
        if (!conversation && key === "agentPolicy" && typeof value === "string" && value.length <= 64000) {
          agentPolicyUpdate = value;
          continue;
        }
        if (value === null || value === "") continue;
        if (key === "mode" && ALL_MODES.includes(value) ||
          ["autoRun", "autoSend"].includes(key) && typeof value === "boolean" ||
          ["model", "systemPrompt"].includes(key) && typeof value === "string" && value.length <= 12000) {
          settings[key] = value;
        } else if (conversation && key === "autoReceiveRedPackets" && typeof value === "boolean") {
          settings.autoReceiveRedPackets = value;
        } else if (scopedAccount && !conversation && key === "serviceChatIds" &&
            Array.isArray(value) && value.every((id) => typeof id === "string")) {
          settings.serviceChatIds = parseStringList(value);
        } else if (scopedAccount && isGroupConv && key === "ignoredSenderIds" &&
            (typeof value === "string" || Array.isArray(value) && value.every((id) => typeof id === "string"))) {
          const ignored = parseStringList(value);
          if (ignored.length) settings.ignoredSenderIds = ignored;
        } else if (scopedAccount && conversation && key === "listStatus" && ["allowed", "blocked"].includes(value)) {
          settings.listStatus = value;
        } else if (key === "triggerMode" && (scopedAccount && PORTAL_TRIGGER_MODES.includes(value) ||
            conversation && TRIGGER_MODES.includes(value))) {
          settings.triggerMode = value;
        } else if ((conversation || scopedAccount) && key === "triggerKeywords" && (typeof value === "string" || Array.isArray(value))) {
          const keywords = parseTriggerKeywords(value);
          if (keywords.length) settings.triggerKeywords = keywords;
        } else if (!conversation && key === "llmBaseUrl" && typeof value === "string" && value.length <= 1000) {
          const trimmed = value.trim();
          if (!validHttpUrl(trimmed)) throw chatError(400, "API Base URL 必须为有效的 http(s) 地址");
          settings.llmBaseUrl = trimmed;
        } else if (!conversation && key === "llmApiKey" && typeof value === "string" && value.length <= 2000) {
          settings.llmApiKey = value.trim();
        } else {
          throw chatError(400, "聊天设置无效");
        }
      }
      const editingGroupTrigger = Object.hasOwn(groupTriggerPatch || {}, "triggerMode");
      if (editingGroupTrigger) {
        delete settings.triggerMode;
        if (groupTriggerPatch.triggerMode !== "keyword") groupTriggerPatch.triggerKeywords = [];
      }
      if (conversation && !["keyword", "summon", "default"].includes(settings.triggerMode)) {
        delete settings.triggerKeywords;
      }
      // Preserve previously stored account-level API key unless explicitly cleared or replaced.
      if (!conversation && !settings.llmApiKey && change.clearLlmApiKey !== true && existing.llmApiKey) {
        settings.llmApiKey = existing.llmApiKey;
      }
      const binding = scopedAccount || this.portalBinding(account);
      const effective = {
        ...(conversation
          ? this.effective(account, "", undefined, binding)
          : { mode: binding ? "antigravity" : this.app.config.assistant.mode }),
        ...settings,
      };
      if (scopedAccount && !PORTAL_MODES.includes(effective.mode)) {
        throw chatError(400, "Portal 客服支持平台免费试用模型或自带 API Key 高级模型");
      }
      if (effective.mode === "openai-compatible") {
        const hasKey = Boolean(effective.llmApiKey || (!binding && this.app.config.assistant.llmApiKey));
        const hasModel = Boolean(effective.model || this.app.config.assistant.llmModel);
        if (!hasKey || !hasModel) {
          throw chatError(409, "请配置 API Key 和模型名称");
        }
      }
      if (sourcePatch || groupTriggerPatch) {
        const current = this.app.settingsStore.current();
        const sources = current[account.transport]?.sources || [];
        const { kbEnabled, ...ruleFields } = sourcePatch || {};
        if (groupTriggerPatch && !sources.some((s) => s.id === account.id)) {
          throw chatError(409, "此群规则由外部配置管理，无法在此处修改");
        }
        if (sources.some((s) => s.id === account.id)) {
          await this.app.updateSettings({
            [account.transport]: {
              ...current[account.transport],
              sources: sources.map((s) =>
                s.id === account.id
                  ? {
                      ...s,
                      ...ruleFields,
                      ...(groupTriggerPatch ? {
                        groupPolicies: {
                          ...s.groupPolicies,
                          [groupId]: { ...s.groupPolicies?.[groupId], ...groupTriggerPatch },
                        },
                      } : {}),
                      ...(kbEnabled !== undefined
                        ? {
                            knowledgeBase: {
                              ...(s.knowledgeBase || {}),
                              enabled: kbEnabled,
                              localDir: s.knowledgeBase?.localDir || this.app.accountKnowledgeDir(account.id, account.transport),
                              requireApproved: s.knowledgeBase?.requireApproved ?? false,
                            },
                          }
                        : {}),
                    }
                  : s,
              ),
            },
          });
        }
      }
      if (agentPolicyUpdate !== undefined) {
        await this.app.saveAgentDocument(agentPolicyUpdate, "", account.id, account.transport);
      }
      if (editingGroupTrigger) {
        const alternateId = conversation.startsWith(groupPrefix) ? `group:${groupId}` : `${groupPrefix}${groupId}`;
        const { triggerMode, triggerKeywords, ...otherSettings } = this.overrides(account, alternateId);
        if (triggerMode || triggerKeywords) {
          this.app.caseStore.setRuntimeSetting(chatSettingKey(account, alternateId), JSON.stringify(otherSettings));
        }
      }
      this.app.caseStore.setRuntimeSetting(chatSettingKey(account, conversation), JSON.stringify(settings));
    }

    if (action === "settings") {
      const binding = scopedAccount || this.portalBinding(account);
      const eff = this.effective(account, conversation, undefined, binding);
      const rawOverrides = this.overrides(account, conversation);
      const overrides = this.sanitizeOverrides(rawOverrides);
      if (scopedAccount && overrides.mode && !PORTAL_MODES.includes(overrides.mode)) {
        delete overrides.mode;
      }
      const { assistant } = this.app.config;
      const trial = this.trialStatus(account, binding);
      const sourceDefaults = this.sourceAssistant(account);
      const { globalLists, serviceChatIds, ...globalAssistant } = scopedAccount ? this.portalAssistant(account) : {};
      const source = this.app.config[account.transport].sources.find((item) => item.id === account.id);
      if (!supportsRedPackets) delete overrides.autoReceiveRedPackets;
      const accountAutoReceiveRedPackets = supportsRedPackets && Boolean(source?.autoReceiveRedPackets);
      let rules = null;
      let agentPolicy = "";
      let knowledge = null;
      if (!conversation && source) {
        if (account.transport === "pad") {
          rules = {
            ignoreAllowlist: Boolean(source.ignoreAllowlist),
            groupMentionAnywhere: Boolean(source.groupMentionAnywhere),
            keywordOnly: Boolean(source.keywordOnly),
            allowlistOnly: Boolean(source.allowlistOnly),
            autoAcceptFriends: Boolean(source.autoAcceptFriends),
            autoReceiveRedPackets: accountAutoReceiveRedPackets,
            supportsRedPackets,
            allowedSenderIds: [...(source.allowedSenderIds || [])],
            allowedChatIds: [...(source.allowedChatIds || [])],
            blockedSenderIds: [...(source.blockedSenderIds || [])],
            blockedChatIds: [...(source.blockedChatIds || [])],
            triggerKeywords: [...(source.triggerKeywords || [])],
            botNames: [...(source.botNames || [])],
          };
        }
        const kbEffective = this.app.knowledgeConfigFor(this.app.config, { transport: account.transport, sourceId: account.id });
        const notes = await this.app.accountKnowledgeBase(account.id, account.transport).listDocuments().catch(() => []);
        knowledge = { enabled: Boolean(kbEffective.enabled), noteCount: notes.length, notes };
        const doc = await this.app.agentDocument(account.id, account.transport).catch(() => null);
        agentPolicy = doc?.content || "";
      }
      const groupPolicy = isGroupConv ? source?.groupPolicies?.[groupId] : undefined;
      const groupMode = groupTriggerMode(groupPolicy);
      const parent = conversation ? this.effective(account, "", undefined, binding) : eff;
      const outsideService = isGroupConv && parent.triggerMode === "all" && parent.serviceChatIds?.length &&
        !parent.serviceChatIds.some((id) => id.toLowerCase() === groupId.toLowerCase());
      const defaultTriggerMode = groupMode || (outsideService ? "default" : parent.triggerMode) ||
        (source?.keywordOnly ? "keyword" : "");
      const accountTriggerLabel = source?.keywordOnly
        ? "仅触发词"
        : isGroupConv
          ? "@ 或触发词"
          : source?.ignoreAllowlist
            ? "全部私聊消息"
            : account.transport === "pad" ? "普通消息（限准入私聊）" : "账号默认规则";
      const accountTriggerKeywords = parent.triggerKeywords || [
        ...(source?.triggerKeywords?.size ? source.triggerKeywords : this.app.config.policy.groupTriggers),
      ];
      return {
        scoped: Boolean(scopedAccount),
        overrides,
        effective: {
          mode: eff.mode,
          autoRun: eff.autoRun,
          autoSend: eff.autoSend,
          model: eff.model || "",
          llmBaseUrl: eff.llmBaseUrl || "",
          llmApiKeyConfigured: Boolean(eff.llmApiKey || (!binding && assistant.llmApiKey)),
          llmApiKeySource: eff.llmApiKey ? "account" : !binding && assistant.llmApiKey ? "global" : "none",
          llmApiKeyMask: eff.llmApiKey ? maskSecret(eff.llmApiKey) : "",
          ...(conversation ? {
            triggerMode: overrides.triggerMode || defaultTriggerMode,
            triggerKeywords: (eff.triggerMode ? eff.triggerKeywords : groupPolicy?.triggerKeywords) || accountTriggerKeywords,
            accountTriggerLabel: scopedAccount && !groupMode && defaultTriggerMode === "all" ? "自动客服模式"
              : TRIGGER_LABELS[defaultTriggerMode] || accountTriggerLabel,
            inheritedTriggerMode: defaultTriggerMode,
            accountAutoRun: parent.autoRun,
            accountAutoSend: parent.autoSend,
            triggerDefaultSource: groupMode ? "group" : "account",
            accountTriggerKeywords,
            groupHasMentionOnlySenders: Boolean(groupPolicy?.mentionOnlySenderIds?.length),
            supportsRedPackets,
            accountAutoReceiveRedPackets,
            autoReceiveRedPackets: supportsRedPackets && (eff.autoReceiveRedPackets ?? accountAutoReceiveRedPackets),
          } : {}),
        },
        globalDefaults: {
          ...(scopedAccount ? {
            autoRun: sourceDefaults.autoRun ?? this.app.config.caseManagement.autoRun,
            autoSend: sourceDefaults.autoSend ?? this.app.config.caseManagement.autoSend,
            ...globalAssistant,
            serviceGroupCount: serviceChatIds?.length || 0,
            hasGlobalAllowlist: Boolean(globalLists?.allowedSenderIds?.length || globalLists?.allowedChatIds?.length),
            hasGlobalBlocklist: Boolean(globalLists?.blockedSenderIds?.length || globalLists?.blockedChatIds?.length),
          } : {}),
          mode: binding ? "antigravity" : assistant.mode,
          llmBaseUrl: assistant.llmBaseUrl,
          llmModel: assistant.llmModel,
          llmApiKeyConfigured: Boolean(!binding && assistant.llmApiKey),
          agyModel: binding ? trial.model : assistant.agyModel,
        },
        trial,
        ...(localPadGroup && source ? {
          groupTriggerRules: {
            editable: this.app.settingsStore.current().pad?.sources?.some((s) => s.id === account.id) ?? false,
            accountTriggerLabel,
            triggerMode: groupMode,
            triggerKeywords: groupPolicy?.triggerKeywords || [],
            batchWindowMs: groupPolicy?.batchWindowMs ?? 10_000,
            ignoreAcknowledgements: Boolean(groupPolicy?.ignoreAcknowledgements),
            mentionOnlySenderIds: groupPolicy?.mentionOnlySenderIds || [],
            ignoredSenderIds: groupPolicy?.ignoredSenderIds || [],
          },
        } : {}),
        ...(rules ? { rules } : {}),
        ...(knowledge ? { knowledge } : {}),
        ...(!conversation ? { agentPolicy } : {}),
        modes: scopedAccount ? PORTAL_MODES : ALL_MODES,
      };
    }

    throw chatError(404, "聊天功能不存在");
  }
}
