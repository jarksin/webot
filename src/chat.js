import { randomUUID } from "node:crypto";

const modes = ["codex", "openai-compatible", "antigravity", "webhook", "echo"];

export function chatError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function chatSettingKey(account, conversation = "") {
  return `chat:${JSON.stringify([account.transport, account.id, account.selfId, conversation])}`;
}

export function messageConversation(message) {
  return message.conversationId || `${message.chatType || "private"}:${message.chatId}`;
}

export function recordChatOutbound(store, target, text, delivery, origin, retention) {
  if (!["pad", "telegram"].includes(target.transport) || !text || delivery?.dryRun) return;
  const result = delivery?.result;
  const data = result?.data || result?.Data || result || {};
  const nativeId = target.transport === "telegram" && data.message_id
    ? `telegram:${target.chatId.replace(/^tg:/, "")}:${data.message_id}`
    : data.new_msg_id || data.newMsgId || data.NewMsgId ||
      (target.protocol === "qw_pad" ? data.message_id || data.msg_id : null);
  store.ingestSyncedMessage({
    transport: target.transport, protocol: target.protocol, sourceId: target.sourceId,
    selfId: target.selfId, senderId: target.selfId, sourceName: target.sourceName,
    chatId: target.chatId, chatName: target.chatName, chatType: target.chatType,
    conversationId: messageConversation(target), direction: "outgoing", text,
    messageId: nativeId ? String(nativeId) : `webot:${randomUUID()}`,
    timestamp: Date.now(), outboundOrigin: origin,
  }, retention);
}

export class ChatWorkspace {
  constructor(app) {
    this.app = app;
  }

  accounts() {
    const { config } = this.app;
    return ["pad", "telegram"].flatMap((transport) =>
      config.channels.has(transport) ? config[transport].sources.map((source) => ({
        id: source.id, transport, name: source.displayName, selfId: source.selfId || "",
        enabled: source.enabled,
      })) : [],
    );
  }

  account(transport, sourceId) {
    return this.accounts().find((account) => account.transport === transport && account.id === sourceId);
  }

  overrides(account, conversation = "") {
    return JSON.parse(this.app.caseStore.runtimeSetting(chatSettingKey(account, conversation), "{}"));
  }

  effective(account, conversation = "", overrides) {
    const { assistant, caseManagement } = this.app.config;
    const values = {
      mode: assistant.mode, autoRun: caseManagement.autoRun !== false,
      autoSend: caseManagement.autoSend !== false,
      ...this.overrides(account),
      ...(conversation ? this.overrides(account, conversation) : {}),
    };
    return { ...values, ...overrides };
  }

  forMessage(message) {
    const account = this.account(message.transport, message.sourceId);
    return account ? this.effective(account, messageConversation(message)) : {};
  }

  async request(action, input, scopedAccount) {
    if (action === "accounts") {
      return { accounts: scopedAccount ? [scopedAccount] : this.accounts() };
    }
    const account = scopedAccount || this.account(input.transport, input.sourceId);
    if (!account) throw chatError(404, "聊天账号不存在");
    const conversation = typeof input.conversation === "string" ? input.conversation : "";
    const protocol = scopedAccount?.product === "wecom" ? "qw_pad" :
      scopedAccount?.product === "personal" ? "gw" : "";
    if (action === "conversations") {
      return { conversations: this.app.caseStore.chatConversations(account, protocol) };
    }
    const rows = conversation ? this.app.caseStore.chatMessages(account, conversation, protocol, input.before) : [];
    if (conversation && !rows.length && !input.before) throw chatError(404, "会话不存在");
    if (action === "messages") {
      if (!conversation) throw chatError(400, "请选择会话");
      return { messages: rows.slice(0, 50).reverse().map((row) => ({
        id: row.id, text: row.text, at: row.timestamp, direction: row.direction,
        sender: row.sender_name || row.sender_id,
        origin: row.metadata.outboundOrigin || "",
        attachments: row.attachments.map(({ kind, filename, name }) => ({ kind, name: filename || name })),
      })), more: rows.length > 50,
        ...(!input.before && { draft: this.app.caseStore.chatDraft(account, conversation, protocol) }),
      };
    }
    if (action === "send") {
      if (!rows.length || !account.enabled) throw chatError(409, "会话或聊天账号不可发送");
      const value = typeof input.text === "string" ? input.text.trim() : "";
      if (!value || value.length > 10000) throw chatError(400, "请输入 1 至 10000 字的消息");
      const row = rows[0];
      const target = {
        transport: account.transport, sourceId: account.id,
        selfId: account.selfId || row.metadata.selfId,
        chatId: row.chat_id, chatName: row.chat_name, chatType: row.chat_type,
        conversationId: row.conversation_id, protocol: row.metadata.protocol, manual: true,
      };
      let delivery;
      try {
        delivery = await this.app.transports[account.transport].send(target, value);
      } catch {
        throw chatError(502, "发送未获确认，请查看账号状态和会话记录");
      }
      try {
        recordChatOutbound(this.app.caseStore, target, value, delivery, "manual",
          this.app.caseManager.groupContextSettings());
      } catch (error) {
        this.app.logger.error("manual chat delivery could not be added to history", { error: error.message });
      }
      return { dryRun: Boolean(delivery?.dryRun) };
    }
    if (action === "settings" && input.change !== undefined) {
      const change = input.change;
      if (!change || typeof change !== "object" || Array.isArray(change)) {
        throw chatError(400, "聊天设置无效");
      }
      const settings = {};
      for (const [key, value] of Object.entries(change)) {
        if (value === null || value === "") continue;
        if (key === "mode" && modes.includes(value) ||
          ["autoRun", "autoSend"].includes(key) && typeof value === "boolean" ||
          ["model", "systemPrompt"].includes(key) && typeof value === "string" && value.length <= 12000) {
          settings[key] = value;
        } else {
          throw chatError(400, "聊天设置无效");
        }
      }
      const effective = {
        ...(conversation ? this.effective(account) : {
          mode: this.app.config.assistant.mode,
        }),
        ...settings,
      };
      if (scopedAccount && effective.mode !== "openai-compatible") {
        throw chatError(400, "Portal 客服请选择 API Key 后端");
      }
      if (effective.mode === "openai-compatible" && (!this.app.config.assistant.llmApiKey ||
        !(effective.model || this.app.config.assistant.llmModel))) {
        throw chatError(409, "请在 Webot 聊天设置中配置 API Key 和模型");
      }
      this.app.caseStore.setRuntimeSetting(chatSettingKey(account, conversation), JSON.stringify(settings));
    }
    if (action === "settings") {
      const { mode, autoRun, autoSend, model = "" } = this.effective(account, conversation);
      const overrides = this.overrides(account, conversation);
      for (const key of Object.keys(overrides)) {
        if (scopedAccount && key === "mode" && overrides[key] !== "openai-compatible") delete overrides[key];
      }
      return {
        overrides,
        effective: { mode, autoRun, autoSend, model },
        modes: scopedAccount ? ["openai-compatible"] : modes,
      };
    }
    throw chatError(404, "聊天功能不存在");
  }
}
