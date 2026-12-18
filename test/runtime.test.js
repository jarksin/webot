import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { loadConfig } from "../src/config.js";
import { acceptedMessage, WebotRuntime } from "../src/runtime.js";
import { requesterAccess } from "../src/security.js";
import { SessionStore } from "../src/session-store.js";
import { normalizePadEnvelope } from "../src/normalize.js";

function config(overrides = {}) {
  return loadConfig({
    WEBOT_SELF_WXID: "wxid_bot",
    WEBOT_BOT_NAMES: "Webot",
    WEBOT_GROUP_TRIGGERS: "webot",
    ...overrides,
  });
}

test("grants owner access only by stable sender id", () => {
  const owners = new Set(["owner_wxid", "wxid_small"]);
  assert.equal(
    requesterAccess({ senderId: "owner_wxid", senderName: "Owner" }, owners),
    "owner",
  );
  assert.equal(
    requesterAccess({ senderId: "wxid_other", senderName: "Owner" }, owners),
    "public",
  );
  assert.equal(
    requesterAccess({ senderId: "WXID_SMALL", senderName: "其他昵称" }, owners),
    "owner",
  );
});

test("requires a trigger in group chats", () => {
  const base = {
    transport: "hook",
    messageId: "1",
    chatType: "group",
    chatId: "room",
    senderId: "peer",
    selfId: "wxid_bot",
    text: "hello",
    mentions: [],
  };
  assert.deepEqual(acceptedMessage(base, config()), {
    accepted: false,
    reason: "group-not-triggered",
    retainGroupContext: true,
  });
  assert.equal(
    acceptedMessage({ ...base, text: "webot hello" }, config()).text,
    "hello",
  );
  assert.equal(
    acceptedMessage({ ...base, mentions: ["wxid_bot"] }, config()).accepted,
    true,
  );
});

test("native Pad self-mentions strip group aliases without guessing other mentions", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [{
      id: "small", selfId: "wxid_bot", allowedChatIds: ["room@chatroom"],
      botNames: ["Webot"], triggerKeywords: ["webot"],
    }] },
  });
  const message = {
    transport: "pad", sourceId: "small", chatType: "group",
    chatId: "room@chatroom", senderId: "owner", selfId: "wxid_bot",
    direction: "incoming", mentions: ["wxid_bot"],
    text: "@group alias\u2005/clear",
  };
  for (const text of [
    "@group alias\u2005/clear", "@\u5c0f\u53f7\u2005/clear",
    "@another alias\u2005/status", "@group alias\u2005hello",
  ]) {
    assert.equal(
      acceptedMessage({ ...message, text }, sourceConfig).text,
      text.slice(text.indexOf("\u2005") + 1),
    );
  }
  for (const text of [
    "@group alias /clear", "@group alias\n/clear",
    "ask @group alias\u2005/clear",
  ]) {
    assert.equal(acceptedMessage({ ...message, text }, sourceConfig).text, text);
  }
  const foreign = { ...message, mentions: ["wxid_other"] };
  assert.equal(acceptedMessage(foreign, sourceConfig).accepted, false);
  const ambiguous = { ...message, mentions: ["wxid_other", "wxid_bot"] };
  assert.equal(acceptedMessage(ambiguous, sourceConfig).text, ambiguous.text);
  const privateMessage = {
    ...message, chatType: "private", chatId: "owner",
  };
  sourceConfig.pad.sources[0].allowedSenderIds.add("owner");
  assert.equal(acceptedMessage(privateMessage, sourceConfig).text, message.text);
  sourceConfig.pad.sources[0].keywordOnly = true;
  assert.equal(acceptedMessage(message, sourceConfig).reason, "group-not-triggered");
});

test("Pad group mentions can trigger outside the allowlist without widening private or unmentioned access", () => {
  const c = loadConfig({}, { pad: { sources: [{
    id: "small", selfId: "bot", allowedChatIds: ["known"],
    groupMentionAnywhere: true, botNames: ["Webot"],
    blockedChatIds: ["blocked"], blockedSenderIds: ["blocked-user"],
  }, { id: "other", selfId: "other-bot", allowedChatIds: [] }] } });
  const message = { transport: "pad", sourceId: "small", selfId: "bot",
    senderId: "user", chatType: "group", chatId: "new-room", mentions: ["bot"],
    text: "@群昵称\u2005帮忙看下", direction: "incoming" };
  assert.equal(acceptedMessage(message, c).accepted, true);
  assert.equal(acceptedMessage({ ...message, mentions: [], text: "@Webot 帮忙看下" }, c).accepted, true);
  assert.equal(acceptedMessage({ ...message, mentions: [], text: "普通消息" }, c).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({ ...message, mentions: [], text: "普通消息" }, c).accepted, false);
  assert.equal(acceptedMessage({ ...message, mentions: [], text: "普通消息" }, c).retainGroupContext, true);
  assert.equal(acceptedMessage({ ...message, mentions: ["someone-else"] }, c).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({ ...message, chatId: "blocked" }, c).reason, "chat-blocked");
  assert.equal(acceptedMessage({ ...message, senderId: "blocked-user" }, c).reason, "sender-blocked");
  assert.equal(acceptedMessage({ ...message, chatType: "private", chatId: "user", mentions: [], text: "普通消息" }, c).reason, "sender-not-allowed");
  assert.equal(acceptedMessage({ ...message, sourceId: "other", selfId: "other-bot", mentions: ["other-bot"] }, c).reason, "chat-not-allowed");
  for (const denied of [
    { ...message, chatId: "blocked" },
    { ...message, senderId: "blocked-user" },
    { ...message, chatType: "private", chatId: "user", mentions: [], text: "普通消息" },
    { ...message, sourceId: "other", selfId: "other-bot", mentions: ["other-bot"] },
  ]) {
    assert.notEqual(acceptedMessage(denied, c).retainGroupContext, true);
  }
  c.pad.sources[0].keywordOnly = true;
  assert.equal(acceptedMessage(message, c).reason, "group-not-triggered");
});

test("keyword-only Pad sources require both the allowlist and an explicit summon", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [{
      id: "main",
      selfId: "wxid_bot",
      enabled: true,
      allowSelf: true,
      keywordOnly: true,
      ignoreAllowlist: false,
      allowedChatIds: ["allowed@chatroom"],
      allowedSenderIds: ["wxid_friend"],
      blockedSenderIds: ["wxid_blocked"],
      triggerKeywords: ["webot"],
      botNames: ["Webot", "helper"],
    }] },
  });
  const message = {
    transport: "pad",
    sourceId: "main",
    chatType: "private",
    chatId: "wxid_friend",
    senderId: "wxid_friend",
    selfId: "wxid_bot",
    direction: "incoming",
    text: "webot hello",
    mentions: [],
  };
  assert.equal(acceptedMessage(message, sourceConfig).text, "hello");
  assert.equal(acceptedMessage({ ...message, text: "@Webot hello" }, sourceConfig).text, "hello");
  assert.equal(acceptedMessage({ ...message, text: "@webot你好" }, sourceConfig).text, "你好");
  for (const text of ["hello", "helper hello", "webotany hello", "@webotany hello", "ask @webot hello"]) {
    assert.equal(acceptedMessage({ ...message, text }, sourceConfig).reason, "private-not-triggered");
  }
  for (const text of ["webot hello", "@Webot hello", "@webot你好"]) {
    assert.equal(acceptedMessage({
      ...message, chatId: "wxid_stranger", senderId: "wxid_stranger", text,
    }, sourceConfig).reason, "sender-not-allowed");
  }
  const group = { ...message, chatType: "group", chatId: "allowed@chatroom" };
  assert.equal(acceptedMessage(group, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({ ...group, text: "@webot hello" }, sourceConfig).text, "hello");
  assert.equal(acceptedMessage({
    ...group, text: "hello", mentions: ["wxid_bot"],
  }, sourceConfig).reason, "group-not-triggered");
  assert.equal(acceptedMessage({
    ...group, chatId: "other@chatroom", mentions: ["wxid_bot"],
  }, sourceConfig).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({
    ...message, senderId: "wxid_blocked",
  }, sourceConfig).reason, "sender-blocked");
  const self = {
    ...message, chatId: "wxid_bot", senderId: "wxid_bot",
    selfConversation: true, exactSelfChat: true, direction: "outgoing",
  };
  assert.equal(acceptedMessage(self, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({
    ...self, text: "hello",
  }, sourceConfig).reason, "private-not-triggered");
  assert.equal(acceptedMessage({
    ...self, text: "【AI】webot hello",
  }, sourceConfig).reason, "assistant-echo");
  assert.equal(acceptedMessage({
    ...message, senderId: "wxid_bot", direction: "outgoing", chatId: "wxid_stranger",
  }, sourceConfig).reason, "sender-not-allowed");
  sourceConfig.pad.sources[0].enabled = false;
  assert.equal(acceptedMessage(message, sourceConfig).reason, "source-disabled");
});

test("unprefixed Pad self chats are opt-in without relaxing other chat policies", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [{
      id: "main",
      selfId: "wxid_bot",
      enabled: true,
      allowSelf: true,
      selfChatWithoutPrefix: true,
      keywordOnly: true,
      allowedChatIds: ["allowed@chatroom"],
      allowedSenderIds: ["wxid_friend"],
      selfChatPeers: ["wxid_peer"],
      acceptSelfChatPeerMessages: true,
      triggerKeywords: ["webot"],
    }] },
  });
  const source = sourceConfig.pad.sources[0];
  const self = {
    transport: "pad",
    sourceId: "main",
    chatType: "private",
    chatId: "wxid_bot",
    senderId: "wxid_bot",
    selfId: "wxid_bot",
    direction: "outgoing",
    selfConversation: true,
    exactSelfChat: true,
    text: "hello",
    mentions: [],
  };
  assert.deepEqual(acceptedMessage(self, sourceConfig), {
    accepted: true,
    text: "hello",
  });
  assert.equal(acceptedMessage({ ...self, direction: "incoming" }, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({ ...self, text: "webot hello" }, sourceConfig).text, "hello");
  for (const text of ["【AI】hello", "【AI 1/2】hello"]) {
    assert.equal(acceptedMessage({ ...self, text }, sourceConfig).reason, "assistant-echo");
  }
  const privateMessage = {
    ...self,
    chatId: "wxid_friend",
    senderId: "wxid_friend",
    direction: "incoming",
    selfConversation: false,
    exactSelfChat: false,
  };
  const group = { ...privateMessage, chatType: "group", chatId: "allowed@chatroom" };
  const peer = {
    ...privateMessage,
    chatId: "wxid_peer",
    senderId: "wxid_peer",
    selfPeer: true,
    selfConversation: true,
  };
  for (const message of [privateMessage, group, peer]) {
    assert.equal(acceptedMessage(message, sourceConfig).accepted, false);
    assert.equal(acceptedMessage({ ...message, text: "webot hello" }, sourceConfig).text, "hello");
  }
  assert.equal(acceptedMessage({
    ...privateMessage, senderId: "wxid_bot", direction: "outgoing",
  }, sourceConfig).reason, "pad-outgoing");
  assert.equal(acceptedMessage({
    ...privateMessage, senderId: "wxid_stranger", chatId: "wxid_stranger", text: "webot hello",
  }, sourceConfig).reason, "sender-not-allowed");
  assert.equal(acceptedMessage({
    ...group, chatId: "other@chatroom", text: "webot hello",
  }, sourceConfig).reason, "chat-not-allowed");
  source.ignoreAllowlist = true;
  for (const message of [privateMessage, group]) {
    assert.equal(acceptedMessage(message, sourceConfig).accepted, false);
  }
  source.blockedSenderIds.add("wxid_bot");
  assert.equal(acceptedMessage(self, sourceConfig).reason, "sender-blocked");
  source.blockedSenderIds.clear();
  source.blockedChatIds.add("wxid_bot");
  assert.equal(acceptedMessage(self, sourceConfig).reason, "chat-blocked");
  source.blockedChatIds.clear();
  source.allowSelf = false;
  assert.equal(acceptedMessage(self, sourceConfig).reason, "self");
  source.allowSelf = true;
  source.enabled = false;
  assert.equal(acceptedMessage(self, sourceConfig).reason, "source-disabled");
  source.enabled = true;
  source.selfChatWithoutPrefix = false;
  assert.equal(acceptedMessage(self, sourceConfig).reason, "private-not-triggered");
});

test("keyword-only Pad sources can summon without an allowlist while retaining blocks", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [{
      id: "main",
      selfId: "wxid_bot",
      enabled: true,
      allowSelf: true,
      keywordOnly: true,
      ignoreAllowlist: true,
      allowedChatIds: [],
      allowedSenderIds: [],
      blockedChatIds: ["blocked@chatroom", "wxid_blocked_chat"],
      blockedSenderIds: ["wxid_blocked_sender"],
      triggerKeywords: ["webot"],
      botNames: ["Webot"],
    }] },
  });
  const incoming = {
    transport: "pad", sourceId: "main", chatType: "private",
    chatId: "wxid_stranger", senderId: "wxid_stranger", selfId: "wxid_bot",
    direction: "incoming", text: "@webot hello", mentions: [],
  };
  const outgoing = { ...incoming, senderId: "wxid_bot", direction: "outgoing" };
  const group = { ...incoming, chatType: "group", chatId: "new@chatroom" };
  for (const message of [incoming, outgoing, group]) {
    assert.equal(acceptedMessage(message, sourceConfig).text, "hello");
    assert.equal(acceptedMessage({ ...message, text: "webot hello" }, sourceConfig).text, "hello");
    assert.equal(acceptedMessage({ ...message, text: "hello" }, sourceConfig).accepted, false);
    assert.equal(acceptedMessage({ ...message, text: "@webotany hello" }, sourceConfig).accepted, false);
    assert.equal(acceptedMessage({ ...message, text: "ask @webot hello" }, sourceConfig).accepted, false);
  }
  assert.equal(acceptedMessage({
    ...incoming, chatId: "wxid_blocked_chat",
  }, sourceConfig).reason, "chat-blocked");
  assert.equal(acceptedMessage({
    ...incoming, senderId: "wxid_blocked_sender",
  }, sourceConfig).reason, "sender-blocked");
  assert.equal(acceptedMessage({
    ...group, chatId: "blocked@chatroom",
  }, sourceConfig).reason, "chat-blocked");
  assert.equal(acceptedMessage({
    ...incoming, senderId: "gh_official", chatId: "gh_official",
  }, sourceConfig).reason, "official-account");
});

test("strict private allowlists preserve one peer conversation without keyword bypass", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [{
      id: "small",
      selfId: "wxid_small",
      enabled: true,
      allowSelf: false,
      allowlistOnly: true,
      allowedSenderIds: ["wxid_owner"],
      selfChatPeers: ["wxid_owner"],
      acceptSelfChatPeerMessages: true,
      triggerKeywords: ["webot"],
      botNames: ["Webot"],
    }] },
  });
  const message = {
    transport: "pad", sourceId: "small", chatType: "private",
    chatId: "wxid_owner", senderId: "wxid_owner", selfId: "wxid_small",
    direction: "incoming", selfPeer: true, text: "hello", mentions: [],
  };
  assert.equal(acceptedMessage(message, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({
    ...message, selfPeer: false, chatId: "wxid_stranger",
    senderId: "wxid_stranger", text: "webot hello",
  }, sourceConfig).reason, "sender-not-allowed");
  assert.equal(acceptedMessage({
    ...message, chatId: "room@chatroom", chatType: "group", text: "webot hello",
    selfPeer: false, mentions: ["wxid_small"],
  }, sourceConfig).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({
    ...message, senderId: "wxid_small", direction: "outgoing",
  }, sourceConfig).reason, "self-peer-outgoing");
});

test("owner Pad group summons allow only explicit source-account commands", () => {
  const sourceConfig = loadConfig({}, {
    policy: { ownerSenderIds: ["wxid_owner", "wxid_other_owner"] },
    pad: { sources: [{
      id: "main",
      selfId: "wxid_owner",
      allowSelf: true,
      keywordOnly: true,
      allowedChatIds: ["allowed@chatroom"],
      blockedChatIds: ["blocked@chatroom"],
      triggerKeywords: ["webot"],
      botNames: ["Webot", "helper"],
    }] },
  });
  const source = sourceConfig.pad.sources[0];
  const message = {
    transport: "pad", sourceId: "main", chatType: "group",
    chatId: "allowed@chatroom", senderId: "wxid_owner", selfId: "wxid_owner",
    direction: "outgoing", text: "@webot hello", mentions: [],
  };
  for (const text of ["@webot hello", "webot hello", "@Webot\u2005hello"]) {
    assert.deepEqual(acceptedMessage({ ...message, text }, sourceConfig), {
      accepted: true, explicitSummon: true, text: "hello",
    });
  }
  assert.equal(requesterAccess(message, sourceConfig.policy.ownerSenderIds), "owner");
  assert.equal(acceptedMessage({
    ...message, senderId: "WXID_OWNER",
  }, sourceConfig).accepted, true);
  for (const text of [
    "hello", "ask @webot hello", "@webotany hello",
    "【AI】@webot hello", "【AI 1/2】webot hello",
    "[引用回复] hello\n引用：@webot hello",
  ]) {
    assert.equal(acceptedMessage({
      ...message, text, mentions: ["wxid_owner"],
    }, sourceConfig).reason, "pad-outgoing");
  }
  assert.equal(acceptedMessage({
    ...message, text: "@helper hello",
  }, sourceConfig).reason, "group-not-triggered");
  for (const senderId of ["wxid_stranger", "wxid_other_owner"]) {
    assert.equal(acceptedMessage({
      ...message, senderId, senderName: "Owner",
    }, sourceConfig).reason, "pad-outgoing");
  }
  assert.equal(acceptedMessage({
    ...message, chatId: "other@chatroom",
  }, sourceConfig).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({
    ...message, chatId: "BLOCKED@chatroom",
  }, sourceConfig).reason, "chat-blocked");
  source.ignoreAllowlist = true;
  assert.equal(acceptedMessage({
    ...message, chatId: "other@chatroom",
  }, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({
    ...message, chatId: "blocked@chatroom",
  }, sourceConfig).reason, "chat-blocked");
  source.blockedSenderIds.add("wxid_owner");
  assert.equal(acceptedMessage(message, sourceConfig).reason, "sender-blocked");
  source.blockedSenderIds.clear();
  sourceConfig.policy.blockedSenderIds.add("wxid_owner");
  assert.equal(acceptedMessage(message, sourceConfig).reason, "blocked");
  sourceConfig.policy.blockedSenderIds.clear();
  source.allowSelf = false;
  assert.equal(acceptedMessage(message, sourceConfig).reason, "pad-outgoing");
  source.allowSelf = true;
  source.enabled = false;
  assert.equal(acceptedMessage(message, sourceConfig).reason, "source-disabled");
  source.enabled = true;
  sourceConfig.policy.ownerSenderIds.clear();
  assert.equal(acceptedMessage(message, sourceConfig).reason, "pad-outgoing");
  source.keywordOnly = false;
  sourceConfig.policy.ownerSenderIds.add("wxid_owner");
  assert.equal(acceptedMessage({
    ...message, text: "@helper hello",
  }, sourceConfig).text, "hello");
});

test("explicit owner group summons bypass only self-echo filtering and inspect the quote title, not its body", () => {
  const c = loadConfig({}, {
    policy: { ownerSenderIds: ["owner", "other-owner"] },
    pad: { sources: [{
      id: "small", selfId: "owner", allowSelf: true, keywordOnly: true,
      allowedChatIds: ["room"], blockedChatIds: ["blocked-room"],
      triggerKeywords: ["webot"], botNames: ["Webot"],
      groupPolicies: { room: { ignoredSenderIds: ["owner", "ignored-user"] } },
    }] },
  });
  const message = {
    transport: "pad", sourceId: "small", selfId: "owner", senderId: "owner",
    direction: "outgoing", chatType: "group", chatId: "room", mentions: [],
    text: "@webot 看看",
  };
  assert.equal(acceptedMessage(message, c).accepted, true);
  const quote = {
    ...message,
    text: "[引用回复] @webot 看看\n引用：原问题",
    reference: { messageId: "original-question", text: "原问题" },
  };
  for (const input of [quote, { ...quote, app: { title: "@webot 看看" } }]) {
    assert.deepEqual(acceptedMessage(input, c), {
      accepted: true, explicitSummon: true, text: "[引用回复] 看看\n引用：原问题",
    });
  }
  for (const input of [
    { ...message, text: "普通聊天" },
    { ...message, text: "【AI】@webot 回复" },
    { ...quote, text: "[引用回复] 普通回复\n引用：@webot 看看" },
    { ...message, senderId: "ignored-user", senderName: "Owner" },
    { ...message, senderId: "owner", direction: "incoming" },
  ]) {
    assert.equal(acceptedMessage(input, c).reason, "group-sender-ignored");
  }
  assert.equal(acceptedMessage({ ...message, senderId: "other-owner" }, c).reason, "pad-outgoing");
  assert.equal(acceptedMessage({ ...message, chatId: "other-room" }, c).reason, "chat-not-allowed");
  assert.equal(acceptedMessage({ ...message, chatId: "blocked-room" }, c).reason, "chat-blocked");
  c.pad.sources[0].blockedSenderIds.add("owner");
  assert.equal(acceptedMessage(message, c).reason, "sender-blocked");
  c.pad.sources[0].blockedSenderIds.clear();
  c.pad.sources[0].allowSelf = false;
  assert.equal(acceptedMessage(message, c).reason, "group-sender-ignored");
});

test("isolated peer ingress does not trigger the primary account or echo its own reply", () => {
  const sourceConfig = loadConfig({}, {
    pad: { sources: [
      {
        id: "main", selfId: "wxid_owner", allowSelf: true, keywordOnly: true,
        triggerKeywords: ["webot"], blockedChatIds: ["wxid_small"],
        blockedSenderIds: ["wxid_small"],
      },
      {
        id: "small", selfId: "wxid_small", allowlistOnly: true, allowSelf: false,
        selfChatPeers: ["wxid_owner"], acceptSelfChatPeerMessages: true,
        allowedSenderIds: ["wxid_owner"],
      },
    ] },
  });
  const normalize = (sourceId, from, to, text) => normalizePadEnvelope({
    Data: { messages: [{
      NewMsgId: "isolated-pair", MsgType: 1,
      FromUserName: from, ToUserName: to, Content: text,
    }] },
  }, sourceConfig.pad.sources.find((source) => source.id === sourceId))[0];
  assert.equal(acceptedMessage(
    normalize("small", "wxid_owner", "wxid_small", "hello"),
    sourceConfig,
  ).accepted, true);
  assert.equal(acceptedMessage(
    normalize("small", "wxid_small", "wxid_owner", "reply"),
    sourceConfig,
  ).reason, "self-peer-outgoing");
  assert.equal(acceptedMessage(
    normalize("main", "wxid_small", "wxid_owner", "webot reply"),
    sourceConfig,
  ).reason, "chat-blocked");
  assert.equal(acceptedMessage(
    normalize("main", "wxid_owner", "wxid_small", "webot hello"),
    sourceConfig,
  ).reason, "chat-blocked");
  assert.equal(acceptedMessage(
    normalize("small", "wxid_stranger", "wxid_small", "webot hello"),
    sourceConfig,
  ).reason, "sender-not-allowed");
});

test("drops empty assistant envelopes before they can trigger a case", () => {
  const message = {
    transport: "hook",
    messageId: "empty-envelope",
    chatType: "group",
    chatId: "room",
    senderId: "peer",
    selfId: "wxid_bot",
    text: '{"reply_text":"","attachments":[]}',
    mentions: ["wxid_bot"],
  };
  assert.deepEqual(acceptedMessage(message, config()), {
    accepted: false,
    reason: "empty-assistant-payload",
  });
});

test("serializes, persists, deduplicates, and dry-runs replies", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-test-"));
  const sent = [];
  const runtime = new WebotRuntime({
    config: config(),
    provider: {
      async reply({ message }) {
        return `reply:${message.text}`;
      },
    },
    store: new SessionStore(directory, 4),
    transports: {
      hook: {
        async send(message, text) {
          sent.push({ message, text });
          return { ok: true, dryRun: true };
        },
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  const message = {
    transport: "hook",
    messageId: "42",
    timestamp: Date.now(),
    chatType: "private",
    chatId: "peer",
    senderId: "peer",
    selfId: "wxid_bot",
    text: "hello",
    mentions: [],
  };

  const first = await runtime.receive(message);
  const second = await runtime.receive(message);
  assert.equal(first.accepted, true);
  assert.equal(second.reason, "duplicate");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "reply:hello");

  const files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const stored = JSON.parse(
    await fs.readFile(path.join(directory, files[0]), "utf8"),
  );
  assert.deepEqual(
    stored.history.map(({ role, content }) => ({ role, content })),
    [
      { role: "user", content: "hello" },
      { role: "assistant", content: "reply:hello" },
    ],
  );
});

test("applies source-scoped self, group, and nickname policies", () => {
  const sourceConfig = config();
  sourceConfig.pad.sources = [{
    id: "small",
    selfId: "wxid_small",
    allowSelf: false,
    selfChatPeers: new Set(["owner_wxid"]),
    acceptSelfChatPeerMessages: true,
    allowedChatIds: new Set(["family@chatroom"]),
    allowedSenderIds: new Set(),
    privateNicknameAllowlist: new Set(["家人"]),
    strictPolicy: true,
  }];
  const base = {
    transport: "pad",
    sourceId: "small",
    messageId: "1",
    chatType: "private",
    chatId: "owner_wxid",
    senderId: "owner_wxid",
    senderName: "Owner",
    selfId: "wxid_small",
    text: "继续",
    mentions: [],
    selfConversation: true,
    selfPeer: true,
    direction: "incoming",
  };

  assert.equal(acceptedMessage(base, sourceConfig).accepted, true);
  assert.equal(
    acceptedMessage({ ...base, direction: "outgoing" }, sourceConfig).reason,
    "self-peer-outgoing",
  );
  assert.equal(
    acceptedMessage({
      ...base,
      selfConversation: false,
      selfPeer: false,
      senderId: "wxid_small",
      chatId: "filehelper",
      direction: "outgoing",
    }, sourceConfig).reason,
    "pad-outgoing",
  );
  assert.equal(
    acceptedMessage({
      ...base,
      chatType: "group",
      chatId: "project@chatroom",
      senderId: "wxid_small",
      selfConversation: false,
      selfPeer: false,
      text: "webot status",
      direction: "outgoing",
    }, sourceConfig).reason,
    "pad-outgoing",
  );
  sourceConfig.pad.sources[0].acceptSelfChatPeerMessages = false;
  assert.equal(
    acceptedMessage(base, sourceConfig).reason,
    "self-peer-incoming-disabled",
  );
  sourceConfig.pad.sources[0].acceptSelfChatPeerMessages = true;
  assert.equal(
    acceptedMessage({ ...base, text: "【AI】收到" }, sourceConfig).reason,
    "assistant-echo",
  );
  assert.equal(
    acceptedMessage(
      { ...base, text: "【AI 1/2】分段回声" },
      sourceConfig,
    ).reason,
    "assistant-echo",
  );
  const exactSelf = {
    ...base,
    chatId: "wxid_small",
    senderId: "wxid_small",
    selfConversation: true,
    selfPeer: false,
    exactSelfChat: true,
    direction: "outgoing",
  };
  sourceConfig.pad.sources[0].allowSelf = true;
  assert.equal(acceptedMessage(exactSelf, sourceConfig).accepted, true);
  assert.equal(
    acceptedMessage({ ...exactSelf, text: "【AI】机器人回复" }, sourceConfig)
      .reason,
    "assistant-echo",
  );
  sourceConfig.pad.sources[0].allowSelf = false;
  assert.equal(acceptedMessage({
    ...base,
    selfConversation: false,
    selfPeer: false,
    senderId: "wxid_relative",
    senderName: "家人",
    chatId: "wxid_relative",
  }, sourceConfig).accepted, true);
  assert.equal(acceptedMessage({
    ...base,
    chatType: "group",
    chatId: "other@chatroom",
    senderId: "wxid_member",
    selfConversation: false,
    selfPeer: false,
    text: "webot ping",
  }, sourceConfig).reason, "chat-not-allowed");
});

test("allowlist bypass accepts all private chats and triggered groups", () => {
  const sourceConfig = config();
  sourceConfig.pad.sources = [{
    id: "small",
    selfId: "wxid_small",
    allowSelf: false,
    selfChatPeers: new Set(),
    acceptSelfChatPeerMessages: false,
    ignoreAllowlist: true,
    allowedChatIds: new Set(),
    blockedChatIds: new Set(["blocked@chatroom"]),
    allowedSenderIds: new Set(),
    blockedSenderIds: new Set(["wxid_blocked"]),
    privateNicknameAllowlist: new Set(),
    triggerKeywords: new Set(["小水瓜"]),
    botNames: new Set(["小水瓜"]),
    strictPolicy: true,
  }];
  const privateMessage = {
    transport: "pad",
    sourceId: "small",
    messageId: "1",
    chatType: "private",
    chatId: "wxid_stranger",
    senderId: "wxid_stranger",
    senderName: "陌生人",
    selfId: "wxid_small",
    text: "你好",
    mentions: [],
    selfConversation: false,
    selfPeer: false,
    direction: "incoming",
  };
  const groupMessage = {
    ...privateMessage,
    chatType: "group",
    chatId: "new@chatroom",
    senderId: "wxid_member",
    text: "小水瓜 ping",
  };

  assert.equal(acceptedMessage(privateMessage, sourceConfig).accepted, true);
  assert.equal(acceptedMessage(groupMessage, sourceConfig).text, "ping");
  assert.equal(
    acceptedMessage(
      { ...privateMessage, senderId: "WXID_BLOCKED" },
      sourceConfig,
    ).reason,
    "sender-blocked",
  );
  assert.equal(
    acceptedMessage(
      { ...groupMessage, chatId: "BLOCKED@CHATROOM" },
      sourceConfig,
    ).reason,
    "chat-blocked",
  );
  assert.deepEqual(
    acceptedMessage(
      { ...groupMessage, text: "群聊上下文" },
      sourceConfig,
    ),
    {
      accepted: false,
      reason: "group-not-triggered",
      retainGroupContext: true,
    },
  );

  sourceConfig.policy.blockedSenderIds.add("wxid_stranger");
  assert.equal(
    acceptedMessage(privateMessage, sourceConfig).reason,
    "blocked",
  );
  assert.equal(
    acceptedMessage(
      {
        ...privateMessage,
        chatId: "gh_240fbf8b33e4",
        senderId: "gh_240fbf8b33e4",
      },
      sourceConfig,
    ).reason,
    "official-account",
  );
});

test("uses account-scoped bot names and trigger keywords", () => {
  const sourceConfig = config();
  sourceConfig.pad.sources = [{
    id: "small",
    selfId: "wxid_small",
    allowSelf: false,
    selfChatPeers: new Set(),
    acceptSelfChatPeerMessages: false,
    allowedChatIds: new Set(["family@chatroom"]),
    allowedSenderIds: new Set(),
    privateNicknameAllowlist: new Set(),
    triggerKeywords: new Set(["小助手"]),
    botNames: new Set(["阿水"]),
    strictPolicy: true,
  }];
  const base = {
    transport: "pad",
    sourceId: "small",
    messageId: "1",
    chatType: "group",
    chatId: "family@chatroom",
    senderId: "wxid_member",
    selfId: "wxid_small",
    text: "webot ping",
    mentions: [],
  };

  assert.equal(
    acceptedMessage(base, sourceConfig).reason,
    "group-not-triggered",
  );
  assert.equal(
    acceptedMessage({ ...base, text: "小助手 ping" }, sourceConfig).text,
    "ping",
  );
  assert.equal(
    acceptedMessage({ ...base, text: "@阿水 ping" }, sourceConfig).accepted,
    true,
  );
});

test("allows private bot-name prefixes without opening all private messages", () => {
  const sourceConfig = config();
  sourceConfig.pad.sources = [{
    id: "small",
    selfId: "wxid_small",
    allowSelf: false,
    selfChatPeers: new Set(),
    acceptSelfChatPeerMessages: false,
    allowedChatIds: new Set(),
    allowedSenderIds: new Set(),
    privateNicknameAllowlist: new Set(),
    triggerKeywords: new Set(["小助手"]),
    botNames: new Set(["小水瓜", "Webot"]),
    strictPolicy: true,
  }];
  const base = {
    transport: "pad",
    sourceId: "small",
    messageId: "1",
    chatType: "private",
    chatId: "wxid_stranger",
    senderId: "wxid_stranger",
    senderName: "陌生人",
    selfId: "wxid_small",
    text: "你好",
    mentions: [],
    selfConversation: false,
    selfPeer: false,
    direction: "incoming",
  };

  assert.equal(
    acceptedMessage(base, sourceConfig).reason,
    "sender-not-allowed",
  );
  assert.equal(
    acceptedMessage(
      { ...base, text: "@小水瓜 帮我查一下" },
      sourceConfig,
    ).text,
    "帮我查一下",
  );
  for (const [text, expected] of [
    ["@小水瓜帮我查一下", "帮我查一下"],
    ["@webot我也可以问问题？", "我也可以问问题？"],
  ]) {
    const message = { ...base, text };
    assert.equal(acceptedMessage(message, sourceConfig).text, expected);
    assert.equal(requesterAccess(message, sourceConfig.policy.ownerSenderIds, sourceConfig), "public");
  }
  assert.equal(
    acceptedMessage({ ...base, text: "@webotany 帮我查一下" }, sourceConfig).reason,
    "sender-not-allowed",
  );
  assert.equal(
    acceptedMessage(
      { ...base, text: "请 @小水瓜 帮我查一下" },
      sourceConfig,
    ).reason,
    "sender-not-allowed",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        senderId: "wxid_small",
        direction: "outgoing",
        text: "@小水瓜 介绍一下自己",
      },
      sourceConfig,
    ).text,
    "介绍一下自己",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        senderId: "wxid_small",
        direction: "outgoing",
        text: "介绍一下自己",
      },
      sourceConfig,
    ).reason,
    "pad-outgoing",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        chatType: "group",
        chatId: "test@chatroom",
        senderId: "wxid_small",
        direction: "outgoing",
        text: "@小水瓜 介绍一下自己",
      },
      sourceConfig,
    ).reason,
    "pad-outgoing",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        senderId: "wxid_small",
        direction: "outgoing",
        text: "[引用回复] @小水瓜 看下引用内容\n引用：上一条回复",
        app: {
          title: "@小水瓜 看下引用内容",
          reference: { content: "上一条回复" },
        },
      },
      sourceConfig,
    ).text,
    "[引用回复] 看下引用内容\n引用：上一条回复",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        senderId: "wxid_small",
        direction: "outgoing",
        text: "[引用回复] 普通回复\n引用：@小水瓜 旧消息",
        app: {
          title: "普通回复",
          reference: { content: "@小水瓜 旧消息" },
        },
      },
      sourceConfig,
    ).reason,
    "pad-outgoing",
  );
  assert.equal(
    acceptedMessage(
      {
        ...base,
        senderId: "wxid_small",
        direction: "outgoing",
        text: "小助手 检查状态",
      },
      sourceConfig,
    ).text,
    "检查状态",
  );
});

test("proactive group replies require both explicit room and sender opt-in", () => {
  const cfg = loadConfig({}, { pad: { sources: [{
    id: "support", selfId: "bot", allowedChatIds: ["support@chatroom"],
    groupReplySenderIds: ["customer"], groupHandoffSenderIds: ["bot"],
  }] } });
  const msg = { transport: "pad", sourceId: "support", selfId: "bot",
    chatType: "group", chatId: "support@chatroom", senderId: "customer",
    text: "How do I download this file?", direction: "incoming", mentions: [] };
  assert.equal(acceptedMessage(msg, cfg).accepted, true);
  assert.equal(acceptedMessage({ ...msg, senderId: "other" }, cfg).accepted, false);
  assert.equal(acceptedMessage({ ...msg, chatId: "other@chatroom" }, cfg).accepted, false);
  cfg.pad.sources[0].ignoreAllowlist = true;
  assert.equal(acceptedMessage({ ...msg, chatId: "other@chatroom" }, cfg).accepted, false);
  assert.equal(acceptedMessage({ ...msg, chatType: "private", chatId: "customer" },
    loadConfig({}, { pad: { sources: [{ id: "support", selfId: "bot",
      groupReplySenderIds: ["customer"], allowlistOnly: true }] } })).accepted, false);
  const own = acceptedMessage({ ...msg, senderId: "bot", direction: "outgoing" }, cfg);
  assert.equal(own.accepted, false);
  assert.equal(own.retainGroupContext, true);
});

test("Portal triggers merge lists, enforce blocks and keep whitelists distinct from summoning", () => {
  const cfg = loadConfig({}, {
    pad: { sources: [{ id: "main", selfId: "bot", botNames: ["助手"], triggerKeywords: ["客服"],
      blockedSenderIds: ["banned"], blockedChatIds: ["denied"], ignoreAllowlist: true }] },
  });
  const source = cfg.pad.sources[0];
  const message = { transport: "pad", sourceId: "main", selfId: "bot", chatType: "private",
    chatId: "alice", senderId: "alice", direction: "incoming", text: "你好", mentions: [] };
  const group = { chatType: "group", chatId: "room" };
  const accept = (triggerMode, fields = {}, settings = {}) =>
    acceptedMessage({ ...message, ...fields }, cfg, { triggerMode, ...settings }).accepted;
  const call = { text: "客服 帮我" };
  assert.equal(accept("all"), true);
  assert.equal(accept("default"), true);
  assert.equal(accept("default", group), false);
  assert.equal(accept("default", { ...group, mentions: ["bot"] }), true);
  assert.equal(accept("default", { ...group, ...call }), true);
  assert.equal(accept("all", group), true);
  const service = { serviceChatIds: ["room"], globalLists: { allowedChatIds: ["ordinary"] } };
  assert.equal(accept("all", group, service), true);
  assert.equal(accept("all", { ...group, chatId: "ordinary" }, service), false);
  assert.equal(accept("all", { ...group, chatId: "ordinary", mentions: ["bot"] }, service), true);
  assert.equal(accept("all", {}, service), true);
  assert.equal(accept("allowlist", group, service), false);
  assert.equal(accept("allowlist", { ...group, chatId: "ordinary" }, service), true);
  assert.equal(accept("summon"), false);
  assert.equal(accept("summon", call), true);
  assert.equal(accept("summon", { ...group, mentions: ["bot"] }), true);
  assert.equal(accept("summon", { ...group, text: "助手 你好" }), false);
  assert.equal(accept("summon", { ...group, text: "咨询 报价" }, { triggerKeywords: ["咨询"] }), true);
  assert.equal(accept("summon", call, { triggerKeywords: ["咨询"] }), false);
  assert.equal(accept("allowlist"), false);
  assert.equal(accept("allowlist", group), false);
  assert.equal(accept("allowlist", group, { listStatus: "allowed" }), true);
  source.allowedSenderIds.add("other");
  assert.equal(accept("all"), true);
  assert.equal(accept("default", { ...group, ...call }), true);
  assert.equal(accept("all", group), true);
  assert.equal(accept("summon", call), false);
  assert.equal(accept("summon", { ...group, mentions: ["bot"] }), false);
  assert.equal(accept("allowlist", { senderId: "other" }), true);
  const globalLists = { allowedSenderIds: ["ALICE"], allowedChatIds: ["room"],
    blockedSenderIds: ["excluded"], blockedChatIds: ["restricted"] };
  assert.equal(accept("allowlist", group, { globalLists }), true);
  assert.equal(accept("summon", group, { globalLists }), false);
  assert.equal(accept("summon", call, { globalLists }), true);
  for (const mode of ["default", "all", "summon", "allowlist"]) {
    const prefs = { globalLists, listStatus: "allowed" };
    assert.equal(accept(mode, { ...group, ...call, mentions: ["bot"] },
      { ...prefs, ignoredSenderIds: ["ALICE"] }), false);
    for (const blocked of [{ senderId: "banned" }, { senderId: "excluded" },
      { ...group, chatId: "restricted" }, { ...group, chatId: "denied" }]) {
      assert.equal(accept(mode, { ...call, ...blocked }, prefs), false);
    }
    assert.equal(accept(mode, call, { listStatus: "blocked" }), false);
  }
});

test("conversation-level triggerMode and triggerKeywords override account rules without bypassing blocks", () => {
  const cfg = loadConfig({}, {
    pad: {
      sources: [{
        id: "main",
        selfId: "bot",
        botNames: ["小助手"],
        triggerKeywords: ["客服"],
        allowedChatIds: [],
        allowedSenderIds: [],
        blockedChatIds: ["blocked@chatroom"],
        blockedSenderIds: ["blocked_user"],
        allowlistOnly: true,
      }],
    },
  });
  const groupMsg = {
    transport: "pad", sourceId: "main", selfId: "bot",
    chatType: "group", chatId: "room@chatroom", senderId: "alice",
    direction: "incoming", text: "请问支持发票吗", mentions: [],
  };
  assert.equal(acceptedMessage(groupMsg, cfg).accepted, false);
  assert.equal(acceptedMessage(groupMsg, cfg, { triggerMode: "all" }).accepted, true);
  assert.equal(acceptedMessage({ ...groupMsg, chatId: "blocked@chatroom" }, cfg, { triggerMode: "all" }).reason, "chat-blocked");
  assert.equal(acceptedMessage({ ...groupMsg, senderId: "blocked_user" }, cfg, { triggerMode: "all" }).reason, "sender-blocked");

  assert.deepEqual(acceptedMessage(groupMsg, cfg, { triggerMode: "mention" }), {
    accepted: false, reason: "group-not-triggered", retainGroupContext: true,
  });
  assert.equal(acceptedMessage({ ...groupMsg, mentions: ["bot"], text: "@小助手 你好" }, cfg, { triggerMode: "mention" }).accepted, true);
  assert.equal(acceptedMessage({ ...groupMsg, text: "小助手 查一下订单" }, cfg, { triggerMode: "mention" }).accepted, true);

  assert.deepEqual(
    acceptedMessage({ ...groupMsg, text: "客服 查一下" }, cfg, { triggerMode: "keyword", triggerKeywords: ["报价"] }),
    { accepted: false, reason: "group-not-triggered", retainGroupContext: true },
  );
  const kwRes = acceptedMessage(
    { ...groupMsg, text: "报价 企业版多少钱" },
    cfg,
    { triggerMode: "keyword", triggerKeywords: ["报价"] },
  );
  assert.equal(kwRes.accepted, true);
  assert.equal(kwRes.text, "企业版多少钱");
  assert.equal(
    acceptedMessage({ ...groupMsg, text: "客服 查一下" }, cfg, { triggerMode: "keyword" }).accepted,
    true,
  );
});


test("saved group triggers take precedence over account and global defaults", () => {
  const cfg = loadConfig({}, {
    policy: { allowedChatIds: ["global-room"], allowedSenderIds: ["global-sender"], groupTriggers: ["global"] },
    pad: { sources: [{
      id: "main", selfId: "bot", allowedChatIds: [], groupMentionAnywhere: true,
      keywordOnly: true, triggerKeywords: ["account"],
      groupPolicies: { room: { triggerMode: "all" }, legacy: { listenAll: true } },
    }] },
  });
  const source = cfg.pad.sources[0];
  const msg = { transport: "pad", sourceId: "main", selfId: "bot", senderId: "alice",
    direction: "incoming", chatType: "group", chatId: "room", text: "a new detail", mentions: [] };
  for (const chatId of ["room", "legacy"]) {
    assert.equal(acceptedMessage({ ...msg, chatId }, cfg).accepted, true);
  }
  assert.equal(acceptedMessage({ ...msg, chatId: "unconfigured" }, cfg).reason, "chat-not-allowed");
  source.groupPolicies.room = { triggerMode: "keyword", triggerKeywords: ["conversation"] };
  assert.equal(acceptedMessage(msg, cfg).reason, "group-not-triggered");
  assert.equal(acceptedMessage({ ...msg, text: "account detail" }, cfg).accepted, false);
  assert.equal(acceptedMessage({ ...msg, text: "conversation detail" }, cfg).accepted, true);
  // The chat override remains the most specific form of the conversation setting.
  assert.equal(acceptedMessage(msg, cfg, { triggerMode: "all" }).accepted, true);
  source.groupPolicies.room = { triggerMode: "mention" };
  assert.equal(acceptedMessage(msg, cfg).reason, "group-not-triggered");
  assert.equal(acceptedMessage({ ...msg, mentions: ["bot"] }, cfg).accepted, true);
  source.groupPolicies.room = { triggerMode: "" };
  assert.equal(acceptedMessage(msg, cfg).reason, "chat-not-allowed");
  source.allowedChatIds.add("room");
  assert.equal(acceptedMessage({ ...msg, text: "global detail" }, cfg).accepted, false);
  assert.equal(acceptedMessage({ ...msg, text: "account detail" }, cfg).accepted, true);
  source.triggerKeywords.clear();
  assert.equal(acceptedMessage({ ...msg, text: "global detail" }, cfg).accepted, true);
});
