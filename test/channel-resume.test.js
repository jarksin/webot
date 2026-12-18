import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebotApplication } from "../src/application.js";
import { SettingsStore } from "../src/settings-store.js";
import { createServer } from "../src/server.js";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-channel-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({
    channels: ["pad"], assistant: { mode: "echo" },
    pad: { sources: [{ id: "small", selfId: "self", ignoreAllowlist: true }] },
  });
  const app = new WebotApplication({
    settingsStore, env: { WEBOT_DATA_DIR: directory, WEBOT_PORT: "0" },
    logger: { info() {}, warn() {}, error() {} },
  });
  await app.initialize();
  app.setWorkersPaused(true);
  const server = createServer({ application: app });
  const { port } = await server.start();
  t.after(async () => {
    await server.stop();
    app.caseStore.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const post = (route, body) => fetch(`http://127.0.0.1:${port}/api/admin/${route}`, {
    method: "POST", body: JSON.stringify(body),
  });
  const message = {
    transport: "pad", sourceId: "small", selfId: "self", senderId: "user",
    chatType: "private", chatId: "user", direction: "incoming",
    messageId: "first", text: "question", timestamp: Date.now(),
  };
  const { caseId } = await app.caseManager.receive(message);
  assert.ok(caseId);
  return { app, message, caseId, post, origin: `http://127.0.0.1:${port}` };
}

test("the local auto-reply gate persists independently and never flushes a draft", async (t) => {
  const { app, origin, post, caseId } = await fixture(t);
  assert.equal((await post("auto-reply", { enabled: true })).status, 403);
  const html = await (await fetch(origin)).text();
  const token = html.match(/name="webot-restart-token" content="([^"]+)"/)[1];
  const toggle = (enabled) => fetch(`${origin}/api/admin/auto-reply`, {
    method: "POST", headers: { origin, "X-Webot-Restart-Token": token }, body: JSON.stringify({ enabled }),
  });
  assert.equal((await toggle("false")).status, 400);
  const { workers } = await (await toggle(false)).json();
  assert.equal(workers.autoReply, false);
  assert.equal(workers.paused, true);
  assert.equal((await app.chats.request("accounts", {})).accounts[0].aiState, "draft");
  assert.equal((await (await post("telegram/test", { sourceId: "missing" })).json()).source.ready, false);
  const sent = [];
  app.transports.pad.send = async (_, text) => { sent.push(text); return { ok: true }; };
  app.caseManager.setPaused(false);
  await app.caseManager.runPromises.get(caseId);
  const draft = app.caseStore.drafts(caseId)[0];
  assert.equal(draft.status, "draft");
  assert.deepEqual(sent, []);
  await app.applySettings(app.settingsStore.current());
  assert.equal(app.caseManager.autoReply(), false);
  assert.equal((await (await toggle(true)).json()).workers.paused, false);
  assert.equal(app.caseStore.drafts(caseId)[0].status, "draft");
  assert.equal(app.caseManager.resumePending().queued, 0);
  await toggle(false);
  app.transports.pad.send = async (_, text) => { sent.push(text); return { ok: true }; };
  await app.sendDraft(caseId, draft.id);
  assert.equal(sent.length, 1);
});

test("Portal discard checks the account, current batch and individual conversation", async (t) => {
  const { app, message, caseId } = await fixture(t);
  const account = { ...app.chats.account("pad", "small"), product: "personal" };
  const controls = (input = {}) => app.chats.request("workers", input, account);
  const conversation = "private:user";
  app.caseStore.ingestSyncedMessage({ ...message, conversationId: conversation });
  const foreign = ["other", "retired", "qw_pad"].map((name) => app.caseStore.ingest({
    ...message, chatId: name, messageId: name,
    sourceId: name === "other" ? name : "small",
    selfId: name === "retired" ? name : "self",
    protocol: name === "qw_pad" ? name : "gw",
  }).caseId);
  await assert.rejects(controls({ discard: true }), { statusCode: 409 });
  const first = await controls({ paused: true });
  assert.equal(first.discardable, 1);
  await app.caseManager.receive({ ...message, messageId: "second", timestamp: message.timestamp - 1 });
  await assert.rejects(controls({ discard: true, snapshot: first.snapshot }), { statusCode: 409 });
  await assert.rejects(controls({ paused: false, snapshot: first.snapshot }), { statusCode: 409 });
  const current = await controls();
  assert.equal((await controls({ discard: true, snapshot: current.snapshot })).discarded, 1);
  assert.equal(app.caseStore.pendingMessages(caseId).length, 0);
  assert.equal(app.caseStore.messages(caseId).length, 2);
  assert.equal((await controls()).discardable, 0);
  for (const id of foreign) assert.equal(app.caseStore.pendingMessages(id).length, 1);
  await app.caseManager.receive({ ...message, messageId: "third" });
  const { caseDetail } = await app.chats.request("case-detail", { conversation }, account);
  const discard = (updatedAt) => app.chats.request("case-action", { conversation, action: "discard", updatedAt }, account);
  await assert.rejects(discard(0), { statusCode: 409 });
  assert.equal((await discard(caseDetail.updatedAt)).discarded, true);
  assert.equal(app.caseStore.caseRow(caseId).status, "discarded");
});

test("Portal resume, auto-reply and stop apply to live work without sending late results", async (t) => {
  const { app, message, caseId } = await fixture(t);
  const account = { ...app.chats.account("pad", "small"), product: "personal" };
  const controls = (input = {}) => app.chats.request("workers", input, account);
  const conversation = "private:user";
  app.caseStore.ingestSyncedMessage({ ...message, conversationId: conversation });
  const manager = app.caseManager;
  const sent = [];
  app.transports.pad.send = async (_, text) => { sent.push(text); return { ok: true }; };
  await controls({ paused: true });
  manager.setPaused(false);
  await manager.runPromises.get(caseId);
  assert.equal(manager.running.size, 0);
  await controls({ autoReply: false });
  await manager.receive({ ...message, messageId: "second" });
  assert.equal(manager.queue.length, 0);
  assert.equal(app.padAutoReplyEnabled(message), false);
  assert.equal(manager.autoReply(), true);
  await controls({ paused: false, snapshot: (await controls()).snapshot });
  await manager.runPromises.get(caseId);
  assert.equal(app.caseStore.drafts(caseId)[0].status, "draft");
  await controls({ autoReply: true });
  const ready = Promise.withResolvers();
  const result = Promise.withResolvers();
  manager.provider.reply = ({ signal }) => {
    ready.resolve(signal);
    return result.promise;
  };
  await manager.receive({ ...message, messageId: "third" });
  const signal = await ready.promise;
  await controls({ autoReply: false });
  await controls({ autoReply: true });
  assert.equal(manager.running.get(caseId).draftOnly, true);
  assert.equal((await controls()).discardable, 0);
  const { caseDetail } = await app.chats.request("case-detail", { conversation }, account);
  const action = { conversation, updatedAt: caseDetail.updatedAt };
  await assert.rejects(app.chats.request("case-action", { ...action, action: "discard" }, account), { statusCode: 409 });
  assert.equal((await app.chats.request("case-action", { ...action, action: "stop" }, account)).stopped, true);
  assert.equal(signal.aborted, true);
  result.resolve({ text: "too late" });
  await manager.runPromises.get(caseId);
  assert.equal(app.caseStore.caseRow(caseId).status, "stopped");
  assert.deepEqual(sent, []);
  assert.equal(app.caseStore.drafts(caseId).length, 1);
});

test("disabled paused jobs survive rebuild as discardable, not runnable, including forced runs", async (t) => {
  const { app, message, caseId, post } = await fixture(t);
  app.caseManager.forced.add(caseId);
  const draft = app.caseStore.addDraft(caseId, "pending", "test", {});
  await app.caseManager.receive({ ...message, messageId: "second" });
  await app.setPadSourceEnabled("small", false);
  assert.equal(app.caseManager.status().queued, 0);
  assert.equal(app.caseManager.status().discardable, 1);
  assert.equal(app.caseDetail(caseId).channelDisabled, true);
  assert.equal(app.caseManager.forced.size, 0);
  assert.equal((await app.receive(message)).reason, "source-disabled");
  assert.throws(() => app.runCase(caseId), /停用/);
  await assert.rejects(app.sendDraft(caseId, draft), /disabled/);
  const result = await (await post("workers/pause", { paused: false })).json();
  assert.equal(result.blocked, 1);
  assert.equal(result.paused, true);
  await app.setPadSourceEnabled("small", true);
  assert.equal(app.caseDetail(caseId).channelHeld, true);
  assert.equal(app.caseManager.status().queued, 0);
  assert.equal(app.caseManager.enqueue(caseId).reason, "channel-hold");
  assert.equal(app.caseStore.pendingMessages(caseId).length, 2);
  assert.deepEqual(app.discardWorkerQueue().discardedCaseIds, [caseId]);
  assert.equal(app.caseStore.messages(caseId).length, 2);
});

test("resume rechecks the same case for new messages and rejects stale confirmation", async (t) => {
  const { app, message, post } = await fixture(t);
  assert.equal((await post("workers/pause", {})).status, 400);
  assert.equal((await post("telegram/login", { action: "start" })).status, 403);
  const resume = async (confirmation) => (await post("workers/pause", { paused: false, confirmation })).json();
  const first = await resume();
  assert.equal(first.confirmationRequired, true);
  await app.caseManager.receive({ ...message, messageId: "second", timestamp: message.timestamp - 1 });
  const second = await resume(first.confirmation);
  assert.equal(second.pending, 1);
  assert.notEqual(second.confirmation, first.confirmation);
  assert.equal(app.caseManager.paused(), true);
  let runs = 0;
  app.caseManager.run = async () => { runs++; };
  assert.equal((await resume(second.confirmation)).paused, false);
  assert.equal(runs, 1);
});

test("disabling a running source aborts work before deferred connector reload", async (t) => {
  const { app, message, caseId } = await fixture(t);
  const manager = app.caseManager;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let finish;
  manager.provider.reply = ({ signal }) => new Promise((resolve) => {
    finish = resolve;
    started(signal);
  });
  manager.setPaused(false);
  const signal = await ready;
  const result = await app.setPadSourceEnabled("small", false);
  assert.equal(result.apply.mode, "controlled-idle");
  assert.equal(signal.aborted, true);
  assert.equal((await app.receive(message)).reason, "source-disabled");
  assert.throws(() => app.transports.pad.send(message, "blocked"), /disabled/);
  finish({ text: "late reply" });
  await manager.runPromises.get(caseId);
  assert.equal(app.caseStore.drafts(caseId).length, 0);
  assert.equal(manager.status().discardable, 1);
});
