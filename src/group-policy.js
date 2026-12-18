// Group-specific behavior is installation configuration, never message metadata.
export const TRIGGER_MODES = ["all", "mention", "keyword"];
export const PORTAL_TRIGGER_MODES = ["default", "all", "summon", "allowlist"];

export function groupTriggerMode(policy) {
  return policy?.triggerMode || (policy?.listenAll ? "all" : "");
}

export function normalizeGroupPolicies(value = {}) {
  return Object.fromEntries(Object.entries(value || {}).map(([chatId, policy]) => [
    chatId,
    {
      listenAll: policy.listenAll === true,
      ...(TRIGGER_MODES.includes(policy.triggerMode) ? { triggerMode: policy.triggerMode } : {}),
      ...(Array.isArray(policy.triggerKeywords) && policy.triggerKeywords.length
        ? { triggerKeywords: policy.triggerKeywords.map((keyword) => String(keyword).trim()).filter(Boolean) }
        : {}),
      ignoredSenderIds: Array.isArray(policy.ignoredSenderIds) ? policy.ignoredSenderIds : [],
      mentionOnlySenderIds: Array.isArray(policy.mentionOnlySenderIds) ? policy.mentionOnlySenderIds : [],
      batchWindowMs: Math.min(60_000, Math.max(0, Number(policy.batchWindowMs ?? 10_000) || 0)),
      workerDelayMs: Math.min(120_000, Math.max(0, Number(policy.workerDelayMs) || 0)),
      humanReplySenderIds: Array.isArray(policy.humanReplySenderIds) ? policy.humanReplySenderIds : [],
      intermediateRecipientId: String(policy.intermediateRecipientId || "").trim(),
      ignoreAcknowledgements: policy.ignoreAcknowledgements === true,
      supportInstructions: String(policy.supportInstructions || "").trim(),
    },
  ]));
}

export function groupPolicyForMessage(config, message) {
  if (message?.transport !== "pad" || message.chatType !== "group") return null;
  const source = config?.pad?.sources?.find((item) => item.id === message.sourceId);
  if (!source || source.enabled === false) return null;
  return source.groupPolicies?.[message.chatId] || null;
}

export function groupBatchWindowMs(config, message) {
  if (message?.transport !== "pad" || message.chatType !== "group") return 0;
  return groupPolicyForMessage(config, message)?.batchWindowMs ?? 10_000;
}

export function isAcknowledgement(text) {
  return /^(?:好的|好哒|好滴|好嘞|好|嗯嗯|嗯|哦哦|哦|噢|收到|明白了|明白|了解了|了解|知道了|谢谢你|谢谢|感谢|多谢|辛苦了|ok|okay|thanks|thank you)[\s。.!！,，~～👍🙏]*$/iu.test(String(text || "").trim());
}
