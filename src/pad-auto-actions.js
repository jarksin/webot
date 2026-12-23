import crypto from "node:crypto";

function confirmedActionData(response) {
  const body = response?.result;
  const data = body?.Data ?? body;
  if (response?.ok !== true || response.dryRun || !body ||
      body.Success === false || (body.Code != null && Number(body.Code) !== 0) ||
      data?.ok !== true) {
    throw new Error("Gateway did not confirm successful execution");
  }
  return data;
}

// Account policy authorizes these two operations independently of chat triggers.
// Claim before sending: uncertain outcomes must never be retried on WS replay.
export async function handlePadAutoAction(message, { config, caseStore, transport, logger, generateReply, chatSettings = null }) {
  if (message.transport !== "pad" || message.protocol === "qw_pad" ||
      message.direction !== "incoming" || !config.channels.has("pad")) return null;
  const source = config.pad.sources.find((item) => item.id === message.sourceId);
  const sender = message.messageType === 37
    ? message.friendRequest?.from_user_name || message.senderId : message.senderId;
  const lists = chatSettings?.globalLists;
  if (!source?.enabled || source.blockedSenderIds.has(sender) || source.blockedChatIds.has(message.chatId) ||
      chatSettings?.listStatus === "blocked" || lists?.blockedSenderIds?.includes(sender) ||
      lists?.blockedChatIds?.includes(message.chatId)) return null;
  const friend = message.messageType === 37 && source.autoAcceptFriends;
  const autoReceiveRedPackets = typeof chatSettings?.autoReceiveRedPackets === "boolean"
    ? chatSettings.autoReceiveRedPackets
    : source.autoReceiveRedPackets;
  const packet = source.protocol === "gw" && message.messageType === 49 && autoReceiveRedPackets &&
    Number(message.app?.red_packet?.app_message_type) === 2001;
  if (!friend && !packet) return null;
  const operation = friend ? "accept_friend" : "receive_red_packet";
  const result = (status) => ({ accepted: false, reason: `auto_${operation}:${status}` });
  if (config.outboundMode !== "live") return result("dry_run");
  const identity = friend
    ? message.friendRequest?.friend_request_id
    : message.app.red_packet.send_id || message.app.red_packet.pay_message_id || message.messageId;
  const hash = crypto.createHash("sha256")
    .update(JSON.stringify([source.id, operation, identity || message.messageId])).digest("hex");
  const key = `pad_auto_action:${hash}`;
  if (caseStore.runtimeSetting(key, "")) return result("already_attempted");
  const record = (status, error = "", replyStatus = "") => caseStore.setRuntimeSetting(key,
    JSON.stringify({ sourceId: source.id, messageId: message.messageId, operation, status, error, replyStatus, at: Date.now() }));
  record("attempting");
  try {
    if (friend) {
      if (!identity || message.friendRequest.accept_ready !== true || !message.friendRequest.from_user_name) {
        record("missing_request_context");
        return result("missing_request_context");
      }
      const response = await transport.request("/v1/contacts/accept-request", {
        confirm: true, request_id: `webot-friend-${hash}`,
        friend_request_id: identity,
      }, message);
      const accepted = confirmedActionData(response);
      if (accepted.status !== "accepted" || accepted.friend_request_id !== identity) {
        throw new Error("Gateway did not confirm this friend request was accepted");
      }
    } else {
      if (!message.rawContent) {
        record("missing_packet_xml");
        return result("missing_packet_xml");
      }
      const response = await transport.request("/v1/payments/receive-red-packet", {
        confirm: true, request_id: `webot-receive-${hash}`, Xml: message.rawContent,
      }, message);
      const received = confirmedActionData(response);
      if (!received?.sendUserName || !received?.timingIdentifier) {
        throw new Error("Missing red-packet open context");
      }
      const opened = await transport.request("/v1/payments/open-red-packet", {
        confirm: true, request_id: `webot-open-${hash}`, Xml: message.rawContent,
        SendUserName: received.sendUserName, TimingIdentifier: received.timingIdentifier,
      }, message);
      confirmedActionData(opened);
    }
    record("succeeded");
    logger.info("pad automatic action completed", { sourceId: source.id, operation, messageId: message.messageId });
    record("succeeded", "", "attempting");
    try {
      const replyMessage = friend ? {
        ...message, chatType: "private", chatId: sender, replyTarget: sender,
        senderId: sender, senderName: message.friendRequest.display_name || message.senderName,
      } : message;
      const replyText = await generateReply(replyMessage, operation, hash);
      if (!replyText) {
        record("succeeded", "", "suppressed");
        return result("succeeded_reply_suppressed");
      }
      await transport.send(replyMessage, replyText, { automatic: true });
      record("succeeded", "", "succeeded");
    } catch (error) {
      record("succeeded", String(error.message || error).slice(0, 500), "failed_or_uncertain");
      logger.error("pad automatic action succeeded but reply failed; inspect gateway before retrying", {
        sourceId: source.id, operation, messageId: message.messageId,
      });
      return result("succeeded_reply_failed_or_uncertain");
    }
    return result("succeeded");
  } catch (error) {
    record("failed_or_uncertain", String(error.message || error).slice(0, 500));
    logger.error("pad automatic action failed; inspect gateway operation record before retrying", {
      sourceId: source.id, operation, messageId: message.messageId,
    });
    return result("failed_or_uncertain");
  }
}
