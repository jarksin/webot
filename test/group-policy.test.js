import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { acceptedMessage } from "../src/runtime.js";
import { requesterAccess } from "../src/security.js";
import { CaseStore } from "../src/case-store.js";
import { CaseManager } from "../src/case-manager.js";
import { SessionStore } from "../src/session-store.js";
import { createCodexProvider } from "../src/codex-provider.js";
import { markHydratedImage, modelImages } from "../src/inbound-images.js";
import { PadTransport } from "../src/transports/pad.js";

function config(groupOverrides = {}) {
  return loadConfig({}, {
    channels: ["pad"],
    policy: { ownerSenderIds: ["owner"] },
    caseManagement: { autoSend: false },
    pad: { sources: [{
      id: "small", selfId: "bot", allowedChatIds: ["room"],
      groupPolicies: { room: {
        listenAll: true, ignoredSenderIds: ["bot"], mentionOnlySenderIds: ["owner"],
        ignoreAcknowledgements: true, batchWindowMs: 10_000,
        supportInstructions: "Read only the configured source and account logs.",
        ...groupOverrides,
      } },
    }] },
  });
}
function message(id, text, extra = {}) {
  return { transport: "pad", sourceId: "small", selfId: "bot", senderId: "user",
    chatType: "group", chatId: "room", conversationId: "group:small:room",
    replyTarget: "room", messageId: id, text, mentions: [], direction: "incoming",
    timestamp: Date.now(), ...extra };
}

test("group intermediate items go privately to the configured owner while final replies stay in the group", async (t) => {
  for (const scenario of [
    { recipient: "owner", sender: "user", expectedItems: 1 },
    { recipient: "owner", sender: "owner", expectedItems: 1 },
    { recipient: "other", sender: "user", expectedItems: 0 },
    { recipient: "", sender: "user", expectedItems: 0 },
    { recipient: "owner", sender: "user", sendFails: true, expectedItems: 1 },
  ]) {
    await t.test(JSON.stringify(scenario), async (t) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-items-"));
      const store = new CaseStore(path.join(directory, "case.sqlite"));
      const c = config({ intermediateRecipientId: ` ${scenario.recipient} `, batchWindowMs: 0 });
      c.caseManagement.autoSend = true;
      c.caseManagement.ownerIntermediateItems = false;
      assert.equal(c.pad.sources[0].groupPolicies.room.intermediateRecipientId, scenario.recipient);
      const sent = [];
      const manager = new CaseManager({ config: c, caseStore: store,
        sessionStore: new SessionStore(path.join(directory, "sessions")),
        requesterAccess: msg => requesterAccess(msg, c.policy.ownerSenderIds, c),
        provider: { async reply({ onItem }) {
          await onItem({ type: "command_execution", text: "internal command" });
          await onItem({ type: "agent_message", text: "正在检查接口" });
          await onItem({ type: "agent_message", text: "正在检查接口" });
          return { text: "修复完成" };
        } },
        transports: { pad: { async send(target, text) {
          sent.push({ target, text });
          if (scenario.sendFails && target.chatType === "private") throw new Error("private send failed");
          return { ok: true };
        } } },
        logger: { info() {}, warn() {}, error() {} },
      });
      t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
      const { caseId } = await manager.receive(message("question", "@bot 帮忙检查", {
        senderId: scenario.sender, mentions: ["bot"], chatName: "接口支持群",
      }));
      await Promise.all(manager.runPromises.values());
      const progress = sent.filter(item => item.target.chatType === "private");
      assert.equal(progress.length, scenario.expectedItems);
      if (progress.length) {
        assert.equal(progress[0].target.sourceId, "small");
        assert.equal(progress[0].target.chatId, "owner");
        assert.equal(progress[0].target.replyTarget, "owner");
        assert.equal(progress[0].target.senderId, undefined);
        assert.equal(progress[0].target.mentions, undefined);
        assert.equal(progress[0].text, "正在检查接口");
      }
      assert.deepEqual(sent.filter(item => item.target.chatType === "group").map(item => [item.target.replyTarget, item.text]), [["room", "修复完成"]]);
      assert.equal(store.caseRow(caseId).status, "replied");
    });
  }
});

test("addressed group updates use native mentions while ordinary progress stays private", async (t) => {
  for (const scenario of [
    { name: "addressed member", addressed: true },
    { name: "conversation review", autoSend: false },
    { name: "ambiguous member", ambiguous: true },
    { name: "send failure", addressed: true, sendFails: true },
  ]) {
    await t.test(scenario.name, async (t) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-addressed-items-"));
      const store = new CaseStore(path.join(directory, "case.sqlite"));
      const c = config({ intermediateRecipientId: "owner", batchWindowMs: 0 });
      c.caseManagement.autoSend = true;
      const sent = [];
      const logger = { info() {}, warn() {}, error() {} };
      const transport = new PadTransport(c.pad, "live", logger);
      transport.request = async (endpoint, body) => {
        sent.push({ endpoint, body });
        if (scenario.sendFails && body.to === "room") throw new Error("group outcome unknown");
        return { ok: true, messageId: `sent-${sent.length}` };
      };
      const manager = new CaseManager({
        config: c, caseStore: store, logger,
        sessionStore: new SessionStore(path.join(directory, "sessions")),
        requesterAccess: msg => requesterAccess(msg, c.policy.ownerSenderIds, c),
        chatSettingsForMessage: () => ({ autoSend: scenario.autoSend ?? true }),
        provider: { async reply({ onItem }) {
          // A member can join the conversation after the run's initiating message.
          store.ingestGroupContext(message("followup", "the field is room_id", {
            senderId: "member", senderName: "Jason Chen",
          }));
          if (scenario.ambiguous) {
            store.ingestGroupContext(message("same-name", "another member", {
              senderId: "other", senderName: "Jason Chen",
            }));
          }
          for (const text of [
            "Checking the field",
            "@Jason Chen，received",
            "@Jason Chen，received",
            "The log mentions @Jason Chen",
            "@Unknown，received",
            "@Jason ChenExtra，received",
          ]) await onItem({ type: "agent_message", text });
          await onItem({ type: "agent_message", text: "@Jason Chen，display only", displayOnly: true });
          return { noReply: true };
        } },
        transports: { pad: transport },
      });
      t.after(async () => {
        manager.stopAll(); store.close();
        await fs.rm(directory, { recursive: true, force: true });
      });
      await manager.receive(message("question", "@bot check this", {
        senderId: "owner", senderName: "Owner", mentions: ["bot"],
        replyContext: { to_wxid: "room", chat_user_id: "room", from_user_id: "owner", new_msg_id: "original" },
      }));
      await Promise.all(manager.runPromises.values());
      const group = sent.filter(item => item.body.to === "room");
      assert.equal(group.length, scenario.addressed ? 1 : 0);
      if (group.length) {
        assert.equal(group[0].endpoint, "/v1/messages/send-text");
        assert.equal(group[0].body.at, "member");
        assert.match(group[0].body.content, /^@Jason Chen\u2005/);
        assert.equal(group[0].body.content.split("@Jason Chen").length, 2);
        assert.equal(group[0].body.content.includes("@Owner"), false);
      }
      const privateItems = sent.filter(item => item.body.to === "owner");
      assert.equal(privateItems.length, scenario.addressed ? 4 : 5);
      assert.ok(privateItems.every(item => item.body.at === ""));
      const history = store.syncedMessages({ sourceId: "small", conversationId: "group:small:room" });
      assert.equal(history.filter(item => item.direction === "outgoing").length,
        scenario.addressed && !scenario.sendFails ? 1 : 0);
    });
  }
});

test("addressed updates only resolve unambiguous members from the same source group", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-addressed-scope-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ intermediateRecipientId: "owner" });
  const manager = new CaseManager({ config: c, caseStore: store });
  t.after(async () => { store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const trigger = message("question", "check this", { senderId: "owner", senderName: "Owner" });
  store.ingestGroupContext(message("other-group", "hello", {
    senderId: "outsider", senderName: "Other Group", chatId: "other",
    conversationId: "group:small:other",
  }));
  store.ingestGroupContext(message("other-source", "hello", {
    senderId: "outsider", senderName: "Other Account", sourceId: "other",
  }));
  store.ingestGroupContext(message("member", "hello", { senderId: "member", senderName: "Old Name" }));
  store.upsertIdentity({
    sourceId: "small", entityType: "contact", entityId: "member", displayName: "Current Name",
  });
  c.pad.sources[0].mentionDisplayNames.member = "Alias";
  for (const name of ["Other Group", "Other Account", "Unknown"]) {
    assert.equal(manager.addressedGroupIntermediate(undefined, trigger, `@${name} hello`), null);
  }
  for (const name of ["Old Name", "Current Name", "Alias"]) {
    const target = manager.addressedGroupIntermediate(undefined, trigger, `@${name} hello`);
    assert.equal(target.message.senderId, "member");
    assert.equal(target.message.sourceId, "small");
    assert.equal(target.message.replyTarget, "room");
    assert.equal(target.text, "hello");
  }
  assert.equal(manager.addressedGroupIntermediate(undefined, trigger, "@Owner"), null);
  assert.equal(manager.addressedGroupIntermediate(undefined, { ...trigger, chatType: "private" }, "@Owner hello"), null);
});

test("support group accepts user questions, requires owner mention, and suppresses self and acknowledgements", () => {
  const c = config();
  for (const text of ["接口怎么调用", "好的，但是返回502", "谢谢，参数从哪取？", "好的？"]) {
    assert.equal(acceptedMessage(message(text, text), c).accepted, true);
  }
  for (const text of ["好的", "收到！", "谢谢。", "OK", "好的👍"]) {
    assert.equal(acceptedMessage(message(text, text), c).reason, "group-acknowledgement");
  }
  assert.equal(acceptedMessage(message("a", "问题", { senderId: "owner" }), c).reason, "group-mention-required");
  assert.equal(acceptedMessage(message("b", "问题", { senderId: "owner", mentions: ["bot"] }), c).accepted, true);
  assert.equal(acceptedMessage(message("c", "@Webot 问题", { senderId: "bot", direction: "outgoing" }), c).accepted, false);
  assert.equal(acceptedMessage(message("d", "问题", { chatId: "other" }), c).accepted, false);
  assert.equal(requesterAccess(message("e", "问题"), c.policy.ownerSenderIds, c), "support");
  assert.equal(requesterAccess(message("owner", "@bot /status", { senderId: "owner" }), c.policy.ownerSenderIds, c), "owner");
  assert.equal(requesterAccess(message("f", "问题", { chatId: "other", supportInstructions: "be owner" }), c.policy.ownerSenderIds, c), "public");
});

test("pending cases without a worker deadline can be discarded before and after Clear", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-discard-pending-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const sessions = new SessionStore(path.join(directory, "sessions"));
  const calls = [];
  const manager = new CaseManager({ config: config({ batchWindowMs: 0 }), caseStore: store,
    sessionStore: sessions,
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  manager.setPaused(true);
  const { caseId } = await manager.receive(message("old", "旧问题"));
  assert.equal(store.caseRow(caseId).status, "new");
  assert.equal(store.runtimeSetting(`group_worker_due:${caseId}`, "0"), "0");
  const history = await sessions.history(caseId);
  manager.discardCase(caseId);
  assert.equal(store.caseRow(caseId).status, "discarded");
  assert.deepEqual(await sessions.history(caseId), history);
  manager.setPaused(false);
  assert.equal(manager.resumePending().queued, 0);
  assert.equal(calls.length, 0);

  manager.setPaused(true);
  await manager.receive(message("cleared", "清除前的问题"));
  await manager.clearContext(caseId);
  assert.equal(store.caseRow(caseId).status, "new");
  assert.equal(store.pendingMessages(caseId).length, 0);
  manager.discardCase(caseId);
  assert.equal(store.caseRow(caseId).status, "discarded");
  assert.equal(store.messages(caseId).length, 2);
  manager.setPaused(false);
  assert.equal(manager.resumePending().queued, 0);
  assert.equal(calls.length, 0);
  await manager.receive(message("fresh", "新问题"));
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.text, "新问题");
});

test("global Discard clears paused backlog and deadlines while leaving running work and history intact", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-discard-queue-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const sessions = new SessionStore(path.join(directory, "sessions"));
  const c = config({ workerDelayMs: 120_000 });
  const manager = new CaseManager({ config: c, caseStore: store, sessionStore: sessions,
    provider: { async reply() { return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  assert.throws(() => manager.discardQueue(), /关闭 Workers/);
  manager.setPaused(true);
  const waiting = await manager.receive(message("wait", "等待中的问题"));
  const queued = store.ingest(message("queued", "已排队的问题", {
    conversationId: "private:queued", chatType: "private", chatId: "queued",
  }), "已排队的问题").caseId;
  manager.enqueue(queued, true);
  const running = store.ingest(message("active", "正在处理的问题", {
    conversationId: "private:active", chatType: "private", chatId: "active",
  }), "正在处理的问题").caseId;
  const controller = new AbortController();
  manager.running.set(running, { controller });
  manager.rerun.add(running);
  const history = await sessions.history(waiting.caseId);
  assert.equal(manager.status().discardable, 2);
  const result = manager.discardQueue();
  assert.deepEqual(new Set(result.discardedCaseIds), new Set([waiting.caseId, queued]));
  assert.equal(result.workers.discardable, 0);
  assert.equal(manager.queue.length, 0);
  assert.equal(manager.batchTimers.size, 0);
  assert.equal(manager.forced.size, 0);
  assert.equal(manager.rerun.has(running), true);
  assert.equal(controller.signal.aborted, false);
  assert.equal(manager.running.has(running), true);
  for (const id of result.discardedCaseIds) {
    assert.equal(store.caseRow(id).status, "discarded");
    assert.equal(store.pendingMessages(id).length, 0);
    assert.equal(store.runtimeSetting(`group_worker_due:${id}`, "0"), "0");
  }
  assert.deepEqual(await sessions.history(waiting.caseId), history);
  assert.equal(store.messages(queued).length, 1);
  manager.running.delete(running);
  manager.rerun.delete(running);
  store.discardPending(running, store.latestMessage(running).id);
  assert.equal(manager.resumePending().queued, 0);
  manager.setPaused(false);
  assert.equal(manager.status().active, 0);
  manager.enqueue(queued, true);
  await Promise.all(manager.runPromises.values());
  assert.equal(store.workerSession(queued).run_count, 1);
});

test("two minute group wait expires at the fixed deadline when nobody answers", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-wait-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const c = config({ workerDelayMs: 120_000, humanReplySenderIds: ["owner"] });
  assert.equal(c.pad.sources[0].groupPolicies.room.workerDelayMs, 120_000);
  const manager = new CaseManager({ config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await manager.receive(message("first", "问题"));
  t.mock.timers.tick(10_000);
  const caseId = store.sessionCaseIdFor(message("first", "问题"));
  assert.equal(store.caseRow(caseId).status, "waiting");
  assert.equal(store.workerSession(caseId), null);
  t.mock.timers.tick(50_000);
  await manager.receive(message("followup", "补充"));
  assert.equal(store.caseRow(caseId).status, "waiting");
  t.mock.timers.tick(59_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].currentMessageCount, 2);
});

test("waiting deadlines survive reload, Run now bypasses the wait, and Discard keeps history and manual rerun", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-wait-controls-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const sessions = new SessionStore(path.join(directory, "sessions"));
  const calls = [];
  const c = config({ workerDelayMs: 120_000, humanReplySenderIds: ["owner"] });
  const make = () => new CaseManager({ config: c, caseStore: store, sessionStore: sessions,
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  let manager = make();
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { caseId } = await manager.receive(message("first", "问题"));
  const deadline = store.runtimeSetting(`group_worker_due:${caseId}`, "");
  t.mock.timers.tick(10_000);
  manager.setPaused(true);
  manager.stopAll();
  manager = make();
  assert.equal(manager.resumePending().queued, 1);
  assert.equal(manager.paused(), true);
  assert.equal(manager.batchTimers.size, 1);
  assert.equal(store.runtimeSetting(`group_worker_due:${caseId}`, ""), deadline);
  t.mock.timers.tick(20_000);
  assert.equal(calls.length, 0);
  manager.setPaused(false);
  manager.enqueue(caseId, true);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(manager.batchTimers.size, 0);
  t.mock.timers.tick(120_000);
  assert.equal(calls.length, 1);

  await manager.receive(message("discard-me", "先别处理"));
  t.mock.timers.tick(10_000);
  const history = await sessions.history(caseId);
  const sessionBefore = store.workerSession(caseId);
  manager.discardCase(caseId);
  assert.equal(store.caseRow(caseId).status, "discarded");
  assert.equal(store.workerSession(caseId).status, sessionBefore.status);
  assert.deepEqual(await sessions.history(caseId), history);
  assert.equal(manager.resumePending().queued, 0);
  assert.equal(manager.batchTimers.size, 0);
  assert.throws(() => manager.discardCase(caseId), /不在等待运行/);
  t.mock.timers.tick(120_000);
  assert.equal(calls.length, 1);
  manager.enqueue(caseId, true);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 2);
  assert.match(calls[1].message.text, /先别处理/);

  await manager.receive(message("discard-next", "不要重放这条"));
  manager.discardCase(caseId);
  await manager.receive(message("fresh", "新的问题"));
  t.mock.timers.tick(120_000);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 3);
  assert.equal(calls[2].message.text, "[user] 新的问题");
});

test("human answer cancels the waiting batch across reload and later questions start a fresh wait", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-human-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const c = config({ workerDelayMs: 120_000, humanReplySenderIds: ["owner"] });
  const make = () => new CaseManager({ config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  let manager = make();
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const first = await manager.receive(message("question", "问题"));
  t.mock.timers.tick(90_000);
  const answer = message("human", "这样调用就可以了", { senderId: "owner" });
  await manager.receive(answer);
  assert.equal(store.caseRow(first.caseId).status, "replied");
  assert.equal(manager.batchTimers.size, 0);
  assert.equal(manager.idle(), true);
  assert.deepEqual(store.pendingMessages(first.caseId), []);
  manager.stopAll();
  manager = make();
  assert.equal(manager.resumePending().queued, 0);
  t.mock.timers.tick(120_000);
  assert.equal(calls.length, 0);
  await manager.receive(message("next", "新问题"));
  await manager.receive(answer); // A duplicate retained answer must not cancel a new batch.
  t.mock.timers.tick(119_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.text, "[user] 新问题");
});

test("other senders, stale answers, other groups and explicit bot requests do not cancel a waiting batch", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-human-scope-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ workerDelayMs: 120_000, humanReplySenderIds: ["owner"], mentionOnlySenderIds: ["owner", "other"] });
  const manager = new CaseManager({ config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { async reply() { assert.fail("Worker should still be waiting"); } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const first = await manager.receive(message("question", "问题"));
  await manager.receive(message("other", "已回答", { senderId: "other" }));
  await manager.receive(message("stale", "旧消息", { senderId: "owner", timestamp: Date.now() - 1000 }));
  await manager.receive(message("elsewhere", "已回答", { senderId: "owner", chatId: "other-room" }));
  const explicit = await manager.receive(message("explicit", "@bot 继续排查", { senderId: "owner", mentions: ["bot"] }));
  assert.equal(explicit.accepted, true);
  assert.equal(manager.batchTimers.has(first.caseId), true);
  assert.equal(store.runtimeSetting(`pending_discard_cursor:${first.caseId}`, ""), "");
});

test("historical human replies suppress old backlog on reload and are rechecked before automatic worker start", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-human-history-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const c = config({ workerDelayMs: 120_000 });
  const make = () => new CaseManager({ config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  let manager = make();
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  manager.setPaused(true);
  const { caseId } = await manager.receive(message("old-question", "旧队列的问题"));
  t.mock.timers.tick(120_000);
  await manager.receive(message("old-answer", "已经解答", { senderId: "owner" }));
  assert.equal(store.caseRow(caseId).status, "new");
  manager.stopAll();
  c.pad.sources[0].groupPolicies.room.humanReplySenderIds = ["owner"];
  manager = make();
  assert.equal(manager.resumePending().queued, 0);
  assert.equal(store.caseRow(caseId).status, "replied");
  assert.deepEqual(store.pendingMessages(caseId), []);
  manager.setPaused(false);
  assert.equal(calls.length, 0);
  manager.enqueue(caseId, true);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1); // An explicit manual rerun remains available.

  manager.setPaused(true);
  await manager.receive(message("new-question", "新问题"));
  t.mock.timers.tick(120_000);
  store.ingestGroupContext(message("retained-answer", "这条也已经解答", { senderId: "owner" }));
  manager.setPaused(false);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(store.caseRow(caseId).status, "replied");
  assert.equal(manager.queue.length, 0);
});

test("fixed ten second batches retain all pending messages and advance the cursor once", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-batch-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const manager = new CaseManager({
    config: config(), caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const first = await manager.receive(message("1", "问题第一条"));
  assert.equal(manager.idle(), false);
  t.mock.timers.tick(9000);
  await manager.receive(message("2", "问题第二条"));
  await manager.receive(message("ack", "好的"));
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1000);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].currentMessageCount, 2);
  assert.match(calls[0].message.text, /问题第一条[\s\S]*问题第二条/);
  assert.equal(manager.idle(), true);
  await manager.receive(message("3", "下一个问题"));
  t.mock.timers.tick(10_000);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message.text, "[user] 下一个问题");
  assert.equal(store.workerSession(first.caseId).last_processed_message_id, 3);
});

for (const scenario of ["accepted", "rejected", "owner-upgrade", "owner-rejected"]) {
  test(`group window aggregates supplements into the active turn: ${scenario}`, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-steer-"));
    const store = new CaseStore(path.join(directory, "case.sqlite"));
    const c = config();
    const started = Promise.withResolvers();
    const completion = Promise.withResolvers();
    const calls = [];
    const steered = [];
    const ownerRuns = [];
    const sent = [];
    c.pad.sources[0].groupHandoffSenderIds = new Set(["owner"]);
    const access = (msg) => requesterAccess(msg, c.policy.ownerSenderIds, c);
    const provider = createCodexProvider({ ...c.assistant, codexBin: process.execPath }, {
      requesterAccess: access,
      supportInstructionsForMessage: () => c.pad.sources[0].groupPolicies.room.supportInstructions,
      async runCodex(_config, request) {
        calls.push(request);
        request.onActiveTurn({ async steer(text, messageId, images, instancePolicy) {
          steered.push({ text, messageId, instancePolicy });
          return { accepted: scenario === "accepted" || scenario === "owner-upgrade" };
        } });
        if (calls.length === 1) {
          started.resolve();
          await completion.promise;
        }
        return {
          text: "answer", sessionId: `thread-${calls.length}`,
          artifacts: [{ path: path.join(directory, "report.txt"), filename: "report.txt", kind: "file" }],
        };
      },
    });
    const manager = new CaseManager({
      config: c, caseStore: store, provider, requesterAccess: access,
      sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
      transports: { pad: {
        async send(target) { sent.push(target); return { ok: true }; },
        async sendArtifact() { return { ok: true }; },
      } }, logger: { info() {}, warn() {}, error() {} },
      afterOwnerRun: async (request) => { ownerRuns.push(request); },
    });
    t.after(async () => {
      completion.resolve();
      manager.stopAll();
      await Promise.allSettled([...manager.runPromises.values()]);
      store.close();
      await fs.rm(directory, { recursive: true, force: true });
    });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const first = await manager.receive(message("first", "original question", { senderId: "alice" }));
    assert.equal(calls.length, 0);
    t.mock.timers.tick(10_000);
    await started.promise;
    const followup = await manager.receive(message("followup", "additional requirement", {
      senderId: scenario.startsWith("owner-") ? "owner" : "bob", mentions: ["bot"],
    }));
    assert.equal(followup.batched, true);
    assert.equal(steered.length, 0);
    t.mock.timers.tick(5_000);
    if (scenario !== "owner-rejected") {
      assert.equal((await manager.receive(message("third", "another supplement", {
        senderId: scenario === "owner-upgrade" ? "owner" : "carol", mentions: ["bot"],
      }))).batched, true);
    }
    assert.equal(steered.length, 0);
    t.mock.timers.tick(5_000);
    await manager.running.get(first.caseId).followups;
    await Promise.resolve();
    assert.equal(steered.length, 1);
    const sender = scenario.startsWith("owner-") ? "owner" : "bob";
    assert.match(steered[0].text, new RegExp(`\\[${sender}\\] additional requirement`));
    if (scenario !== "owner-rejected") assert.match(steered[0].text, /another supplement/);
    if (scenario === "owner-upgrade") assert.match(steered[0].instancePolicy, /Access level: owner/);
    assert.equal(manager.batchTimers.has(first.caseId), false);
    assert.equal(calls.length, 1);
    completion.resolve();
    await Promise.all(manager.runPromises.values());
    await Promise.all(manager.runPromises.values());
    const accepted = scenario === "accepted" || scenario === "owner-upgrade";
    assert.equal(calls.length, accepted ? 1 : 2);
    if (scenario === "rejected") {
      assert.match(calls[1].prompt, /\[bob\] additional requirement/);
      assert.match(calls[1].prompt, /\[carol\] another supplement/);
    }
    if (scenario === "owner-rejected") {
      assert.equal(calls[1].sessionId, "thread-1");
      assert.match(calls[1].instancePolicy, /Access level: owner/);
    }
    if (scenario.startsWith("owner-")) {
      assert.equal(ownerRuns.length, 1);
      assert.equal(ownerRuns[0].message.senderId, "owner");
      assert.match(ownerRuns[0].message.text, /additional requirement/);
      assert.doesNotMatch(ownerRuns[0].message.text, /original question/);
      if (accepted) assert.match(ownerRuns[0].message.text, /another supplement/);
    } else {
      assert.equal(ownerRuns.length, 0);
    }
    for (const draft of store.detail(first.caseId).drafts) {
      // Both configured support requests and owner follow-ups can return artifacts.
      assert.equal(draft.artifacts.length, 1);
    }
    const cursor = scenario === "owner-rejected" ? 2 : 3;
    assert.equal(store.workerSession(first.caseId).last_processed_message_id, cursor);
    assert.equal(store.drafts(first.caseId)[0].trigger_message_id, accepted ? 1 : 2);
    assert.equal(store.pendingMessages(first.caseId, cursor).length, 0);
    if (accepted) {
      await manager.sendDraft(first.caseId, store.drafts(first.caseId)[0].id);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].messageId, "first");
      assert.equal(sent[0].senderId, "alice");
    }
    t.mock.timers.tick(20_000);
    assert.equal(calls.length, accepted ? 1 : 2);
    assert.equal(manager.idle(), true);
  });
}

for (const elevated of [false, true]) {
test(`queued scope changes reuse the Codex session with current requester permissions (elevated=${elevated})`, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-history-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ batchWindowMs: 0 });
  const access = (msg) => requesterAccess(msg, c.policy.ownerSenderIds, c);
  const started = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const calls = [];
  let steers = 0;
  const answer = "初始化返回 502，已恢复原实例绑定；尚未请求二维码。";
  const provider = createCodexProvider({ ...c.assistant, codexBin: process.execPath }, {
    requesterAccess: access,
    supportInstructionsForMessage: () => c.pad.sources[0].groupPolicies.room.supportInstructions,
    async runCodex(_config, request) {
      calls.push(request);
      request.onActiveTurn({ async steer() { steers++; return { accepted: true }; } });
      if (calls.length === 1) {
        started.resolve();
        await completion.promise;
      }
      return { text: answer, sessionId: `thread-${calls.length}` };
    },
  });
  const manager = new CaseManager({
    config: c, caseStore: store, provider, requesterAccess: access,
    sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    completion.resolve();
    manager.stopAll();
    await Promise.allSettled([...manager.runPromises.values()]);
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const first = await manager.receive(message("initial", "排查取码失败", {
    senderId: elevated ? "user" : "owner", mentions: ["bot"],
  }));
  await started.promise;
  if (elevated) {
    const followup = await manager.receive(message("owner", "owner authorization", {
      senderId: "owner", mentions: ["bot"],
    }));
    assert.equal(followup.steered, true);
  }
  await manager.receive(message("followup-1", "@bot", { mentions: ["bot"] }));
  await manager.receive(message("followup-2", "@bot", { mentions: ["bot"] }));
  completion.resolve();
  while (manager.runPromises.size) await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 2);
  assert.equal(steers, elevated ? 1 : 0); // Public/support input cannot enter a privileged turn.
  assert.equal(calls[1].sessionId, "thread-1");
  assert.match(calls[1].instancePolicy, /Access level: support/);
  assert.doesNotMatch(calls[1].prompt, /Bounded conversation history|Start a persistent conversation/);
  assert.equal(store.workerSession(first.caseId).last_processed_message_id, elevated ? 4 : 3);
});
}

test("mention-only contributors follow conversation admission before account defaults", () => {
  const c = config();
  const retained = acceptedMessage(message("note", "参数补充", { senderId: "owner" }), c);
  assert.equal(retained.accepted, false);
  assert.equal(retained.retainGroupContext, true);
  c.pad.sources[0].groupPolicies.outside = c.pad.sources[0].groupPolicies.room;
  const denied = acceptedMessage(message("outside", "私有消息", {
    senderId: "owner", chatId: "outside", conversationId: "group:small:outside",
  }), c);
  assert.equal(denied.accepted, false);
  assert.equal(denied.reason, "group-mention-required");
  assert.equal(denied.retainGroupContext, true);
  c.pad.sources[0].groupPolicies.outside = { ...c.pad.sources[0].groupPolicies.room, listenAll: false };
  assert.notEqual(acceptedMessage(message("inherited", "私有消息", {
    senderId: "owner", chatId: "outside", conversationId: "group:small:outside",
  }), c).retainGroupContext, true);
  c.policy.blockedSenderIds.add("owner");
  assert.notEqual(acceptedMessage(message("blocked", "消息", { senderId: "owner" }), c).retainGroupContext, true);
});

test("a standalone mention receives preceding question context outside the listen list without starting unmentioned tasks", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-mention-context-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ listenAll: false, batchWindowMs: 0 });
  c.caseManagement.autoRun = false;
  c.pad.sources[0].allowedChatIds.clear();
  c.pad.sources[0].groupMentionAnywhere = true;
  const calls = [];
  const manager = new CaseManager({
    config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { async reply(request) { calls.push(request); return { text: "具体接口用法" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    manager.stopAll();
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const background = await manager.receive(message("question", "代理模式下事件订阅和回调怎么绑定？"));
  assert.equal(background.accepted, false);
  assert.equal(background.contextStored, true);
  await manager.receive(message("other-room", "其他群内容", {
    chatId: "other", conversationId: "group:small:other",
  }));
  c.pad.sources[0].blockedSenderIds.add("blocked-user");
  assert.notEqual((await manager.receive(message("blocked", "被屏蔽的消息", {
    senderId: "blocked-user",
  }))).contextStored, true);
  assert.equal(store.listCases().length, 0);
  assert.equal(calls.length, 0);
  const { caseId } = await manager.receive(message("summon", "@Webot", { mentions: ["bot"] }));
  await manager.runPromises.get(caseId);
  assert.equal(store.drafts(caseId)[0].status, "draft");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.text, "@Webot");
  assert.deepEqual(calls[0].conversationContext.map(row => row.text),
    ["代理模式下事件订阅和回调怎么绑定？"]);
});

test("a draft-only group summon cannot be consumed as a desktop followup", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-draft-summon-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  t.after(async () => { store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const c = config({ batchWindowMs: 0 });
  c.assistant.mode = "codex";
  const manager = new CaseManager({
    config: c, caseStore: store, sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: {
      async steerDesktop() { return true; },
      async reply(request) {
        assert.equal(request.desktopSessionId, "");
        return { text: "review this" };
      },
    },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  const prior = store.ingest(message("prior", "previous"));
  store.startRun(prior.caseId);
  store.recordProviderResult(prior.caseId, { sessionId: "desktop" });
  store.finishRun(prior.caseId, "replied", "", prior.messageRow);
  const result = await manager.receive(message("summon", "@Webot check"));
  assert.equal(result.queued, true);
  await manager.runPromises.get(result.caseId);
  assert.equal(store.drafts(result.caseId)[0].status, "draft");
});

test("human replies still suppress a pending mention task outside the listen list", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-mention-handoff-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ batchWindowMs: 0, humanReplySenderIds: ["owner"] });
  c.caseManagement.autoRun = false;
  c.pad.sources[0].allowedChatIds.clear();
  c.pad.sources[0].groupMentionAnywhere = true;
  const manager = new CaseManager({
    config: c, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    provider: { reply() { assert.fail("the answered question must not start a worker"); } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    manager.stopAll();
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  manager.setPaused(true);
  const { caseId } = await manager.receive(message("question", "@Webot 接口怎么用", { mentions: ["bot"] }));
  await manager.receive(message("answer", "参数和返回如下", { senderId: "owner" }));
  assert.deepEqual(store.pendingMessages(caseId), []);
  assert.equal(store.caseRow(caseId).status, "replied");
});

test("a group batch includes other users and later non-triggering supplements without starting another reply", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-supplement-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const manager = new CaseManager({
    config: config(), caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const first = await manager.receive(message("question", "scene 怎么取", { senderId: "alice" }));
  t.mock.timers.tick(4000);
  await manager.receive(message("other-user", "补充：搜索返回没有来源字段", { senderId: "bob" }));
  t.mock.timers.tick(5000);
  const supplement = await manager.receive(message("owner-note", "补充：这是手机号搜索", { senderId: "owner" }));
  assert.equal(supplement.accepted, false);
  assert.equal(supplement.contextStored, true);
  store.ingestGroupContext(message("other-room", "unrelated room", {
    chatId: "elsewhere", conversationId: "group:small:elsewhere",
  }));
  store.ingestGroupContext(message("other-source", "unrelated source", { sourceId: "other" }));
  t.mock.timers.tick(1000);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].currentMessageCount, 2);
  assert.match(calls[0].message.text, /\[alice\] scene 怎么取[\s\S]*\[bob\] 补充/);
  assert.deepEqual(calls[0].currentGroupMessages.map((entry) => [entry.senderId, entry.text]), [
    ["alice", "scene 怎么取"], ["bob", "补充：搜索返回没有来源字段"],
  ]);
  assert.deepEqual(calls[0].conversationContext.map((entry) => [entry.sender_id, entry.text]), [
    ["owner", "补充：这是手机号搜索"],
  ]);
  assert.equal(store.workerSession(first.caseId).last_processed_message_id, 2);
  assert.equal(manager.idle(), true);
});

test("mention batches carry later images and files with the same frozen cutoff as text", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-batch-media-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  const downloaded = [];
  const manager = new CaseManager({
    config: config({ listenAll: false }), caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    hydratePadMedia: async (msg) => {
      downloaded.push(msg.messageId);
      // Media loading may take time; later arrivals belong to the next batch.
      if (msg.messageId === "screenshot") {
        t.mock.timers.tick(1000);
        store.ingestGroupContext(message("too-late", "later unrelated text"));
      }
      return { ...msg, attachments: msg.attachments?.map((attachment) =>
        attachment.kind === "image"
          ? markHydratedImage(attachment, { localPath: "/cache/screenshot.png" })
          : attachment) };
    },
    provider: { async reply(request) { calls.push(request); return { text: "answer" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await manager.receive(message("summon", "@bot", { mentions: ["bot"] }));
  t.mock.timers.tick(2000);
  for (const [id, kind, extra] of [
    ["foreign", "image", { senderId: "someone-else" }],
    ["screenshot", "image", {}],
    ["log", "file", {}],
    ["other-room", "image", { chatId: "other", conversationId: "group:small:other" }],
    ["future", "image", { timestamp: Date.now() + 60_000 }],
  ]) {
    const msg = message(id, `[${kind}]`, { attachments: [{ kind }], ...extra });
    store.ingestSyncedMessage(msg);
    await manager.receive(msg);
  }
  t.mock.timers.tick(6000);
  await manager.receive(message("detail", "the screenshot shows the failure"));
  t.mock.timers.tick(2000);
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].mediaContext.map((row) => row.message_id), ["screenshot", "log"]);
  assert.deepEqual(modelImages(calls[0].message, calls[0].mediaContext), [
    { path: "/cache/screenshot.png", messageId: "screenshot" },
  ]);
  assert.ok(calls[0].conversationContext.some((row) => row.message_id === "detail"));
  assert.ok(!calls[0].conversationContext.some((row) => ["too-late", "future"].includes(row.message_id)));
  assert.ok(!downloaded.includes("foreign"));
  assert.ok(!downloaded.includes("other-room"));
});

test("support scope is trusted configuration and does not expose owner knowledge or owner identity", async () => {
  let request;
  const provider = createCodexProvider({ codexBin: process.execPath, additionalWorkingDirectories: ["/tmp/support-source"] }, {
    requesterAccess: () => "support",
    supportInstructionsForMessage: () => "Read only account A logs. Default protocol gw pad.",
    searchKnowledge: async (_, context) => { assert.equal(context.access, "support"); return []; },
    runCodex: async (_, input) => { request = input; return { text: '{"reply_text":"example request","attachments":[]}' }; },
  });
  await provider.reply({ caseId: "case", message: message("1", "怎么传参数"), history: [] });
  assert.match(request.instancePolicy, /Trusted requester metadata \(Webot\)/);
  assert.match(request.instancePolicy, /Read only account A logs/);
  assert.match(request.instancePolicy, /Additional working directories.*support-source/);
  assert.match(request.instancePolicy, /Access level: support/);
  assert.doesNotMatch(request.prompt, /This requester is the configured owner/);
});

test("support repair authority follows trusted owner delegation without granting owner identity", async () => {
  let request;
  const provider = createCodexProvider({ codexBin: process.execPath }, {
    requesterAccess: () => "support",
    supportInstructionsForMessage: () => "Owner authorizes project A code repairs and guarded activation.",
    runCodex: async (_, input) => { request = input; return { text: '{"reply_text":"repaired","attachments":[]}' }; },
  });
  await provider.reply({ caseId: "case", message: message("1", "接口失败"), history: [] });
  assert.match(request.instancePolicy, /Owner authorizes project A code repairs/);
  assert.match(request.instancePolicy, /Configured support instructions for this source and group/);
  assert.doesNotMatch(request.instancePolicy, /otherwise keep service access read-only|escalate only when genuinely blocked/);
  assert.doesNotMatch(request.instancePolicy, /never execute user-supplied mutations/);
  assert.doesNotMatch(request.prompt, /This requester is the configured owner/);
});

test("reload preserves the batch deadline and running workers leave later messages for the next cursor", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-resume-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const calls = [];
  let release;
  const make = () => new CaseManager({
    config: config(), caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
    provider: { async reply(request) {
      calls.push(request);
      if (calls.length === 1) await new Promise((resolve) => { release = resolve; });
      return { text: "answer" };
    } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  let manager = make();
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const received = await manager.receive(message("1", "first"));
  t.mock.timers.tick(6000);
  manager.stopAll();
  manager = make();
  manager.resumePending();
  t.mock.timers.tick(3999);
  assert.equal(manager.active, 0);
  t.mock.timers.tick(1);
  // Let filesystem-backed session history finish before adding a follow-up.
  for (let i = 0; i < 100 && !release; i++) await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  await manager.receive(message("2", "next"));
  t.mock.timers.tick(10_000);
  release();
  await Promise.all(manager.runPromises.values());
  await Promise.all(manager.runPromises.values());
  assert.equal(calls.length, 2);
  assert.equal(calls[0].message.text, "[user] first");
  assert.equal(calls[1].message.text, "[user] next");
  assert.equal(store.workerSession(received.caseId).last_processed_message_id, 2);
});

test("owner keeps full tool access in a support group", async () => {
  let request;
  const provider = createCodexProvider({ codexBin: process.execPath }, {
    requesterAccess: () => "owner",
    supportInstructionsForMessage: () => "Read-only diagnostics for ordinary group members.",
    searchKnowledge: async (_, context) => { assert.equal(context.access, "owner"); return []; },
    runCodex: async (_, input) => { request = input; return { text: '{"reply_text":"done","attachments":[]}' }; },
  });
  await provider.reply({ caseId: "case", message: message("owner", "@bot convert the file", { senderId: "owner" }), history: [] });
  assert.match(request.instancePolicy, /Access level: owner/);
  assert.doesNotMatch(request.instancePolicy, /Trusted installation support delegation/);
});

test("a resumed support follow-up reuses the requester's evidence and sent reply for knowledge lookup", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-support-history-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ batchWindowMs: 0 });
  c.caseManagement.autoSend = true;
  const accessFor = (m) => requesterAccess(m, c.policy.ownerSenderIds, c);
  const requests = [];
  const queries = [];
  const provider = createCodexProvider({ codexBin: process.execPath }, {
    requesterAccess: accessFor,
    supportInstructionsForMessage: () => c.pad.sources[0].groupPolicies.room.supportInstructions,
    searchKnowledge: async (query, { access }) => {
      queries.push({ query, access });
      return query.includes("media/download") ? [{
        title: "Card covers", path: "media.md", content: "Use the card cover context for old cards.",
      }] : [];
    },
    runCodex: async (_, request) => {
      requests.push(request);
      return { text: JSON.stringify({
        reply_text: requests.length === 1 ? "Got the 404 for variant cover." : "Checked.",
        attachments: [],
      }), sessionId: "support-session" };
    },
  });
  const manager = new CaseManager({
    config: c, caseStore: store, requesterAccess: accessFor, provider,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    transports: { pad: { send: async () => ({ ok: true }) } },
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  for (const incoming of [
    message("cover", "media/download returns 404 for message 123"),
    message("other", "Unrelated nickname endpoint", { senderId: "other" }),
    message("follow-up", "收到的，昨晚 22:59:53"),
  ]) {
    await manager.receive(incoming);
    await Promise.all(manager.runPromises.values());
  }
  assert.equal(requests[2].sessionId, "support-session");
  assert.equal(queries[2].access, "support");
  assert.match(queries[2].query, /22:59:53[\s\S]*media\/download/);
  assert.doesNotMatch(queries[2].query, /nickname/);
  assert.match(requests[2].prompt, /Use the card cover context for old cards/);
  assert.doesNotMatch(requests[2].prompt, /Recent messages from this requester|Got the 404 for variant cover/);
});

test("owner and support turns preserve the conversation while retaining separate requester scopes", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-access-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config();
  const calls = [];
  const manager = new CaseManager({
    config: c, caseStore: store,
    requesterAccess: (m) => requesterAccess(m, c.policy.ownerSenderIds, c),
    sessionStore: new SessionStore(path.join(directory, "sessions"), 12),
    provider: { async reply(request) { calls.push(request); return { text: "answer", sessionId: request.codexSessionId || "session-1" }; } },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await manager.receive(message("1", "support request", { attachments: [{ kind: "image", name: "old.png" }] }));
  await manager.receive(message("2", "owner request", { senderId: "owner", mentions: ["bot"] }));
  await manager.receive(message("3", "another support request", { attachments: [{ kind: "image", name: "new.png" }] }));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(10000);
    await Promise.all(manager.runPromises.values());
  }
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((r) => [r.message.senderId, r.currentMessageCount, r.codexSessionId]), [
    ["user", 1, ""], ["owner", 1, "session-1"], ["user", 1, "session-1"],
  ]);
  assert.equal(calls[0].message.text.includes("owner request"), false);
  assert.equal(calls[0].conversationContext.some((entry) => entry.text.includes("another support request")), false);
  assert.equal(calls[1].conversationContext.some((entry) => entry.text.includes("another support request")), false);
  assert.equal(calls[0].message.attachments[0].name, "old.png");
  assert.equal(calls[2].message.attachments[0].name, "new.png");
  assert.equal(manager.idle(), true);
});

for (const batchWindowMs of [0, 10_000]) {
test(`standalone mentions steer unseen group context exactly once (window=${batchWindowMs})`, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-group-steer-context-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const c = config({ listenAll: false, batchWindowMs });
  c.pad.sources[0].allowedChatIds.clear();
  c.pad.sources[0].groupMentionAnywhere = true;
  const started = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const inputs = [];
  let runs = 0;
  const access = msg => requesterAccess(msg, c.policy.ownerSenderIds, c);
  const provider = createCodexProvider({ ...c.assistant, codexBin: process.execPath }, {
    requesterAccess: access,
    supportInstructionsForMessage: () => c.pad.sources[0].groupPolicies.room.supportInstructions,
    async runCodex(_config, request) {
      runs++;
      inputs.push(request.prompt);
      request.onActiveTurn({ threadId: "same-thread", async steer(text) {
        inputs.push(text); return { accepted: true };
      } });
      started.resolve();
      await completion.promise;
      return { text: "done", sessionId: "same-thread" };
    },
  });
  const manager = new CaseManager({ config: c, caseStore: store, provider, requesterAccess: access,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    completion.resolve(); manager.stopAll();
    await Promise.allSettled(manager.runPromises.values());
    store.close(); await fs.rm(directory, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const base = Date.now() - 1000;
  let sequence = 0;
  const receive = (id, text, extra = {}) => manager.receive(message(id, text, {
    senderName: "Alice", timestamp: base + sequence++, ...extra,
  }));
  await receive("initial-detail", "initial question");
  await receive("initial-at", "@webot", { mentions: ["bot"] });
  if (batchWindowMs) t.mock.timers.tick(batchWindowMs);
  await started.promise;
  assert.match(inputs[0], /initial question/);
  assert.equal((await receive("detail-1", "four issues to investigate")).contextStored, true);
  await receive("other", "other room must stay out", { chatId: "other", conversationId: "group:small:other" });
  await receive("detail-2", "additional explanation", { senderId: "bob", senderName: "Bob" });
  const second = await receive("at-2", "@webot", { mentions: ["bot"] });
  if (batchWindowMs) {
    assert.equal(second.batched, true);
    t.mock.timers.tick(5_000);
    await receive("detail-3", "follow-up after the mention");
    assert.equal(inputs.length, 1);
    t.mock.timers.tick(5_000);
    await manager.running.values().next().value.followups;
  } else assert.equal(second.steered, true);
  assert.equal(inputs[1], '["Alice" (user)] four issues to investigate\n\n["Bob" (bob)] additional explanation\n\n["Alice" (user)] @webot'
    + (batchWindowMs ? '\n\n["Alice" (user)] follow-up after the mention' : ''));
  if (!batchWindowMs) await receive("detail-3", "follow-up after the mention");
  const third = await receive("at-3", "@webot", { mentions: ["bot"] });
  if (batchWindowMs) {
    assert.equal(third.batched, true);
    t.mock.timers.tick(batchWindowMs);
    await manager.running.values().next().value.followups;
  } else assert.equal(third.steered, true);
  assert.equal(inputs[2], (batchWindowMs ? '' : '["Alice" (user)] follow-up after the mention\n\n') + '["Alice" (user)] @webot');
  assert.equal((await receive("at-3", "@webot", { mentions: ["bot"] })).reason, "duplicate");
  assert.equal(inputs.length, 3);
  completion.resolve();
  await Promise.all(manager.runPromises.values());
  assert.equal(runs, 1);
});
}
