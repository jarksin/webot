import { sourceForMessage } from "./ingress-sources.js";
import { telegramSourceForMessage } from "./telegram-sources.js";
import { xianyuMessageDecision } from "./xianyu-sources.js";
import { groupPolicyForMessage, groupTriggerMode, isAcknowledgement, PORTAL_TRIGGER_MODES, TRIGGER_MODES } from "./group-policy.js";

function has(set, value) {
  return value && set.has(String(value));
}

function hasCaseInsensitive(set, value) {
  const target = String(value || "").trim().toLowerCase();
  return Boolean(
    target &&
      [...(set || [])].some(
        (item) => String(item || "").trim().toLowerCase() === target,
      ),
  );
}

function hasAiReplyPrefix(text) {
  return /^\s*【AI(?:\s+\d+\/\d+)?】/i.test(String(text || ""));
}

function isEmptyAssistantPayload(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 16 * 1024) return false;
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    const value = JSON.parse(fenced?.[1] || raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return false;
    }
    const replyKeys = [
      "reply_text",
      "reply_draft",
      "reply",
      "text",
    ];
    const attachmentKeys = [
      "attachments",
      "evidence_artifacts",
      "artifacts",
    ];
    const hasReplyEnvelope = [...replyKeys, ...attachmentKeys]
      .some((key) => Object.hasOwn(value, key));
    if (!hasReplyEnvelope) return false;
    const reply = replyKeys
      .map((key) => String(value[key] || "").trim())
      .find(Boolean);
    const attachments = attachmentKeys
      .flatMap((key) => Array.isArray(value[key]) ? value[key] : []);
    return !reply && attachments.length === 0;
  } catch {
    return false;
  }
}

function hasBotNamePrefix(text, botNames) {
  const value = String(text || "").trim();
  return [...(botNames || [])].some((name) => {
    const escaped = String(name || "")
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return Boolean(
      escaped && new RegExp(`^@?${escaped}(?:[\\s,:，：-]|(?=\\p{Script=Han})|$)`, "iu").test(value),
    );
  });
}

function privateTriggerText(message) {
  const appTitle = String(message?.app?.title || "").trim();
  if (appTitle) return appTitle;
  const text = String(message?.text || "").trim();
  const quotedReply = text.match(/^\[引用回复\]\s*([^\n]*)/);
  return String(quotedReply?.[1] || text).trim();
}

function stripMessageTrigger(message, triggers, botNames) {
  const text = String(message?.text || "").trim();
  if (
    message.transport === "pad" &&
    message.chatType === "group" &&
    message.selfId &&
    message.mentions?.length === 1 &&
    message.mentions[0] === message.selfId
  ) {
    // A single native self-mention may use an arbitrary group display name.
    const mention = text.match(/^@[^@\r\n\u2005]+\u2005/);
    if (mention) return stripTrigger(text.slice(mention[0].length), triggers, botNames);
  }
  const command = privateTriggerText(message);
  const stripped = stripTrigger(command, triggers, botNames);
  if (command === text) return stripped;
  const index = text.indexOf(command);
  if (index < 0) return text;
  return `${text.slice(0, index)}${stripped}${text.slice(index + command.length)}`
    .trim();
}

function isPadOfficialAccount(message) {
  return (
    message.transport === "pad" &&
    message.chatType === "private" &&
    /^gh_/i.test(String(message.senderId || "").trim())
  );
}

function stripTrigger(text, triggers, botNames) {
  let output = text.trim();
  for (const prefix of [...triggers, ...botNames]) {
    const pattern = new RegExp(
      `^@?${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s,:，：-]*`,
      "i",
    );
    output = output.replace(pattern, "");
  }
  return output.trim();
}

export function channelEnabled(config, message) {
  const transport = message?.transport;
  if (!["pad", "telegram"].includes(transport)) return true;
  if (config.channels && !config.channels.has(transport)) return false;
  if (!config[transport]?.sources) return true;
  const source = transport === "pad"
    ? sourceForMessage(config, message)
    : telegramSourceForMessage(config, message);
  return Boolean(source && source.enabled !== false);
}

export function acceptedMessage(message, config, chatSettings = null) {
  if (!message?.chatId || !message?.senderId) {
    return { accepted: false, reason: "empty" };
  }
  if (message.transport === "xianyu") return xianyuMessageDecision(config, message);
  if (isEmptyAssistantPayload(message.text)) {
    return { accepted: false, reason: "empty-assistant-payload" };
  }
  if (!message?.text?.trim()) return { accepted: false, reason: "empty" };
  const source = message.transport === "pad"
    ? sourceForMessage(config, message)
    : message.transport === "telegram"
      ? telegramSourceForMessage(config, message)
      : null;
  const triggerOverride = TRIGGER_MODES.includes(chatSettings?.triggerMode) ||
      (message.transport === "pad" && PORTAL_TRIGGER_MODES.includes(chatSettings?.triggerMode))
    ? chatSettings.triggerMode
    : "";
  const groupPolicy = groupPolicyForMessage(config, message);
  // Both storage forms are conversation overrides: resolve them before account/global admission.
  const outsideService = triggerOverride === "all" && message.chatType === "group" &&
    chatSettings.serviceChatIds?.length && !hasCaseInsensitive(chatSettings.serviceChatIds, message.chatId);
  const triggerMode = outsideService ? "default" : triggerOverride || groupTriggerMode(groupPolicy);
  const customKeywords = triggerOverride ? chatSettings.triggerKeywords : groupPolicy?.triggerKeywords;
  const overrideKeywords = Array.isArray(customKeywords)
    ? new Set(customKeywords.map((item) => String(item || "").trim()).filter(Boolean))
    : null;
  const botNames = source?.botNames?.size
    ? source.botNames
    : config.identity.botNames;
  const triggerKeywords = ["keyword", "summon", "default"].includes(triggerMode) && overrideKeywords?.size
    ? overrideKeywords
    : source?.triggerKeywords?.size
      ? source.triggerKeywords
      : config.policy.groupTriggers;
  const commandText = privateTriggerText(message);
  const mentioned = Boolean(
    (message.selfId && message.mentions?.includes(message.selfId)) ||
    [...botNames].some((name) => message.text.toLowerCase().includes(`@${name.toLowerCase()}`)),
  );
  const summonPrefix = hasBotNamePrefix(commandText, new Set([...triggerKeywords, ...botNames]));
  const outgoingPadGroupCommand =
    message.transport === "pad" &&
    message.direction === "outgoing" &&
    message.chatType === "group" &&
    (source?.allowSelf ?? config.policy.allowSelf) === true &&
    Boolean(source?.selfId) &&
    String(message.senderId).trim().toLowerCase() ===
      String(source.selfId).trim().toLowerCase() &&
    hasCaseInsensitive(config.policy.ownerSenderIds, message.senderId) &&
    summonPrefix;
  if (message.chatType === "group" && !outgoingPadGroupCommand &&
      (hasCaseInsensitive(groupPolicy?.ignoredSenderIds, message.senderId) ||
       hasCaseInsensitive(chatSettings?.ignoredSenderIds, message.senderId))) {
    return { accepted: false, reason: "group-sender-ignored" };
  }
  if (groupPolicy) {
    if (groupPolicy.ignoreAcknowledgements && isAcknowledgement(
      stripMessageTrigger(message, triggerKeywords, botNames),
    ) && !message.attachments?.length && !message.reference) {
      return { accepted: false, reason: "group-acknowledgement" };
    }
  }
  const privateBotPrefix =
    message.chatType === "private" &&
    hasBotNamePrefix(commandText, botNames);
  const privateTriggerPrefix = message.chatType === "private" && summonPrefix;
  const outgoingPrivateBotCommand =
    message.transport === "pad" &&
    message.direction === "outgoing" &&
    message.chatType === "private" &&
    !message.selfConversation &&
    !message.selfPeer &&
    !message.exactSelfChat &&
    privateTriggerPrefix;
  const outgoingTelegramCommand =
    message.transport === "telegram" &&
    message.direction === "outgoing" &&
    message.chatType === "private" &&
    Boolean(message.selfId) &&
    message.senderId === message.selfId &&
    source?.listenSelf === true &&
    source?.allowSelf === true &&
    privateTriggerPrefix;
  if (message.transport === "pad" && config.pad.sources.length && !source) {
    return { accepted: false, reason: "source-not-configured" };
  }
  if (source?.enabled === false) {
    return { accepted: false, reason: "source-disabled" };
  }
  if (
    message.transport === "telegram" &&
    config.telegram.sources.length &&
    !source
  ) {
    return { accepted: false, reason: "source-not-configured" };
  }
  if (isPadOfficialAccount(message)) {
    return { accepted: false, reason: "official-account" };
  }
  if (
    message.transport === "telegram" &&
    message.direction === "outgoing" &&
    !message.exactSelfChat &&
    !outgoingTelegramCommand
  ) {
    return { accepted: false, reason: "telegram-outgoing" };
  }
  if (
    message.transport === "pad" &&
    message.direction === "outgoing" &&
    message.selfPeer
  ) {
    return { accepted: false, reason: "self-peer-outgoing" };
  }
  if (
    message.transport === "pad" &&
    message.direction === "outgoing" &&
    !message.exactSelfChat &&
    !outgoingPrivateBotCommand &&
    !outgoingPadGroupCommand
  ) {
    return {
      accepted: false, reason: "pad-outgoing",
      ...(message.chatType === "group" &&
        hasCaseInsensitive(source?.allowedChatIds, message.chatId) &&
        hasCaseInsensitive(source?.groupHandoffSenderIds, message.senderId)
        ? { retainGroupContext: true } : {}),
    };
  }
  if (
    !source?.strictPolicy &&
    !config.policy.allowSelf &&
    message.selfId &&
    message.senderId === message.selfId
  ) {
    return { accepted: false, reason: "self" };
  }
  if (has(config.policy.blockedSenderIds, message.senderId)) {
    return { accepted: false, reason: "blocked" };
  }
  const lists = chatSettings?.globalLists;
  if (chatSettings?.listStatus === "blocked" || hasCaseInsensitive(lists?.blockedChatIds, message.chatId)) {
    return { accepted: false, reason: "chat-blocked" };
  }
  if (hasCaseInsensitive(lists?.blockedSenderIds, message.senderId)) {
    return { accepted: false, reason: "sender-blocked" };
  }
  if (source?.strictPolicy) {
    if (hasCaseInsensitive(source.blockedChatIds, message.chatId)) {
      return { accepted: false, reason: "chat-blocked" };
    }
    if (hasCaseInsensitive(source.blockedSenderIds, message.senderId)) {
      return { accepted: false, reason: "sender-blocked" };
    }
    if (message.selfConversation && hasAiReplyPrefix(message.text)) {
      return { accepted: false, reason: "assistant-echo" };
    }
    if (message.exactSelfChat) {
      if (!source.allowSelf) return { accepted: false, reason: "self" };
    } else if (message.selfPeer) {
      if (message.direction !== "incoming") {
        return { accepted: false, reason: "self-peer-direction" };
      }
      if (!source.acceptSelfChatPeerMessages) {
        return {
          accepted: false,
          reason: "self-peer-incoming-disabled",
        };
      }
    } else if (!triggerMode && message.chatType === "group") {
      if (
        !source.ignoreAllowlist &&
        !(source.groupMentionAnywhere && mentioned) &&
        !hasCaseInsensitive(source.allowedChatIds, message.chatId)
      ) {
        // A later explicit mention can use this background without starting a task.
        return {
          accepted: false,
          reason: "chat-not-allowed",
          ...(source.groupMentionAnywhere ? { retainGroupContext: true } : {}),
        };
      }
    } else if (
      !triggerMode &&
      !source.ignoreAllowlist &&
      !hasCaseInsensitive(
        source.allowedSenderIds,
        (source.keywordOnly || source.allowlistOnly) && message.direction === "outgoing"
          ? message.chatId
          : message.senderId,
      ) &&
      !hasCaseInsensitive(source.privateNicknameAllowlist, message.senderName) &&
      (source.keywordOnly || source.allowlistOnly ||
        (!privateBotPrefix &&
          !outgoingPrivateBotCommand &&
          !outgoingTelegramCommand))
    ) {
      return { accepted: false, reason: "sender-not-allowed" };
    }
  }
  if (
    !triggerMode &&
    !source?.strictPolicy &&
    config.policy.allowedChatIds.size > 0 &&
    !has(config.policy.allowedChatIds, message.chatId)
  ) {
    return { accepted: false, reason: "chat-not-allowed" };
  }
  if (
    !triggerMode &&
    !source?.strictPolicy &&
    config.policy.allowedSenderIds.size > 0 &&
    !has(config.policy.allowedSenderIds, message.senderId)
  ) {
    return { accepted: false, reason: "sender-not-allowed" };
  }

  if (triggerMode === "allowlist" || triggerMode === "summon") {
    const group = message.chatType === "group";
    const id = group || message.direction === "outgoing" ? message.chatId : message.senderId;
    const key = group ? "allowedChatIds" : "allowedSenderIds";
    const listed = chatSettings?.listStatus === "allowed" ||
      hasCaseInsensitive(source?.[key], id) || hasCaseInsensitive(lists?.[key], id) ||
      (!group && hasCaseInsensitive(source?.privateNicknameAllowlist, message.senderName));
    const hasList = source?.allowedSenderIds?.size || source?.allowedChatIds?.size ||
      source?.privateNicknameAllowlist?.size || lists?.allowedSenderIds?.length || lists?.allowedChatIds?.length;
    if (!listed && (triggerMode === "allowlist" || hasList)) {
      return { accepted: false, reason: group ? "chat-not-allowed" : "sender-not-allowed" };
    }
  }

  // Retain non-triggering contributions only after source/chat access checks.
  if (groupPolicy &&
      hasCaseInsensitive(groupPolicy.mentionOnlySenderIds, message.senderId) &&
      !mentioned) {
    return {
      accepted: false,
      reason: "group-mention-required",
      retainGroupContext: true,
    };
  }

  const selfChatWithoutPrefix =
    message.transport === "pad" &&
    message.chatType === "private" &&
    message.exactSelfChat === true &&
    source?.allowSelf === true &&
    source?.selfChatWithoutPrefix === true;
  const needsSummon = triggerMode === "summon" || triggerMode === "default" && message.chatType === "group";
  if (needsSummon) {
    if (!mentioned && !hasBotNamePrefix(commandText, triggerKeywords)) {
      return {
        accepted: false, reason: `${message.chatType}-not-triggered`,
        ...(message.chatType === "group" ? { retainGroupContext: true } : {}),
      };
    }
  } else if (triggerMode === "mention") {
    const triggerText = message.chatType === "private" || outgoingPadGroupCommand
      ? commandText
      : message.text.trim();
    if (!mentioned && !hasBotNamePrefix(triggerText, botNames)) {
      return {
        accepted: false,
        reason: `${message.chatType}-not-triggered`,
        ...(message.chatType === "group" ? { retainGroupContext: true } : {}),
      };
    }
  } else if (triggerMode === "keyword") {
    const triggerText = message.chatType === "private" || outgoingPadGroupCommand
      ? commandText
      : message.text.trim();
    if (!hasBotNamePrefix(triggerText, triggerKeywords)) {
      return {
        accepted: false,
        reason: `${message.chatType}-not-triggered`,
        ...(message.chatType === "group" ? { retainGroupContext: true } : {}),
      };
    }
  } else if (!PORTAL_TRIGGER_MODES.includes(triggerMode)) {
    if (source?.keywordOnly && !selfChatWithoutPrefix) {
      const triggerText = message.chatType === "private" || outgoingPadGroupCommand
        ? commandText
        : message.text.trim();
      const triggered = hasBotNamePrefix(triggerText, triggerKeywords);
      if (!triggered) {
        return {
          accepted: false,
          reason: `${message.chatType}-not-triggered`,
          ...(message.chatType === "group" ? { retainGroupContext: true } : {}),
        };
      }
    } else if (message.chatType === "group") {
      const lowerText = message.text.toLowerCase();
      const groupTriggers = source?.triggerKeywords?.size
        ? source.triggerKeywords
        : config.policy.groupTriggers;
      const groupMentioned =
        (message.selfId && message.mentions.includes(message.selfId)) ||
        [...botNames].some((name) =>
          lowerText.includes(`@${name.toLowerCase()}`),
        );
      const triggered = [...groupTriggers].some((trigger) =>
        lowerText.startsWith(trigger.toLowerCase()),
      );
      const proactive =
        hasCaseInsensitive(source?.allowedChatIds, message.chatId) &&
        hasCaseInsensitive(source?.groupReplySenderIds, message.senderId);
      if (!groupMentioned && !triggered && !proactive) {
        return {
          accepted: false,
          reason: "group-not-triggered",
          retainGroupContext: true,
        };
      }
    }
  }

  return {
    accepted: true,
    text: stripMessageTrigger(message, triggerKeywords, botNames),
    ...((summonPrefix || needsSummon && mentioned) &&
      ["pad", "telegram"].includes(message.transport) ? { explicitSummon: true } : {}),
  };
}

export class WebotRuntime {
  constructor({ config, provider, store, transports, logger = console }) {
    this.config = config;
    this.provider = provider;
    this.store = store;
    this.transports = transports;
    this.logger = logger;
    this.seen = new Map();
    this.queues = new Map();
  }

  dedupeKey(message) {
    return `${message.transport}:${message.sourceId || ""}:${message.chatId}:${message.messageId}`;
  }

  duplicate(message) {
    const now = Date.now();
    const key = this.dedupeKey(message);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    if (this.seen.size > 5000) {
      for (const [candidate, at] of this.seen) {
        if (now - at > 6 * 60 * 60 * 1000) this.seen.delete(candidate);
      }
    }
    return false;
  }

  receive(message) {
    const key = `${message.transport}:${message.conversationId || message.chatId}`;
    const previous = this.queues.get(key) || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.process(message))
      .finally(() => {
        if (this.queues.get(key) === current) this.queues.delete(key);
      });
    this.queues.set(key, current);
    return current;
  }

  async process(message) {
    if (this.duplicate(message)) return { accepted: false, reason: "duplicate" };
    const decision = acceptedMessage(message, this.config);
    if (!decision.accepted) return decision;

    const cleanMessage = { ...message, text: decision.text || message.text };
    const chatKey = `${message.transport}:${message.conversationId || `${message.chatType}:${message.chatId}`}`;
    await this.store.append(chatKey, "user", cleanMessage.text);
    const history = await this.store.history(chatKey);
    const reply = await this.provider.reply({
      message: cleanMessage,
      history,
    });
    await this.store.append(chatKey, "assistant", reply);

    const transport = this.transports[message.transport];
    if (!transport) {
      throw new Error(`transport is not configured: ${message.transport}`);
    }
    const result = await transport.send(cleanMessage, reply);
    this.logger.info("message handled", {
      transport: message.transport,
      chatType: message.chatType,
      chatId: message.chatId,
      dryRun: Boolean(result.dryRun),
    });
    return { accepted: true, reply, outbound: result };
  }
}
