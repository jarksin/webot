import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { WebotApplication } from "../src/application.js";
import { SettingsStore } from "../src/settings-store.js";
import { createServer } from "../src/server.js";
import { createProvider } from "../src/providers.js";
import { normalizePadEnvelope } from "../src/normalize.js";
import { acceptedMessage } from "../src/runtime.js";
import { ANTIGRAVITY_QUOTA_MESSAGE } from "../src/antigravity-provider.js";

const quiet = { info() {}, warn() {}, error() {} };

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("local account rename preserves identity, policies and other accounts", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-account-name-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad"],
    pad: { sources: ["one", "two"].map((id) => ({
      id, displayName: id, selfId: `self-${id}`, enabled: false,
      apiUrl: "http://127.0.0.1:1", accessToken: `fixture-${id}`,
      keywordOnly: true, ignoreAllowlist: true, triggerKeywords: ["@webot"],
    })) },
  });
  const app = new WebotApplication({
    settingsStore, logger: quiet,
    env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo" },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const headers = { "Content-Type": "application/json", "X-Webot-Chat": "1", Origin: base };
  const rename = (name, customHeaders = headers) => fetch(`${base}/chat/account-name`, {
    method: "PUT", headers: customHeaders,
    body: JSON.stringify({ transport: "pad", sourceId: "one", name }),
  });
  const before = structuredClone(settingsStore.current());
  assert.equal((await rename("changed", { "Content-Type": "application/json" })).status, 403);
  assert.equal((await fetch(`${base}/chat/account-name?transport=pad&sourceId=one&name=changed`)).status, 405);
  for (const name of ["", "   ", "a".repeat(101), 42]) {
    assert.equal((await rename(name)).status, 400);
  }
  await assert.rejects(
    app.chats.request("account-name", { name: "forbidden" }, app.chats.account("pad", "one")),
    { statusCode: 403 },
  );
  const account = app.chats.account("pad", "one");
  await app.chats.request("settings", {
    transport: "pad", sourceId: "one", conversation: "private:one:peer",
    change: { triggerMode: "all", model: "fixture-model" },
  });
  const result = await (await rename("  New account  ")).json();
  assert.equal(result.ok, true);
  assert.equal(result.account.name, "New account");
  assert.equal(result.account.selfId, "self-one");
  assert.equal(result.apply.mode, "dynamic");
  assert.deepEqual(settingsStore.current().pad.sources, before.pad.sources.map((source) =>
    source.id === "one" ? { ...source, displayName: "New account", accessTokenFile: "" }
      : { ...source, accessTokenFile: "" }));
  assert.equal(app.chats.account("pad", "one").name, "New account");
  assert.deepEqual(app.chats.overrides(account, "private:one:peer"), {
    triggerMode: "all", model: "fixture-model",
  });
  const disk = new SettingsStore(path.join(directory, "settings.json"));
  await disk.load();
  assert.equal(disk.current().pad.sources[0].displayName, "New account");
});

test("chat scopes its history, policies, and manual sends to the selected instance", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-chat-fixture-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad"],
    caseManagement: { autoRun: false },
    pad: {
      sources: ["one", "two"].map((id) => ({
        id, selfId: id, apiUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", accessToken: id,
      })),
    },
  });
  const token = "fixture-token-".repeat(3);
  const app = new WebotApplication({
    settingsStore, logger: quiet,
    env: {
      WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo",
      WEBOT_LLM_API_KEY: "fixture-api-key", WEBOT_LLM_MODEL: "fixture-model",
      WEBOT_PORTAL_BINDINGS: JSON.stringify([{
        instanceId: "fixture-instance", sourceId: "one", selfId: "one", product: "personal", token,
      }]),
    },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  for (const sourceId of ["one", "two"]) {
    const message = {
      sourceId, selfId: sourceId, chatId: "peer", chatType: "private",
      conversationId: "private:peer", senderId: "peer", transport: "pad",
      messageId: "same-id", text: `message-${sourceId}`,
    };
    app.caseStore.ingestSyncedMessage(message);
    const { caseId } = app.caseStore.ingest(message);
    app.caseStore.startRun(caseId);
    app.caseStore.addProgress(caseId, 1, "internal progress fixture");
    app.caseStore.addProgress(caseId, 1, "private intermediate fixture", "live");
    app.caseStore.addProgress(caseId, 1, `visible intermediate ${sourceId}`, "live_public");
  }
  app.caseStore.ingestSyncedMessage({
    sourceId: "one", selfId: "retired", chatId: "old", chatType: "private",
    conversationId: "private:old", senderId: "old", transport: "pad",
    messageId: "old-id", text: "retired account",
  });
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const scope = {
    Authorization: `Bearer ${token}`, "x-webot-instance": "fixture-instance",
    "x-webot-product": "personal", "x-webot-account": "one",
  };
  const route = (action) => `${base}/api/portal-chat/${action}`;
  assert.equal((await fetch(route("accounts"), { headers: { ...scope, "x-webot-account": "two" } })).status, 409);
  assert.equal((await fetch(route("accounts"))).status, 403);
  assert.deepEqual((await (await fetch(route("accounts"), { headers: scope })).json()).accounts.map((a) => a.id), ["one"]);
  const read = await (await fetch(route("messages?sourceId=two&conversation=private%3Apeer"), { headers: scope })).json();
  assert.deepEqual(read.messages.map((m) => m.text), ["message-one"]);
  assert.equal(read.caseDetail.worker.status, "running");
  assert.equal(read.caseDetail.progress, undefined);
  assert.deepEqual(read.caseDetail.turns.map((entry) => entry.message), ["visible intermediate one"]);
  assert.equal(read.caseDetail.caseId, undefined);
  assert.equal(read.caseDetail.worker.codexSessionId, undefined);
  const retired = await (await fetch(route("messages?conversation=private%3Aold&allowEmpty=1"), { headers: scope })).json();
  assert.equal(retired.caseDetail, undefined);
  const aiSessions = await (await fetch(route("case-list?sourceId=two"), { headers: scope })).json();
  assert.deepEqual(aiSessions.cases.map((item) => item.conversation), ["private:peer"]);
  assert.equal(aiSessions.cases[0].peer, "peer");
  assert.equal(aiSessions.cases[0].type, "private");
  const detail = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.deepEqual(detail.caseDetail, read.caseDetail);
  const ownedCase = app.caseStore.chatConversationCase(app.chats.account("pad", "one"), "private:peer", "");
  app.caseStore.finishRun(ownedCase.caseId, "failed", "internal backend ownership failure");
  const failedScoped = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.equal(failedScoped.caseDetail.status, "failed");
  assert.equal(failedScoped.caseDetail.lastError, "本次回复处理失败");
  assert.equal(failedScoped.caseDetail.retryable, true);
  const retry = (action = "run", conversation = "private:peer", extra = {}) => fetch(route("case-action"), {
    method: "POST", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ action, conversation, ...extra }),
  });
  assert.equal((await retry("clear")).status, 403);
  for (const action of ["stop", "discard"]) assert.equal((await retry(action)).status, 409);
  assert.equal((await retry("run", "private:old")).status, 404);
  const originalRunCase = app.runCase;
  let retried = "";
  app.runCase = (caseId) => {
    retried = caseId;
    return { queued: true };
  };
  const retryResult = await retry("run", "private:peer", { sourceId: "two", caseId: "foreign-case" });
  assert.equal(retryResult.status, 200);
  assert.equal(retried, ownedCase.caseId);
  assert.equal((await retryResult.json()).caseId, undefined);
  app.runCase = () => ({ queued: false, reason: "already-queued" });
  assert.equal((await retry()).status, 409);
  app.runCase = originalRunCase;
  const originalLatestMessage = app.caseStore.latestMessage;
  const latest = originalLatestMessage.call(app.caseStore, ownedCase.caseId);
  for (const change of [{ selfId: "other" }, { protocol: "qw_pad" }, { sourceId: "two" }]) {
    app.caseStore.latestMessage = () => ({ ...latest, message: { ...latest.message, ...change } });
    assert.equal((await retry()).status, 404);
  }
  app.caseStore.latestMessage = originalLatestMessage;
  const failedLocal = await (await fetch(`${base}/chat/case-detail?sourceId=one&transport=pad&conversation=private%3Apeer`)).json();
  assert.equal(failedLocal.caseDetail.lastError, "internal backend ownership failure");
  assert.equal(failedLocal.caseDetail.caseId, ownedCase.caseId);
  app.caseStore.finishRun(ownedCase.caseId, "stopped", "The operation was aborted");
  assert.equal((await retry()).status, 409);
  const stoppedLocal = app.caseStore.chatConversationCase(app.chats.account("pad", "one"), "private:peer", "");
  assert.equal(stoppedLocal.worker.status, "stopped");
  assert.equal(stoppedLocal.lastError, "");
  app.caseStore.discardPending(ownedCase.caseId, app.caseStore.caseRow(ownedCase.caseId).last_message_id, "replied");
  const handledLocal = app.caseStore.chatConversationCase(app.chats.account("pad", "one"), "private:peer", "");
  assert.equal(handledLocal.status, "replied");
  assert.equal(handledLocal.lastError, "");
  const handledScoped = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.equal(handledScoped.caseDetail.lastError, "");
  app.caseStore.startRun(ownedCase.caseId);
  assert.equal((await retry()).status, 409);
  app.caseStore.addDraft(ownedCase.caseId, "Existing reply with unknown send outcome");
  app.caseStore.finishRun(ownedCase.caseId, "failed", ANTIGRAVITY_QUOTA_MESSAGE);
  assert.equal((await retry()).status, 409);
  const quotaDetail = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.equal(quotaDetail.caseDetail.retryable, false);
  assert.equal(quotaDetail.caseDetail.lastError, ANTIGRAVITY_QUOTA_MESSAGE);

  assert.equal((await fetch(route("case-detail?conversation=private%3Aold"), { headers: scope })).status, 404);
  assert.equal((await fetch(route("case-list"), { headers: { ...scope, "x-webot-account": "two" } })).status, 409);
  const list = await (await fetch(route("conversations"), { headers: scope })).json();
  assert.equal(list.conversations.length, 1);
  const put = (content) => fetch(route("settings"), {
    method: "PUT", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify(content),
  });
  assert.equal((await put({ change: { mode: "codex", autoRun: true } })).status, 400);
  assert.equal((await put({ change: { mode: "openai-compatible", autoRun: true } })).status, 409);
  assert.equal((await put({ change: { mode: "openai-compatible", llmApiKey: "own-key", autoRun: true } })).status, 200);
  assert.equal((await put({ conversation: "private:peer", change: { autoSend: false } })).status, 200);
  const effective = app.chats.forMessage({ transport: "pad", sourceId: "one", conversationId: "private:peer" });
  assert.deepEqual(effective, { mode: "openai-compatible", llmApiKey: "own-key", autoRun: true, autoSend: false });
  assert.equal(app.chats.forMessage({ transport: "pad", sourceId: "two", conversationId: "private:peer" }).mode, "echo");
  const workers = (paused) => fetch(route("workers"), {
    method: "PUT", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ paused, sourceId: "two" }),
  });
  assert.equal((await workers("yes")).status, 400);
  assert.equal((await (await workers(true)).json()).paused, true);
  const gates = await (await fetch(route("workers?paused=false&autoReply=false&discard=true"), { headers: scope })).json();
  assert.equal(gates.paused, true);
  assert.equal(gates.autoReply, true);
  assert.equal(gates.discarded, undefined);
  assert.deepEqual(
    app.chats.forMessage({ transport: "pad", sourceId: "one", conversationId: "private:peer" }),
    { ...effective, workersPaused: true },
  );
  assert.equal(app.chats.workersPaused(app.chats.account("pad", "two")), false);
  assert.equal(app.caseManager.paused(), false);
  assert.equal((await (await workers(false)).json()).paused, false);
  const attempts = [];
  app.transports.pad.send = async (target, value) => {
    attempts.push({ target, value });
    return { ok: true, result: { data: { new_msg_id: "42" } } };
  };
  const sent = await fetch(route("send"), {
    method: "POST", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId: "two", conversation: "private:peer", text: "manual" }),
  });
  assert.equal(sent.status, 200);
  assert.equal(attempts[0].target.sourceId, "one");
  assert.equal(attempts[0].target.chatId, "peer");
  const updated = await (await fetch(route("messages?conversation=private%3Apeer"), { headers: scope })).json();
  assert.deepEqual(updated.messages.map((m) => [m.direction, m.text]), [
    ["incoming", "message-one"], ["outgoing", "manual"],
  ]);
  const triggerMessageId = app.caseStore.latestMessage(ownedCase.caseId).id;
  const sentDraft = app.caseStore.addDraft(ownedCase.caseId, "Sent AI reply", "history-model", { triggerMessageId });
  app.caseStore.db.prepare("UPDATE drafts SET status='sent', sent_at=created_at WHERE id=?").run(sentDraft);
  const pendingDraft = app.caseStore.addDraft(ownedCase.caseId, "Pending AI reply", "history-model", { triggerMessageId });
  app.caseStore.db.prepare("UPDATE drafts SET error=? WHERE id=?").run("private upstream credential detail", pendingDraft);
  for (const [name, identity] of [
    ["retired", { sourceId: "one", selfId: "retired" }],
    ["protocol", { sourceId: "one", selfId: "one", protocol: "qw_pad" }],
    ["foreign", { sourceId: "two", selfId: "two" }],
  ]) {
    const message = { ...latest.message, ...identity, messageId: `history-${name}` };
    app.caseStore.ingestSyncedMessage(message);
    const foreign = app.caseStore.ingest(message);
    app.caseStore.addDraft(foreign.caseId, `hidden-${name}`, "", {
      triggerMessageId: app.caseStore.latestMessage(foreign.caseId).id,
    });
  }
  const history = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.deepEqual(history.caseDetail.drafts.map((draft) => [draft.id, draft.text, draft.status]), [
    [pendingDraft, "Pending AI reply", "draft"], [sentDraft, "Sent AI reply", "sent"],
  ]);
  assert.equal(history.caseDetail.drafts[0].model, "history-model");
  assert.equal(history.caseDetail.drafts[0].error, "回复发送失败");
  assert.ok(history.caseDetail.drafts[1].sentAt);
  assert.equal(history.caseDetail.caseId, undefined);
  assert.doesNotMatch(JSON.stringify(history), /hidden-|private upstream credential detail/);
  const originalDraftSending = app.caseManager.draftSending;
  app.caseManager.draftSending = (caseId, draftId) => caseId === ownedCase.caseId && draftId === pendingDraft;
  const sending = await (await fetch(route("case-detail?conversation=private%3Apeer"), { headers: scope })).json();
  assert.equal(sending.caseDetail.drafts[0].status, "sending");
  app.caseManager.draftSending = originalDraftSending;
});

test("local group settings override account triggers and revert to account rules when inherited", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-chat-group-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  const groupId = "room@chatroom";
  const oldRule = { listenAll: true, batchWindowMs: 1500, mentionOnlySenderIds: ["owner"] };
  await settingsStore.save({
    channels: ["pad"],
    pad: { sources: ["one", "two"].map((id) => ({
      id, selfId: id, allowedChatIds: [groupId], groupPolicies: { [groupId]: oldRule },
    })) },
  });
  const app = new WebotApplication({
    settingsStore, logger: quiet, env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo" },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const conversation = `group:one:${groupId}`;
  const settingsUrl = `${base}/chat/settings`;
  const read = (id) => fetch(`${settingsUrl}?${new URLSearchParams({ transport: "pad", sourceId: "one", conversation: id })}`);
  const save = (id, change) => fetch(settingsUrl, {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Webot-Chat": "1", Origin: base },
    body: JSON.stringify({ transport: "pad", sourceId: "one", conversation: id, change }),
  });
  const before = await (await read(conversation)).json();
  assert.equal(before.groupTriggerRules.editable, true);
  assert.equal(before.groupTriggerRules.triggerMode, "all");
  assert.equal(before.groupTriggerRules.batchWindowMs, 1500);
  assert.deepEqual(before.groupTriggerRules.mentionOnlySenderIds, ["owner"]);
  assert.equal((await (await read("private:peer")).json()).groupTriggerRules, undefined);

  const legacyConversation = `group:${groupId}`;
  assert.equal((await save(legacyConversation, { triggerMode: "all", model: "fixture-model" })).status, 200);
  const filtered = await (await save(legacyConversation, { groupTriggerRules: { ignoreAcknowledgements: true } })).json();
  assert.deepEqual(filtered.overrides, { model: "fixture-model", triggerMode: "all" });
  const result = await save(conversation, { groupTriggerRules: {
    triggerMode: "keyword", triggerKeywords: "price, renewal", ignoreAcknowledgements: true,
    ignoredSenderIds: "ignored\nignored", batchWindowMs: 10000,
  } });
  assert.equal(result.status, 200);
  const saved = await result.json();
  assert.equal(saved.groupTriggerRules.batchWindowMs, 10000);
  assert.equal((await save(conversation, { groupTriggerRules: { batchWindowMs: -1 } })).status, 400);
  assert.equal(saved.effective.triggerMode, "keyword");
  assert.deepEqual(saved.effective.triggerKeywords, ["price", "renewal"]);
  const legacy = await (await read(legacyConversation)).json();
  assert.deepEqual(legacy.overrides, { model: "fixture-model" });
  assert.equal(legacy.effective.triggerMode, "keyword");

  const persisted = await new SettingsStore(settingsStore.file).load();
  assert.equal(persisted.pad.sources[0].groupPolicies[groupId].batchWindowMs, 10000);
  assert.deepEqual(persisted.pad.sources[0].groupPolicies[groupId].ignoredSenderIds, ["ignored"]);
  assert.deepEqual(persisted.pad.sources[1].groupPolicies[groupId], oldRule);
  const message = { transport: "pad", sourceId: "one", selfId: "one", chatType: "group", chatId: groupId, senderId: "member", mentions: [] };
  assert.equal(acceptedMessage({ ...message, text: "普通消息" }, app.config).accepted, false);
  assert.equal(acceptedMessage({ ...message, text: "price details" }, app.config).accepted, true);
  assert.equal(acceptedMessage({ ...message, text: "price 谢谢" }, app.config).reason, "group-acknowledgement");
  assert.equal(acceptedMessage({ ...message, senderId: "ignored", text: "price details" }, app.config).reason, "group-sender-ignored");
  assert.equal(acceptedMessage({ ...message, senderId: "owner", text: "price details" }, app.config).reason, "group-mention-required");

  const outside = "outside@chatroom";
  assert.equal((await save(`group:one:${outside}`, { groupTriggerRules: { triggerMode: "all" } })).status, 200);
  const outsideMessage = { ...message, chatId: outside, text: "普通消息" };
  assert.equal(acceptedMessage(outsideMessage, app.config).accepted, true);
  const outsideReset = await (await save(`group:one:${outside}`, { groupTriggerRules: { triggerMode: "" } })).json();
  assert.equal(outsideReset.effective.triggerDefaultSource, "account");
  assert.equal(acceptedMessage(outsideMessage, app.config).reason, "chat-not-allowed");
  const reset = await (await save(conversation, { groupTriggerRules: { triggerMode: "" } })).json();
  assert.equal(reset.effective.triggerDefaultSource, "account");
  assert.equal(reset.effective.accountTriggerLabel, "@ 或触发词");
  assert.equal(reset.groupTriggerRules.ignoreAcknowledgements, true);
});

test("local Pad self-chat sends use the saved model and prompt and deduplicate gateway echoes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-self-chat-"));
  const binary = path.join(directory, "codex");
  await copyFile(new URL("./fixtures/policy-app-server.cjs.fixture", import.meta.url), binary);
  await chmod(binary, 0o700);
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  const selfId = "wxid_test_self";
  const conversation = `self:${selfId}`;
  const messageId = "18446744073709551615";
  const replyId = "18446744073709551614";
  const outboundTexts = [];
  const clearReplyStarted = Promise.withResolvers();
  const clearReplyReceipt = Promise.withResolvers();
  await settingsStore.save({
    channels: ["pad"],
    assistant: { mode: "codex", codexBin: binary, codexHome: directory, selfCodexModel: "self-default" },
    policy: { ownerSenderIds: [selfId] },
    pad: { sources: [{ id: "small", selfId, allowSelf: true, apiUrl: "http://pad.test" }] },
  });
  const app = new WebotApplication({
    settingsStore, logger: quiet,
    env: { WEBOT_DATA_DIR: directory, WEBOT_OUTBOUND_MODE: "live" },
    fetchImpl: async (url, options) => {
      assert.equal(url, "http://pad.test/v1/messages/send-text");
      outboundTexts.push(JSON.parse(options.body).content);
      const nativeId = [messageId, replyId, "44"][outboundTexts.length - 1];
      if (nativeId === "44") {
        clearReplyStarted.resolve();
        await clearReplyReceipt.promise;
      }
      return new Response(`{"Success":true,"Data":{"new_message_id":${nativeId}}}`);
    },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const write = (action, method, input) => fetch(`${base}/chat/${action}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Webot-Chat": "1", Origin: base },
    body: JSON.stringify({ transport: "pad", sourceId: "small", conversation, ...input }),
  });
  const saved = await write("settings", "PUT", {
    change: { model: "conversation-model", systemPrompt: "A saved self-chat instruction." },
  });
  assert.equal(saved.status, 200);

  const receive = app.receive.bind(app);
  let manualResult;
  app.receive = (message) => (manualResult = receive(message));
  const sent = await write("send", "POST", { peer: selfId, text: "web console message" });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).conversationId, conversation);
  const { caseId, accepted, queued } = await manualResult;
  assert.equal(accepted, true);
  assert.equal(queued, true);
  await app.caseManager.runPromises.get(caseId);
  const received = app.caseStore.syncedMessageByMessageId("small", messageId);
  assert.equal(received.metadata.outboundOrigin, "manual");
  assert.equal(received.direction, "outgoing");
  assert.equal(app.caseDetail(caseId).nextRuntime.model, "conversation-model");
  const [draft] = app.caseStore.drafts(caseId);
  assert.equal(draft.model, "conversation-model");
  assert.equal(draft.status, "sent");
  assert.match(draft.text, /A saved self-chat instruction\./);
  assert.match(outboundTexts[1], /^【AI】/);

  const source = app.config.pad.sources[0];
  const echo = { FromUserName: selfId, ToUserName: selfId, MsgType: 1,
    NewMsgId: messageId, Content: "web console message" };
  const [gatewayMessage] = normalizePadEnvelope({ data: [echo] }, source);
  assert.equal((await receive(gatewayMessage)).reason, "duplicate");
  const [assistantEcho] = normalizePadEnvelope({
    data: [{ ...echo, NewMsgId: replyId, Content: outboundTexts[1] }],
  }, source);
  assert.equal((await receive(assistantEcho)).reason, "assistant-echo");
  app.caseStore.setRuntimeSetting(`assistant_model:${caseId}`, "temporary-model");
  assert.equal(app.caseDetail(caseId).nextRuntime.model, "temporary-model");
  const [clear] = normalizePadEnvelope({ data: [{ ...echo, NewMsgId: "43", Content: "/clear" }] }, source);
  const cleared = receive(clear);
  await Promise.race([clearReplyStarted.promise, cleared]);
  try {
    const query = new URLSearchParams({ transport: "pad", sourceId: "small", conversation });
    const { draftDetail } = await (await fetch(`${base}/chat/messages?${query}`)).json();
    assert.equal(draftDetail.sending, true);
    assert.equal(app.caseDetail(caseId).drafts[0].status, "sending");
    assert.equal(app.caseManager.idle(), false);
    const discarded = await write("draft-action", "POST", { action: "discard", draftId: draftDetail.id });
    assert.equal(discarded.status, 409);

    const sendAgain = app.caseManager.sendDraft(caseId, draftDetail.id);
    assert.equal(app.caseManager.sendDraft(caseId, draftDetail.id), sendAgain);
    clearReplyReceipt.resolve();
    await sendAgain;
    assert.deepEqual(await app.caseManager.sendDraft(caseId, draftDetail.id), { alreadySent: true });
  } finally {
    clearReplyReceipt.resolve();
    assert.equal((await cleared).command, "clear");
  }
  const [confirmation] = app.caseStore.drafts(caseId);
  assert.equal(outboundTexts.length, 3);
  assert.equal(confirmation.status, "sent");
  assert.equal(confirmation.model, "conversation-model");
  assert.match(confirmation.text, /已恢复默认模型：conversation-model/);
});

test("API Key and Antigravity adapters send the current turn and return the chosen model reply", async (t) => {
  const endpoint = await listen(httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers.authorization, "Bearer fixture-api-key");
    const request = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(request.model, "fixture-model");
    assert.deepEqual(request.messages.slice(1), [
      { role: "user", content: "earlier" }, { role: "user", content: "current" },
    ]);
    res.end(JSON.stringify({ choices: [{ message: { content: "api reply" } }] }));
  }), t);
  const api = createProvider({
    mode: "openai-compatible", llmBaseUrl: endpoint, llmApiKey: "fixture-api-key", llmModel: "fixture-model",
  });
  assert.equal(await api.reply({
    message: { text: "current" }, history: [
      { role: "user", content: "earlier" }, { role: "user", content: "old fragment", messageRowId: 4 },
    ], currentMessageRowIds: [4],
  }), "api reply");

  const directory = await mkdtemp(path.join(tmpdir(), "webot-agy-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "agy");
  await writeFile(binary, `#!/bin/sh
[ "$1" = "--mode" ] && [ "$5" = "--output-format" ] && [ "$8" = "fixture-ags" ] || exit 2
[ "$6" = "stream-json" ] || exit 2
printf '%s\\n' '{"event":"init","init":{"model":"reported-model"}}' \
  '{"event":"step_update","step_update":{"step_type":"agent_response","step_index":1,"text_delta":"intermediate "}}' \
  '{"event":"step_update","step_update":{"step_type":"agent_response","step_index":1,"text_delta":"turn"}}' \
  '{"event":"step_update","step_update":{"step_type":"reasoning","step_index":2,"text_delta":"not user-visible"}}' \
  '{"event":"step_update","step_update":{"step_type":"agent_response","step_index":3,"text_delta":"agy reply"}}'
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  [ -f progress-seen ] && break
  sleep 0.1
done
[ -f progress-seen ] || exit 4
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"agy reply"}}'
`, { mode: 0o700 });
  const cli = createProvider({
    mode: "antigravity", agyBin: binary, agyHome: directory, workingDirectory: directory, agyModel: "fixture-ags",
  }, { requesterAccess: () => "owner" });
  const intermediate = [];
  assert.deepEqual(await cli.reply({ message: { text: "current" }, onItem: async (item) => {
    intermediate.push(item);
    await writeFile(path.join(directory, "progress-seen"), "");
  } }),
    { text: "agy reply", model: "reported-model" });
  assert.deepEqual(intermediate, [{ type: "agent_message", text: "intermediate turn", displayOnly: true }]);
  await writeFile(binary, `#!/bin/sh
printf '%s\\n' 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"secret":"do-not-expose"}' >&2
exit 3
`, { mode: 0o700 });
  await assert.rejects(cli.reply({ message: { text: "current" } }), {
    message: ANTIGRAVITY_QUOTA_MESSAGE, statusCode: 429,
  });
  await writeFile(binary, `#!/bin/sh
printf '%s\\n' 'Unknown failure with secret=do-not-expose' >&2
exit 3
`, { mode: 0o700 });
  await assert.rejects(cli.reply({ message: { text: "current" } }), {
    message: "Antigravity CLI 调用失败，请检查认证、模型和工具权限",
  });
});

test("contacts, new-chat send, Antigravity trial quota, and BYOK API Key work end-to-end", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-chat-pro-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad"],
    caseManagement: { autoRun: false },
    pad: {
      sources: [{
        id: "inst1", selfId: "wxid_bot1", apiUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", accessToken: "tok",
      }],
    },
  });
  const agyBin = path.join(directory, "agy");
  await writeFile(agyBin, `#!/bin/sh
printf '%s\\n' '{"status":"SUCCESS","response":"trial reply"}'
`, { mode: 0o700 });
  const agySettingsDir = path.join(directory, ".gemini", "antigravity-cli");
  await import("node:fs/promises").then((fs) => fs.mkdir(agySettingsDir, { recursive: true }));
  await writeFile(path.join(agySettingsDir, "settings.json"), JSON.stringify({
    toolPermission: "strict", allowNonWorkspaceAccess: false,
  }));

  const byokCalls = [];
  const byokServer = await listen(httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    byokCalls.push({ auth: req.headers.authorization, model: body.model });
    res.end(JSON.stringify({ choices: [{ message: { content: "byok ok" } }] }));
  }), t);

  const token = "portal-secret-token-".repeat(2);
  const app = new WebotApplication({
    settingsStore, logger: quiet,
    env: {
      WEBOT_DATA_DIR: directory,
      WEBOT_ASSISTANT: "echo",
      WEBOT_AGY_BIN: agyBin,
      WEBOT_AGY_HOME: directory,
      WEBOT_PORTAL_RECHARGE_HINT: "免费试用次数已用完，请联系平台增加额度或配置自有 API Key。",
      WEBOT_PORTAL_TRIAL_LIMIT: "1",
      WEBOT_PORTAL_TRIAL_MODEL: "trial-base-model",
      WEBOT_PORTAL_RECHARGE_URL: "https://example.invalid/billing",
      WEBOT_PORTAL_BINDINGS: JSON.stringify([{
        instanceId: "inst-001", sourceId: "inst1", selfId: "wxid_bot1", product: "personal", token,
      }]),
    },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  app.caseStore.importDirectory([{
    sourceId: "inst1", entityType: "user", entityId: "wxid_alice",
    displayName: "Alice", searchNames: ["Alice"], origin: "contacts", lastSeen: Date.now(),
  }]);

  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const scope = {
    Authorization: `Bearer ${token}`, "x-webot-instance": "inst-001",
    "x-webot-product": "personal", "x-webot-account": "wxid_bot1",
  };
  const route = (action) => `${base}/api/portal-chat/${action}`;

  // 1. Contacts list exposes directory contact even with zero messages
  const contactsRes = await (await fetch(route("contacts"), { headers: scope })).json();
  assert.equal(contactsRes.ok, true);
  assert.equal(contactsRes.contacts.length, 1);
  assert.equal(contactsRes.contacts[0].id, "wxid_alice");
  assert.equal(contactsRes.contacts[0].hasConversation, false);

  // 2. Starting a brand-new conversation by sending first message to contact
  const sentTargets = [];
  app.transports.pad.send = async (target, text) => {
    sentTargets.push({ target, text });
    return { ok: true, result: { data: { new_msg_id: "9001" } } };
  };
  const firstSend = await fetch(route("send"), {
    method: "POST",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation: "private:wxid_alice", peer: "wxid_alice", chatType: "private", chatName: "Alice", text: "你好 Alice",
    }),
  });
  assert.equal(firstSend.status, 200);
  assert.equal(sentTargets[0].target.chatId, "wxid_alice");
  const convs = await (await fetch(route("conversations"), { headers: scope })).json();
  assert.equal(convs.conversations.length, 1);
  assert.equal(convs.conversations[0].name, "Alice");

  // 3. Portal defaults to Antigravity trial with 1-turn quota
  const initialSettings = await (await fetch(route("settings"), { headers: scope })).json();
  assert.equal(initialSettings.effective.mode, "antigravity");
  assert.deepEqual(initialSettings.modes, ["antigravity", "openai-compatible"]);
  assert.equal(initialSettings.trial.limit, 1);
  assert.equal(initialSettings.trial.remaining, 1);
  const trialProbe = () => fetch(route("test-backend"), {
    method: "POST", headers: { ...scope, "Content-Type": "application/json" }, body: "{}",
  });
  await writeFile(agyBin, "#!/bin/sh\nprintf 'Individual quota reached' >&2\nexit 3\n", { mode: 0o700 });
  const exhaustedProbe = await trialProbe();
  assert.equal(exhaustedProbe.status, 429);
  assert.equal((await exhaustedProbe.json()).error, ANTIGRAVITY_QUOTA_MESSAGE);
  await writeFile(agyBin, `#!/bin/sh
printf '%s\\n' '{"status":"SUCCESS","response":"trial reply"}'
`, { mode: 0o700 });

  const { provider } = app.providerFor(app.config, { publicOnly: true });
  const msg = { transport: "pad", sourceId: "inst1", conversationId: "private:wxid_alice", text: "hi" };
  const firstReply = await provider.reply({ caseId: "c1", message: msg, history: [] });
  assert.equal(firstReply.text, "trial reply");
  assert.equal(app.caseStore.chatTrialUsed({ transport: "pad", id: "inst1", selfId: "wxid_bot1" }), 1);

  // Second trial turn is blocked once quota is exhausted
  await assert.rejects(
    provider.reply({ caseId: "c1", message: msg, history: [] }),
    /API Key/,
  );

  const quotaNotice = async () => (await (await fetch(route("workers"), { headers: scope })).json()).quotaNotice;
  assert.match(await quotaNotice(), /免费试用次数已用完，请联系平台增加额度/);

  // 4. User switches to BYOK API Key (masked on read, preserved on subsequent saves)
  const saveByok = await fetch(route("settings"), {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      change: {
        mode: "openai-compatible",
        llmBaseUrl: byokServer,
        llmApiKey: "fixture-user-key-9999",
        model: "user-model-v1",
        autoRun: true,
        autoSend: true,
      },
    }),
  });
  assert.equal(saveByok.status, 200);
  const byokSettings = await saveByok.json();
  assert.equal(await quotaNotice(), undefined);
  assert.equal(byokSettings.overrides.llmApiKey, undefined);
  assert.equal(byokSettings.overrides.llmApiKeyConfigured, true);
  assert.match(byokSettings.overrides.llmApiKeyMask, /9999$/);

  // Test backend connectivity with user's BYOK key
  const testRes = await fetch(route("test-backend"), {
    method: "POST",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(testRes.status, 200);
  assert.equal(byokCalls[0].auth, "Bearer fixture-user-key-9999");
  assert.equal(byokCalls[0].model, "user-model-v1");

  // Updating prompt without resending API key preserves the saved key
  const updatePrompt = await fetch(route("settings"), {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      change: { mode: "openai-compatible", llmBaseUrl: byokServer, model: "user-model-v1", systemPrompt: "礼貌客服" },
    }),
  });
  assert.equal(updatePrompt.status, 200);
  const byokReply = await provider.reply({ caseId: "c1", message: msg, history: [] });
  assert.equal(byokReply.text, "byok ok");
  assert.equal(byokCalls.length, 2);
});

test("official accounts aggregate cleanly, status-notify noise is hidden, nicknames resolve, and inline case details attach", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-chat-agg-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad"],
    caseManagement: { autoRun: false },
    pad: {
      sources: [{
        id: "main", selfId: "wxid_bot", apiUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", accessToken: "tok",
      }],
    },
  });
  const app = new WebotApplication({ settingsStore, logger: quiet, env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo" } });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  app.caseStore.importDirectory([
    { sourceId: "main", entityType: "user", entityId: "wxid_friend1", displayName: "张三丰", searchNames: ["张三丰"], origin: "contacts", lastSeen: Date.now() },
    { sourceId: "main", entityType: "group", entityId: "12345@chatroom", displayName: "产品研发群", searchNames: ["产品研发群"], origin: "contacts", lastSeen: Date.now() },
  ]);
  const now = Date.now();
  // Two official accounts + one status-notify XML noise + one real group chat without chat_name/sender_name
  app.caseStore.ingestSyncedMessage({
    transport: "pad", protocol: "gw", sourceId: "main", selfId: "wxid_bot",
    chatId: "gh_aaa111", chatName: "", chatType: "private", conversationId: "private:gh_aaa111",
    senderId: "gh_aaa111", senderName: "", direction: "incoming",
    text: "[分享] 第一篇行业观察 https://mp.weixin.qq.com/s/article1", messageId: "gh1", timestamp: now - 2000,
  });
  app.caseStore.ingestSyncedMessage({
    transport: "pad", protocol: "gw", sourceId: "main", selfId: "wxid_bot",
    chatId: "gh_bbb222", chatName: "", chatType: "private", conversationId: "private:gh_bbb222",
    senderId: "gh_bbb222", senderName: "", direction: "incoming",
    text: "[分享] 第二篇深度报道 https://mp.weixin.qq.com/s/article2", messageId: "gh2", timestamp: now - 1000,
  });
  app.caseStore.ingestSyncedMessage({
    transport: "pad", protocol: "gw", sourceId: "main", selfId: "wxid_bot",
    chatId: "gh_bbb222", chatName: "", chatType: "private", conversationId: "private:gh_bbb222",
    senderId: "wxid_bot", senderName: "", direction: "outgoing",
    text: "<msg>\n<op id='1'>\n<username>gh_bbb222</username></op></msg>", messageId: "gh3", timestamp: now - 500,
  });
  app.caseStore.ingestSyncedMessage({
    transport: "pad", protocol: "gw", sourceId: "main", selfId: "wxid_bot",
    chatId: "12345@chatroom", chatName: "", chatType: "group", conversationId: "group:12345@chatroom",
    senderId: "wxid_friend1", senderName: "", direction: "incoming",
    text: "大家好，今天发布新版", messageId: "g1", timestamp: now - 1500,
  });
  const ingested = app.caseStore.ingest({
    transport: "pad", sourceId: "main", selfId: "wxid_bot",
    chatId: "12345@chatroom", chatName: "产品研发群", chatType: "group", conversationId: "group:12345@chatroom",
    senderId: "wxid_friend1", senderName: "张三丰", messageId: "g1", text: "大家好，今天发布新版", timestamp: now - 1500,
  }, "大家好，今天发布新版");
  app.caseStore.addProgress(ingested.caseId, 1, "已读取上下文并生成回复");

  const convs = await app.chats.request("conversations", { transport: "pad", sourceId: "main" });
  assert.equal(convs.conversations.length, 2);
  const official = convs.conversations.find((c) => c.id === "official:subscriptions");
  const group = convs.conversations.find((c) => c.id === "group:12345@chatroom");
  assert.ok(official);
  assert.equal(official.officialCount, 2);
  assert.equal(official.text, "第二篇深度报道");
  assert.equal(group.name, "产品研发群");

  const officialMsgs = await app.chats.request("messages", {
    transport: "pad", sourceId: "main", conversation: "official:subscriptions",
  });
  assert.equal(officialMsgs.readOnly, true);
  assert.equal(officialMsgs.messages.length, 2);
  assert.equal(officialMsgs.messages[1].article.url, "https://mp.weixin.qq.com/s/article2");

  const groupMsgs = await app.chats.request("messages", {
    transport: "pad", sourceId: "main", conversation: "group:12345@chatroom",
  });
  assert.equal(groupMsgs.messages[0].sender, "张三丰");
  assert.equal(groupMsgs.caseDetail.caseId, ingested.caseId);
  assert.equal(groupMsgs.caseDetail.progress[0].message, "已读取上下文并生成回复");
});

test("accounts isolate AGENTS.md, assistant backend, and knowledge base dynamically", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-per-account-"));
  const salesKbDir = path.join(directory, "kb-sales");
  const globalKbDir = path.join(directory, "kb-global");
  await mkdir(salesKbDir, { recursive: true });
  await mkdir(globalKbDir, { recursive: true });
  await writeFile(path.join(salesKbDir, "pricing.md"), "---\napproved: true\naudience: public\n---\n# 销售报价\n企业版年费 9900 元。\n");
  await writeFile(path.join(globalKbDir, "global.md"), "---\napproved: true\naudience: public\n---\n# 全局说明\n全局通用文档。\n");

  const capturedBodies = [];
  const llmUrl = await listen(httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    capturedBodies.push({ auth: req.headers.authorization, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: `ok:${body.model}` } }] }));
  }), t);

  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad", "telegram"],
    telegram: {
      sources: [{
        id: "sales", sessionPath: path.join(directory, "tg-sales.session"),
        assistant: { mode: "openai-compatible", llmBaseUrl: llmUrl, llmApiKey: "tg-key", model: "tg-model" },
      }],
    },
    caseManagement: { autoRun: false },
    knowledgeBase: { enabled: true, localDir: globalKbDir, requireApproved: true },
    pad: {
      sources: [
        {
          id: "sales", displayName: "销售客服", selfId: "wxid_sales",
          apiUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", accessToken: "tok-sales",
          assistant: {
            mode: "openai-compatible",
            llmBaseUrl: llmUrl,
            llmApiKey: "sales-secret-key-12345",
            model: "sales-model",
            systemPrompt: "你是销售顾问",
            autoRun: true,
            autoSend: false,
          },
          knowledgeBase: {
            enabled: true,
            localDir: salesKbDir,
            maxNotes: 2,
          },
        },
        {
          id: "dev", displayName: "研发支持", selfId: "wxid_dev",
          apiUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", accessToken: "tok-dev",
          assistant: {
            mode: "openai-compatible",
            llmBaseUrl: llmUrl,
            llmApiKey: "dev-secret-key-67890",
            model: "dev-model",
          },
          knowledgeBase: { enabled: false },
        },
      ],
    },
  });
  const app = new WebotApplication({ settingsStore, logger: quiet, env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo" } });
  await app.initialize();
  await app.knowledgeBase.refreshLocalState();
  const web = createServer({ application: app, logger: quiet });
  const base = await listen(web.server, t);
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Sales account writes a custom AGENTS.md via /api/admin/agent?sourceId=sales
  const initialSalesDoc = await (await fetch(`${base}/api/admin/agent?sourceId=sales`)).json();
  assert.equal(initialSalesDoc.document.inherited, true);
  assert.equal(initialSalesDoc.document.custom, false);

  const savedSalesDoc = await (await fetch(`${base}/api/admin/agent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId: "sales", content: "# 销售专属策略\n仅回复报价相关问题。" }),
  })).json();
  assert.equal(savedSalesDoc.document.custom, true);

  // Verify provider invokes sales with sales AGENTS.md + sales KB + sales API key,
  // while dev inherits global AGENTS.md + has KB disabled + uses dev API key.
  const { provider } = app.providerFor(app.config);
  const salesReply = await provider.reply({
    caseId: "case-sales",
    message: { transport: "pad", sourceId: "sales", selfId: "wxid_sales", senderId: "u1", chatId: "u1", chatType: "private", text: "请问销售报价多少钱" },
    history: [],
  });
  assert.equal(salesReply.text, "ok:sales-model");
  assert.equal(capturedBodies[0].auth, "Bearer sales-secret-key-12345");
  assert.match(capturedBodies[0].body.messages[0].content, /销售专属策略/);
  assert.match(capturedBodies[0].body.messages[0].content, /9900/);
  assert.doesNotMatch(capturedBodies[0].body.messages[0].content, /全局通用文档/);

  const devReply = await provider.reply({
    caseId: "case-dev",
    message: { transport: "pad", sourceId: "dev", selfId: "wxid_dev", senderId: "u2", chatId: "u2", chatType: "private", text: "全局说明与销售报价" },
    history: [],
  });
  assert.equal(devReply.text, "ok:dev-model");
  assert.equal(capturedBodies[1].auth, "Bearer dev-secret-key-67890");
  assert.doesNotMatch(capturedBodies[1].body.messages[0].content, /销售专属策略/);
  assert.doesNotMatch(capturedBodies[1].body.messages[0].content, /9900/);
  assert.doesNotMatch(capturedBodies[1].body.messages[0].content, /全局通用文档/);

  // Updating per-account assistant/knowledgeBase applies dynamically without connector rebuild
  const currentSettings = app.settings();
  currentSettings.pad.sources[0].assistant.systemPrompt = "你是资深企业销售";
  const updateResult = await app.updateSettings(currentSettings);
  assert.equal(updateResult.apply.mode, "dynamic");
  // Secret preserved even though redacted in public settings
  assert.equal(app.config.pad.sources[0].assistant.llmApiKey, "sales-secret-key-12345");

  const tg = { transport: "telegram", sourceId: "sales" };
  const chat = (action, input = {}) => app.chats.request(action, { ...tg, ...input });
  const before = await chat("settings");
  assert.equal(before.agentPolicy, "");
  assert.equal(before.rules, undefined);
  assert.equal(before.knowledge.enabled, true);
  const saved = await chat("settings", { change: { agentPolicy: "# TG 专属策略", kbEnabled: false } });
  assert.equal(saved.knowledge.enabled, false);
  const adminDoc = await (await fetch(`${base}/api/admin/agent?${new URLSearchParams(tg)}`)).json();
  assert.match(adminDoc.document.content, /TG 专属策略/);
  const note = await chat("kb", { op: "save", title: "销售报价", content: "TG 专享价 188 元。" });
  const file = note.notes[0].file;
  assert.match((await chat("kb", { file })).document.content, /188/);
  assert.equal((await chat("settings")).knowledge.noteCount, 1);
  const tgSettings = app.settings().telegram;
  assert.equal(tgSettings.sources[0].knowledgeBase.localDir, app.accountKnowledgeDir(tg.sourceId, tg.transport));
  Object.assign(tgSettings.sources[0].knowledgeBase, { requireApproved: true, maxNotes: 1, maxCharsPerNote: 500 });
  assert.equal((await app.updateSettings({ telegram: tgSettings })).apply.mode, "dynamic");
  assert.equal(app.knowledgeConfigFor(app.config, tg).maxNotes, 1);
  const tgReply = () => app.providerFor(app.config).provider.reply({
    caseId: "case-telegram",
    message: { ...tg, chatType: "private", senderId: "tg:7", chatId: "tg:7", text: "全局说明与销售报价" },
    history: [],
  });
  assert.equal((await tgReply()).text, "ok:tg-model");
  const prompt = capturedBodies.at(-1).body.messages[0].content;
  assert.match(prompt, /TG 专属策略/);
  assert.match(prompt, /188/);
  assert.doesNotMatch(prompt, /销售专属策略|9900|全局通用文档/);
  assert.equal(app.knowledgeConfigFor(app.config, { transport: "pad", sourceId: "sales" }).localDir, salesKbDir);
  await chat("kb", { op: "delete", file });
  assert.equal((await chat("kb")).notes.length, 0);
  const clear = await fetch(`${base}/api/admin/agent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...tg, content: "", baseHash: adminDoc.document.hash }),
  });
  assert.equal((await clear.json()).document.inherited, true);
  assert.equal((await chat("settings")).agentPolicy, "");
  await app.updateSettings({ telegram: { sources: [{ id: tg.sourceId, knowledgeBase: {
    localDir: "", enabled: null, requireApproved: null, maxNotes: null, maxCharsPerNote: null,
  } }] } });
  assert.deepEqual(app.settings().telegram.sources[0].knowledgeBase, {});
  await tgReply();
  assert.match(capturedBodies.at(-1).body.messages[0].content, /全局通用文档/);
  assert.doesNotMatch(capturedBodies.at(-1).body.messages[0].content, /TG 专属策略|专享价/);
  assert.match((await app.agentDocument("sales", "pad")).content, /销售专属策略/);

  // Clearing sales AGENTS.md restores global inheritance
  const resetDoc = await (await fetch(`${base}/api/admin/agent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId: "sales", content: "", baseHash: savedSalesDoc.document.hash }),
  })).json();
  assert.equal(resetDoc.document.inherited, true);
  assert.equal(resetDoc.document.custom, false);
});

test("portal admin dynamically binds instances and scoped chat configures rules, AGENTS.md, and isolated KB", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-portal-dyn-"));
  const adminToken = "admin-secret-token-".repeat(3);
  const bindingToken = "binding-secret-token-".repeat(2);
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({ channels: ["pad"], pad: { sources: [] } });
  const app = new WebotApplication({
    settingsStore, logger: quiet,
    env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo", WEBOT_PORTAL_ADMIN_TOKEN: adminToken },
  });
  await app.initialize();
  const web = createServer({ application: app, logger: quiet });
  const base = await listen(web.server, t);
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  const upsert = await fetch(`${base}/api/portal-admin/bindings/upsert`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      instanceId: "inst-alpha-0001",
      selfId: "wxid_alpha",
      product: "personal",
      displayName: "销售客服号",
      nickname: "秋秋",
      userId: "alpha",
      apiUrl: "http://127.0.0.1:1/api",
      wsUrl: "ws://127.0.0.1:1/ws/wxid_alpha",
      accessToken: "gw-token-1",
      token: bindingToken,
    }),
  });
  assert.equal(upsert.status, 200);
  const scope = {
    Authorization: `Bearer ${bindingToken}`,
    "x-webot-instance": "inst-alpha-0001",
    "x-webot-account": "wxid_alpha",
    "x-webot-product": "personal",
  };

  const defaults = (userId, settings, token = adminToken) => fetch(`${base}/api/portal-admin/defaults`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ userId, operation: settings ? "save" : "read", settings }),
  });
  assert.equal((await defaults("alpha", null, bindingToken)).status, 403);
  assert.equal((await defaults("alpha", { replyMode: "invalid", systemPrompt: "" })).status, 400);
  const preset = { replyMode: "auto", systemPrompt: "", triggerMode: "default" };
  assert.deepEqual((await (await defaults("alpha")).json()).settings, preset);
  const account = app.chats.account("pad", (await upsert.json()).binding.sourceId);
  const current = () => app.chats.effective(account);
  assert.equal(current().autoRun && current().autoSend, true);
  const summary = async () => (await (await fetch(`${base}/api/portal-chat/accounts`, { headers: scope })).json()).accounts[0];
  assert.equal((await summary()).aiState, "auto");
  assert.equal((await summary()).triggerMode, "default");
  const texts = [], prompts = [];
  const api = await listen(httpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(JSON.parse(body).messages[0].content);
    res.end(JSON.stringify({ choices: [{ message: { content: "原样回复" } }] }));
  }), t);
  await app.portalTrialBackend("save", {
    mode: "openai-compatible", baseUrl: api, model: "mock", apiKey: "fixture-key",
    rechargeHint: "请联系平台增加额度", limit: 3,
  });
  await app.saveAgentDocument("称呼=「账号昵称」，首次={{firstReply}}");
  assert.doesNotMatch(JSON.stringify(await app.chats.request("settings", {}, account)), /称呼=/);
  app.caseManager.transports.pad.send = async (_, text) => { texts.push(text); return { ok: true }; };
  for (const [messageId, peer] of [["1", "alice"], ["2", "alice"], ["3", "bob"]]) {
    const received = await app.caseManager.receive({
      messageId, transport: "pad", sourceId: account.id, selfId: account.selfId, protocol: "gw",
      chatType: "private", chatId: peer, senderId: peer, conversationId: "private:" + peer,
      direction: "incoming", text: "你好", timestamp: Date.now(),
    });
    assert.equal(received.queued, true, JSON.stringify(received));
    await app.caseManager.runPromises.get(received.caseId);
  }
  assert.deepEqual(texts, ["原样回复", "原样回复", "原样回复"]);
  assert.deepEqual(prompts.map((p) => p.match(/称呼=「秋秋」，首次=(true|false)/)?.[1]), ["true", "false", "true"]);
  assert.equal((await app.chats.request("workers", {}, account)).quotaNotice, "请联系平台增加额度");
  const group = "group:room";
  assert.equal(current().triggerMode, "default");
  assert.equal(app.chats.effective(account, group).triggerMode, "default");
  const customized = {
    ...preset, triggerMode: "all", serviceChatIds: ["room"],
    triggerKeywords: ["报价"], allowedSenderIds: ["alice"], blockedSenderIds: ["blocked"],
  };
  assert.equal((await defaults("alpha", customized)).status, 200);
  assert.equal(current().triggerMode, "all");
  assert.equal((await summary()).selectedGroups, true);
  assert.equal(app.chats.effective(account, group).triggerMode, "all");
  const writeRules = async (change, conversation = "") => {
    const response = await fetch(routeForSettings, {
      method: "PUT", headers: { ...scope, "Content-Type": "application/json" },
      body: JSON.stringify({ change, conversation }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const routeForSettings = `${base}/api/portal-chat/settings`;
  const outside = "group:another";
  assert.equal((await writeRules({}, outside)).effective.triggerMode, "default");
  const service = await writeRules({ ignoredSenderIds: "bot1，bot2" }, group);
  assert.equal(service.effective.triggerMode, "all");
  assert.deepEqual(service.overrides.ignoredSenderIds, ["bot1", "bot2"]);
  assert.deepEqual(app.chats.effective(account, group).ignoredSenderIds, ["bot1", "bot2"]);
  assert.equal(app.chats.effective(account, outside).ignoredSenderIds, undefined);
  await writeRules({ triggerMode: "all" }, outside);
  assert.equal(app.chats.effective(account, outside).serviceChatIds, undefined);
  await writeRules({ triggerMode: null }, outside);
  await writeRules({ serviceChatIds: ["another"] });
  assert.equal((await writeRules({}, group)).effective.triggerMode, "default");
  assert.equal((await writeRules({}, outside)).effective.triggerMode, "all");
  await writeRules({ serviceChatIds: [] });
  assert.equal((await writeRules({}, group)).effective.triggerMode, "all");
  const accountForm = await writeRules({
    triggerMode: "default", triggerKeywords: "售后",
  });
  assert.equal(accountForm.globalDefaults.triggerMode, "all");
  assert.equal(accountForm.globalDefaults.serviceGroupCount, 1);
  assert.equal(accountForm.globalDefaults.serviceChatIds, undefined);
  assert.equal(accountForm.globalDefaults.hasGlobalBlocklist, true);
  assert.equal(accountForm.globalDefaults.globalLists, undefined);
  assert.equal(current().triggerMode, "default");
  const conv = await writeRules({ triggerMode: "allowlist", listStatus: "allowed" }, group);
  assert.equal(conv.effective.accountTriggerLabel, "全局自动回复");
  assert.equal(app.chats.effective(account, group).triggerMode, "allowlist");
  assert.equal(app.chats.effective(account, group).listStatus, "allowed");
  assert.equal(app.chats.effective(account, "group:another").triggerMode, "default");
  assert.deepEqual(app.chats.effective(account, "group:another").triggerKeywords, ["售后"]);
  await writeRules({ triggerMode: null, listStatus: null }, group);
  assert.equal(app.chats.effective(account, group).triggerMode, "default");
  await writeRules({ triggerMode: null });
  assert.equal(app.chats.effective(account, group).triggerMode, "all");
  assert.deepEqual(current().triggerKeywords, ["报价"]);
  const manual = { replyMode: "manual", systemPrompt: "我是「账号昵称」的助理" };
  assert.equal((await defaults("alpha", manual)).status, 200);
  assert.deepEqual((await (await defaults("beta")).json()).settings, preset);
  assert.equal(current().autoRun || current().autoSend, false);
  assert.equal(current().systemPrompt, manual.systemPrompt);

  // Update trigger rules & AGENTS.md through portal-chat settings
  const putSettings = await fetch(`${base}/api/portal-chat/settings`, {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      change: {
        mode: "antigravity",
        autoRun: true,
        autoSend: false,
        rules: {
          ignoreAllowlist: false,
          groupMentionAnywhere: true,
          triggerKeywords: "报价, 咨询",
          allowedSenderIds: "wxid_vip1",
        },
        agentPolicy: "# 销售规则\n热情回复客户报价咨询。",
      },
    }),
  });
  assert.equal(putSettings.status, 200);
  const s = await putSettings.json();
  assert.equal(current().autoRun, true);
  assert.equal(current().autoSend, false);
  assert.equal(s.rules.ignoreAllowlist, false);
  assert.deepEqual(s.rules.triggerKeywords, ["报价", "咨询"]);
  assert.deepEqual(s.rules.allowedSenderIds, ["wxid_vip1"]);
  assert.match(s.agentPolicy, /销售规则/);

  // The shortcut changes just this account's default. The rest of its AI settings survive.
  assert.equal((await summary()).aiState, "draft");
  const packetDefault = async () => (await summary()).autoReceiveRedPackets;
  assert.equal(await packetDefault(), false);
  const enabled = await writeRules({ rules: { autoReceiveRedPackets: true } });
  assert.equal(enabled.rules.autoReceiveRedPackets, true);
  assert.equal(await packetDefault(), true);
  assert.deepEqual(enabled.overrides, s.overrides);
  assert.deepEqual(enabled.rules.allowedSenderIds, s.rules.allowedSenderIds);
  assert.equal((await writeRules({}, outside)).effective.autoReceiveRedPackets, true);
  await writeRules({ rules: { autoReceiveRedPackets: false } });
  assert.equal(await packetDefault(), false);

  // Save & list isolated account KB note
  const saveKb = await fetch(`${base}/api/portal-chat/kb`, {
    method: "POST",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ op: "save", title: "价格表", content: "专业版 199 元/月" }),
  });
  assert.equal(saveKb.status, 200);
  const kbBody = await saveKb.json();
  assert.equal(kbBody.notes.length, 1);

  const source = app.config.pad.sources.find((entry) => entry.selfId === "wxid_alpha");
  source.keywordOnly = true;
  source.groupPolicies["vip@chatroom"] = {
    listenAll: true,
    mentionOnlySenderIds: ["owner"],
  };
  const conversation = `group:${source.id}:vip@chatroom`;
  const settingsUrl = `${base}/api/portal-chat/settings`;
  assert.equal((await fetch(settingsUrl, {
    method: "PUT", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ conversation, change: { groupTriggerRules: { triggerMode: "keyword" } } }),
  })).status, 403);
  for (const groupId of [conversation, "group:vip@chatroom"]) {
    const inherited = await (await fetch(`${settingsUrl}?conversation=${encodeURIComponent(groupId)}`, { headers: scope })).json();
    assert.equal(inherited.overrides.triggerMode, undefined);
    assert.equal(inherited.effective.triggerMode, "all");
    assert.equal(inherited.effective.accountTriggerLabel, "全部消息");
    assert.equal(inherited.effective.triggerDefaultSource, "group");
    assert.equal(inherited.effective.groupHasMentionOnlySenders, true);
  }

  const ordinaryGroup = await (await fetch(`${settingsUrl}?conversation=group%3Aremainder%40chatroom`, { headers: scope })).json();
  assert.equal(ordinaryGroup.effective.triggerDefaultSource, "account");
  assert.equal(ordinaryGroup.effective.accountTriggerLabel, "仅触发词");

  // Conversation-level triggerMode, triggerKeywords & autoReceiveRedPackets overrides
  const putConv = await fetch(`${base}/api/portal-chat/settings`, {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation,
      change: {
        triggerMode: "keyword",
        triggerKeywords: "报价, 续费",
        autoReceiveRedPackets: true,
      },
    }),
  });
  assert.equal(putConv.status, 200);
  const convData = await putConv.json();
  assert.equal(convData.overrides.triggerMode, "keyword");
  assert.equal(convData.effective.triggerMode, "keyword");
  assert.deepEqual(convData.overrides.triggerKeywords, ["报价", "续费"]);
  assert.equal(convData.overrides.autoReceiveRedPackets, true);
  assert.equal(convData.effective.autoReceiveRedPackets, true);
  assert.equal(convData.effective.supportsRedPackets, true);

  // Switching triggerMode away from keyword drops stale triggerKeywords
  const putConvAll = await fetch(`${base}/api/portal-chat/settings`, {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation,
      change: {
        triggerMode: "all",
        triggerKeywords: "报价",
        autoReceiveRedPackets: false,
      },
    }),
  });
  assert.equal(putConvAll.status, 200);
  const convAllData = await putConvAll.json();
  assert.equal(convAllData.overrides.triggerMode, "all");
  assert.equal(convAllData.overrides.triggerKeywords, undefined);
  assert.equal(convAllData.overrides.autoReceiveRedPackets, false);

  const resetTrigger = await fetch(settingsUrl, {
    method: "PUT",
    headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify({ conversation, change: { triggerMode: null } }),
  });
  assert.equal(resetTrigger.status, 200);
  const reset = await resetTrigger.json();
  assert.equal(reset.overrides.triggerMode, undefined);
  assert.equal(reset.effective.triggerMode, "all");

  // Remove binding disables the source
  const rem = await fetch(`${base}/api/portal-admin/bindings/remove`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ instanceId: "inst-alpha-0001" }),
  });
  assert.equal(rem.status, 200);
  const afterRemove = await fetch(`${base}/api/portal-chat/accounts`, { headers: scope });
  assert.equal(afterRemove.status, 403);
});

test("Portal binds two protocols for one identity independently, including after disable and restart", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-portal-isolation-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  const admin = "admin-fixture-".repeat(3);
  const selfId = "wxid_shared";
  const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(gateway, "listening");
  const connections = [];
  gateway.on("connection", (_, req) => connections.push(req.url));
  const legacy = { id: "old", selfId, enabled: false, accessToken: "archived", apiUrl: "https://old.invalid" };
  await settingsStore.save({ channels: ["pad"], pad: { sources: [legacy] } });
  const open = () => new WebotApplication({
    settingsStore, logger: quiet,
    env: { WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo", WEBOT_PORTAL_ADMIN_TOKEN: admin },
    fetchImpl: async () => Response.json({}),
  });
  let app = open();
  await app.initialize();
  t.after(async () => {
    await app.stopConnectors();
    for (const socket of gateway.clients) socket.terminate();
    gateway.close();
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const input = (node) => ({
    instanceId: "identical-prefix-" + node, selfId, product: "personal", displayName: "Support",
    apiUrl: `https://${node}.invalid/gw/api`,
    wsUrl: `ws://127.0.0.1:${gateway.address().port}/${node}/gw/ws/${selfId}`,
    accessToken: node + "-credential", token: node.repeat(32),
  });
  const bind = async (body, action = "upsert") => {
    const res = await fetch(`${base}/api/portal-admin/bindings/${action}`, {
      method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await res.json()).binding;
  };
  const mac = input("mac"), pad = input("pad");
  const [a, b] = await Promise.all([bind(mac), bind(pad)]);
  assert.notEqual(a.sourceId, b.sourceId);
  assert.notEqual(a.sourceId, legacy.id);
  assert.notEqual(b.sourceId, legacy.id);
  assert.equal(app.config.pad.sources.find((s) => s.id === legacy.id).accessToken, "archived");
  assert.notEqual(app.accountKnowledgeDir(a.sourceId), app.accountKnowledgeDir(b.sourceId));
  const scope = (item) => app.portalChatAccount(item.instanceId, item.token, selfId, item.product);
  assert.throws(() => scope({ ...mac, token: pad.token }), { statusCode: 403 });
  for (const [item, binding] of [[mac, a], [pad, b]]) {
    const source = app.transports.pad.source({ sourceId: binding.sourceId });
    assert.equal(source.accessToken, item.accessToken);
    assert.equal(source.wsUrl, item.wsUrl);
    assert.equal(source.apiUrl, item.apiUrl);
    assert.equal(scope(item).id, source.id);
    app.caseStore.ingestSyncedMessage({
      transport: "pad", protocol: "gw", sourceId: source.id, selfId, messageId: "same-id",
      chatId: "peer", senderId: "peer", conversationId: "private:peer", text: item.instanceId,
    });
  }
  app.caseStore.importDirectory([{
    sourceId: a.sourceId, entityId: "peer", entityType: "user", displayName: "Mac-only name",
    searchNames: ["Mac-only name"], origin: "contacts", lastSeen: Date.now(),
  }]);
  const history = (item) => app.chats.request("messages", { conversation: "private:peer" }, scope(item));
  assert.equal((await history(mac)).messages[0].sender, "Mac-only name");
  assert.equal((await history(pad)).messages[0].sender, "peer");
  const list = await app.chats.request("conversations", {}, scope(pad));
  assert.equal(list.conversations[0].text, pad.instanceId);
  assert.equal(list.conversations[0].name, "");
  const profiles = [mac, pad].map(({ instanceId, selfId, product }, i) => ({
    instanceId, selfId, product, userId: "owner", nickname: i ? "Pad" : "Mac",
  }));
  app.chats.managePortalDefaults({ operation: "sync", profiles });
  app.chats.managePortalDefaults({
    operation: "save", userId: "owner", settings: { replyMode: "draft", systemPrompt: "欢迎使用「账号昵称」" },
  });
  assert.equal(app.chats.effective(scope(mac)).systemPrompt, "欢迎使用「账号昵称」");
  assert.equal(app.chats.effective(scope(pad)).systemPrompt, "欢迎使用「账号昵称」");
  assert.equal(app.chats.effective(scope(pad)).autoSend, false);
  await app.chats.request("settings", {
    change: { autoRun: true, autoSend: true, systemPrompt: "仅 Mac" },
  }, scope(mac));
  assert.equal(app.chats.effective(scope(mac)).autoSend, true);
  assert.equal(app.chats.effective(scope(pad)).autoSend, false);
  const otherClient = app.padClients.find((c) => c.source.id === b.sourceId);
  assert.ok(otherClient);
  await app.startConnectors();
  await Promise.all(app.padClients.map((client) => once(client.socket, "open", { signal: AbortSignal.timeout(3000) })));
  assert.deepEqual(connections.sort(), ["/mac/gw/ws/wxid_shared?access_token=mac-credential",
    "/pad/gw/ws/wxid_shared?access_token=pad-credential"]);
  const otherSocket = otherClient.socket;
  await bind(mac, "remove");
  assert.throws(() => scope(mac), { statusCode: 403 });
  assert.equal(scope(pad).enabled, true);
  assert.equal(app.padClients[0], otherClient);
  assert.equal(otherClient.socket, otherSocket);
  assert.equal(otherClient.status().connected, true);
  assert.equal(app.padClients.length, 1);
  await app.stopConnectors();
  app.caseStore.close();
  app = open();
  await app.initialize();
  const rebound = await app.upsertPortalBinding({ ...mac, accessToken: "rotated" });
  assert.equal(rebound.sourceId, a.sourceId);
  assert.equal(app.chats.effective(scope(mac)).systemPrompt, "仅 Mac");
  assert.equal(app.chats.effective(scope(pad)).systemPrompt, "欢迎使用「账号昵称」");
  await app.chats.request("settings", {
    change: { autoRun: null, autoSend: null, systemPrompt: null },
  }, scope(mac));
  assert.equal(app.chats.effective(scope(mac)).systemPrompt, "欢迎使用「账号昵称」");
  assert.equal(app.chats.effective(scope(mac)).autoSend, false);
  assert.equal(app.transports.pad.source(a).accessToken, "rotated");
  assert.equal(app.transports.pad.source(b).accessToken, pad.accessToken);
  assert.deepEqual((await history(mac)).messages.map((m) => m.text), [mac.instanceId]);
  assert.deepEqual((await history(pad)).messages.map((m) => m.text), [pad.instanceId]);
});

test("an existing WeCom binding keeps its source when another instance uses the same account", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-portal-legacy-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  const first = {
    instanceId: "old-pad", selfId: "123456789", product: "wecom", token: "legacy".repeat(8),
    apiUrl: "https://pad.invalid/qw/api", wsUrl: "wss://pad.invalid/qw/ws/123456789", accessToken: "pad",
  };
  await settingsStore.save({ channels: ["pad"], pad: { sources: [{
    id: "old-source", selfId: first.selfId, protocol: "qw_pad", apiUrl: first.apiUrl,
    wsUrl: first.wsUrl, accessToken: first.accessToken, assistant: { systemPrompt: "pad only" },
  }] } });
  const app = new WebotApplication({
    settingsStore, logger: quiet, env: {
      WEBOT_DATA_DIR: directory, WEBOT_ASSISTANT: "echo",
      WEBOT_PORTAL_BINDINGS: JSON.stringify([{ ...first, sourceId: "old-source" }]),
    },
  });
  await app.initialize();
  t.after(async () => {
    app.caseStore.close();
    await rm(directory, { recursive: true, force: true });
  });
  const wecom = app.portalChatAccount(first.instanceId, first.token, first.selfId, first.product);
  assert.equal((await app.chats.request("accounts", {}, wecom)).accounts[0].autoReceiveRedPackets, undefined);
  assert.equal((await app.chats.request("settings", {}, wecom)).rules.supportsRedPackets, false);
  for (const input of [
    { change: { rules: { autoReceiveRedPackets: true } } },
    { conversation: "private:peer", change: { autoReceiveRedPackets: true } },
  ]) {
    await assert.rejects(app.chats.request("settings", input, wecom), { statusCode: 403 });
  }
  const second = { ...first, instanceId: "new-mac", token: "mac".repeat(16),
    apiUrl: "https://mac.invalid/qw/api", wsUrl: "wss://mac.invalid/qw/ws/123456789", accessToken: "mac" };
  const other = await app.upsertPortalBinding(second);
  assert.notEqual(other.sourceId, "old-source");
  assert.equal(app.transports.pad.source(other).assistant.systemPrompt, undefined);
  await app.removePortalBinding(first.instanceId);
  assert.throws(() => app.portalChatAccount(first.instanceId, first.token, first.selfId, first.product), { statusCode: 403 });
  assert.equal(app.transports.pad.source(other).accessToken, "mac");
  const restored = await app.upsertPortalBinding(first);
  assert.equal(restored.sourceId, "old-source");
  assert.equal(app.transports.pad.source(restored).assistant.systemPrompt, "pad only");
});
