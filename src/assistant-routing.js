function nonEmpty(value) {
  return String(value || "").trim();
}

export function isSelfConversation(message) {
  return Boolean(
    message?.chatType === "private" &&
      message.selfConversation === true,
  );
}

export function assistantConfigForMessage(config = {}, message = {}, chat = {}) {
  const self = isSelfConversation(message);
  const chatModel = (chat.mode || config.mode) === "codex" ? chat.model : undefined;
  return {
    ...config,
    codexModel: nonEmpty(chatModel) || nonEmpty(
      self ? config.selfCodexModel : config.otherCodexModel,
    ) || nonEmpty(config.codexModel),
    reasoningEffort: nonEmpty(
      self ? config.selfReasoningEffort : config.otherReasoningEffort,
    ) || nonEmpty(config.reasoningEffort),
  };
}
