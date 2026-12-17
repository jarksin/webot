import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CaseManager } from "../src/case-manager.js";
import { CaseStore } from "../src/case-store.js";
import { SessionStore } from "../src/session-store.js";
import { loadConfig } from "../src/config.js";

async function fixture(t, transport = "telegram", autoSend = true) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-session-output-"));
  const caseStore = new CaseStore(path.join(directory, "webot.sqlite"));
  const sessionStore = new SessionStore(path.join(directory, "sessions"), 4);
  const sent = [];
  const requests = new Map();
  const runs = new Set();
  let messageId = 0;
  const config = loadConfig({}, {
    channels: ["pad", "telegram"],
    identity: { selfId: "test-self" },
    caseManagement: {
      autoRun: false,
      autoSend,
      ownerIntermediateItems: true,
    },
    pad: {
      sources: [{
        id: "test-source",
        selfId: "test-self",
        allowSelf: true,
      }],
    },
    telegram: {
      sources: [{
        id: "test-source",
        allowSelf: true,
      }],
    },
  });
  const manager = new CaseManager({
    config,
    caseStore,
    sessionStore,
    provider: {
      reply(request) {
        return new Promise((resolve) => {
          requests.set(request.caseId, { ...request, resolve });
        });
      },
    },
    requesterAccess: () => "owner",
    transports: {
      [transport]: {
        async send(target, text) {
          sent.push({ chatId: target.chatId, text });
          return { ok: true, dryRun: false };
        },
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    for (const request of requests.values()) request.resolve({ text: "cleanup" });
    await Promise.allSettled(runs);
    caseStore.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function ingest(
    chatId = "test-self",
    sourceId = "test-source",
    text = "task",
  ) {
    const received = await manager.receive({
      transport,
      sourceId,
      messageId: `message-${++messageId}`,
      timestamp: Date.now(),
      chatType: "private",
      chatId,
      conversationId: `private:${chatId}`,
      senderId: chatId,
      selfId: chatId,
      replyTarget: chatId,
      direction: "incoming",
      selfConversation: true,
      exactSelfChat: true,
      text,
    });
    assert.equal(received.accepted, true);
    return received.caseId;
  }
  async function start(caseId, scheduled = false) {
    if (scheduled) manager.enqueue(caseId, true);
    const promise = scheduled ? manager.runPromises.get(caseId) : manager.run(caseId);
    runs.add(promise);
    for (let index = 0; !requests.has(caseId) && index < 100; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(requests.has(caseId));
    const request = requests.get(caseId);
    return {
      progress: (text) => request.onItem({ type: "agent_message", text }),
      async finish(text = "finished") {
        request.resolve(typeof text === "object" ? text : { text });
        await promise;
        runs.delete(promise);
        requests.delete(caseId);
      },
    };
  }
  return { caseStore, sessionStore, manager, sent, ingest, start };
}

for (const transport of ["telegram", "pad"]) {
  test(`${transport} manual mode resumes only explicit summons and never sends them automatically`, async (t) => {
    const { manager, sent, caseStore } = await fixture(t, transport);
    manager.config.identity.botNames = new Set(["Webot"]);
    let policy = { autoRun: false, autoSend: true };
    manager.chatSettingsForMessage = () => policy;
    const received = [];
    manager.provider.reply = async ({ message, onItem }) => {
      received.push(message.text);
      await onItem({ type: "agent_message", text: "progress" });
      return { text: "answer" };
    };
    const message = {
      transport, sourceId: "test-source", senderId: "test-self", selfId: "test-self",
      chatType: "private", chatId: "peer", replyTarget: "peer", direction: "outgoing",
      timestamp: Date.now(), text: "@Webot check", messageId: "command",
    };
    manager.config[transport].sources[0].ignoreAllowlist = true;
    manager.setPaused(true);
    const ordinary = { ...message, direction: "incoming", senderId: "peer", explicitSummon: true,
      text: "ask @Webot later", messageId: "ordinary" };
    assert.equal((await manager.receive(ordinary)).queued, false);
    const { caseId, queued } = await manager.receive(message);
    assert.equal(queued, true);
    assert.equal((await manager.receive({ ...ordinary, messageId: "later" })).queued, false);
    assert.deepEqual(received, []);
    manager.stopAll();
    assert.equal(manager.resumePending().queued, 1);
    policy = { autoRun: true, autoSend: true };
    manager.setPaused(false);
    await manager.runPromises.get(caseId);
    assert.deepEqual(received, ["check"]);
    assert.deepEqual(sent, []);
    assert.equal(caseStore.drafts(caseId)[0].status, "draft");
    assert.equal(manager.resumePending().queued, 0);
    policy = { workersPaused: true, autoRun: false, autoSend: false };
    assert.equal((await manager.receive({ ...message, messageId: "paused" })).queued, false);
    assert.equal(manager.resumePending().queued, 0);
  });
}

test("legacy outgoing Telegram commands are not revived by an account policy change", async (t) => {
  const { manager, caseStore } = await fixture(t);
  manager.config.caseManagement.autoRun = true;
  caseStore.ingest({ transport: "telegram", direction: "outgoing", sourceId: "test-source",
    messageId: "old", chatType: "private", chatId: "peer", senderId: "self", text: "previous" });
  assert.equal(manager.resumePending().queued, 0);
});

test("turning auto reply off during a run silences progress and final delivery even after re-enabling", async (t) => {
  const f = await fixture(t, "pad");
  const caseId = await f.ingest();
  const run = await f.start(caseId);
  f.manager.setAutoReply(false);
  await run.progress("private progress");
  f.manager.setAutoReply(true);
  await run.finish();
  assert.deepEqual(f.sent, []);
  assert.equal(f.caseStore.drafts(caseId)[0].status, "draft");
});

test("clear waits for an active task and resets only its continuation and context", async (t) => {
  const f = await fixture(t);
  f.manager.config.assistant.selfCodexModel = "self-default";
  const caseId = await f.ingest();
  const run = await f.start(caseId, true);
  f.caseStore.setRuntimeSetting(`assistant_model:${caseId}`, "temporary-model");
  const clearPromise = f.ingest("test-self", "test-source", "/clear");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(f.caseStore.runtimeSetting(`assistant_model:${caseId}`, ""), "temporary-model");
  await run.finish({ text: "finished old task", sessionId: "old-continuation" });
  await clearPromise;
  assert.equal(f.caseStore.runtimeSetting(`assistant_model:${caseId}`, ""), "");
  assert.equal(f.caseStore.workerSession(caseId).codex_session_id, "");
  assert.match(f.sent.at(-1).text, /已恢复默认模型：self-default/);
  assert.deepEqual(await f.sessionStore.history(caseId), []);
  assert.equal(f.caseStore.detail(caseId).messages.length, 2);
});

for (const transport of ["telegram", "pad"]) {
  test(`${transport} labels named sessions but leaves main unlabelled through overlapping completions`, async (t) => {
    const f = await fixture(t, transport);
    const scope = await f.ingest();
    const main = await f.start(scope);
    await main.progress("before overlap");
    const project = f.caseStore.createSession(scope, "project-a");
    const projectCaseId = await f.ingest();
    assert.equal(projectCaseId, project.target_case_id);
    const named = await f.start(projectCaseId);
    await main.progress("main progress");
    await named.progress("project progress");
    await named.finish("project finished");
    await main.progress("main still running");
    await main.finish("main finished");
    assert.deepEqual(f.sent.map((item) => item.text), [
      "before overlap",
      "main progress",
      "[project-a] project progress",
      "[project-a] [done] project finished",
      "main still running",
      "[done] main finished",
    ]);
    assert.equal(f.caseStore.detail(projectCaseId).drafts[0].text, "project finished");
    assert.equal((await f.sessionStore.history(scope)).at(-1).content, "main finished");
    f.caseStore.activateSession(scope, "main");
    await f.ingest();
    const next = await f.start(scope);
    await next.progress("next progress");
    await next.finish("next finished");
    assert.deepEqual(f.sent.slice(-2).map((item) => item.text), [
      "next progress",
      "[done] next finished",
    ]);
  });
}

test("existing idle sessions label a single running session", async (t) => {
  const f = await fixture(t);
  const scope = await f.ingest();
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const run = await f.start(namedId);
  await run.progress("progress");
  await run.finish();
  assert.deepEqual(f.sent.map((item) => item.text), [
    "[project-a] progress",
    "[project-a] [done] finished",
  ]);
});

test("running sessions in different chats do not share labels", async (t) => {
  const f = await fixture(t);
  const firstScope = await f.ingest();
  f.caseStore.createSession(firstScope, "project-a");
  const firstId = await f.ingest();
  const first = await f.start(firstId);
  const otherScope = await f.ingest("other-chat");
  const other = await f.start(otherScope);
  await first.progress("first progress");
  await other.progress("other progress");
  await first.finish("first finished");
  await other.finish("other finished");
  assert.deepEqual(f.sent.map((item) => item.text), [
    "[project-a] first progress",
    "other progress",
    "[project-a] [done] first finished",
    "[done] other finished",
  ]);
});

test("the same chat on independent source accounts does not share labels", async (t) => {
  const f = await fixture(t);
  f.manager.config.telegram.sources.push({
    ...f.manager.config.telegram.sources[0],
    id: "other-source",
  });
  const scope = await f.ingest();
  const main = await f.start(scope);
  const otherScope = await f.ingest("test-self", "other-source");
  const other = await f.start(otherScope);
  await main.progress("first progress");
  await other.progress("other progress");
  await main.finish();
  await other.finish();
  assert.deepEqual(f.sent.map((item) => item.text), [
    "first progress",
    "other progress",
    "[done] finished",
    "[done] finished",
  ]);
});

test("delayed draft sends retain their session labels after both runs finish", async (t) => {
  const f = await fixture(t, "telegram", false);
  const scope = await f.ingest();
  const main = await f.start(scope);
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const named = await f.start(namedId);
  await named.finish("project finished");
  await main.finish("main finished");
  assert.equal(f.sent.length, 0);
  assert.equal(f.manager.running.size, 0);
  const projectDraft = f.caseStore.detail(namedId).drafts[0];
  const mainDraft = f.caseStore.detail(scope).drafts[0];
  assert.equal(projectDraft.output_session_name, "project-a");
  assert.equal(mainDraft.output_session_name, "main");
  await f.manager.sendDraft(namedId, projectDraft.id);
  await f.manager.sendDraft(scope, mainDraft.id);
  assert.deepEqual(f.sent.map((item) => item.text), [
    "[project-a] [done] project finished",
    "[done] main finished",
  ]);
  await f.manager.sendDraft(namedId, projectDraft.id);
  assert.equal(f.sent.length, 2);
});

test("a failed final send retains its label for a later retry", async (t) => {
  const f = await fixture(t);
  const send = f.manager.transports.telegram.send;
  let rejected = false;
  f.manager.transports.telegram.send = async (target, text) => {
    if (!rejected) {
      rejected = true;
      throw new Error("send failed");
    }
    return send(target, text);
  };
  const scope = await f.ingest();
  const main = await f.start(scope);
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const named = await f.start(namedId);
  await named.finish("project finished");
  await main.finish("main finished");
  const draft = f.caseStore.detail(namedId).drafts[0];
  assert.equal(draft.status, "draft");
  await f.manager.sendDraft(namedId, draft.id);
  assert.equal(f.sent.at(-1).text, "[project-a] [done] project finished");
});

test("oversized attachment fallback replies retain the originating session label", async (t) => {
  const f = await fixture(t);
  f.manager.transports.telegram.sendArtifact = async () => {
    const error = new Error("attachment exceeds 64 MiB");
    error.code = "WEBOT_ATTACHMENT_TOO_LARGE";
    throw error;
  };
  const scope = await f.ingest();
  const main = await f.start(scope);
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const named = await f.start(namedId);
  await named.finish({
    text: "attached",
    artifacts: [{ kind: "file", path: "/tmp/large.zip" }],
  });
  await main.finish();
  assert.match(f.sent[0].text, /^\[project-a\] \[done\] /);
  assert.match(f.sent[0].text, /large\.zip/);
  assert.equal(f.sent[1].text, "[done] finished");
});

test("session prefixes do not depend on intermediate output settings", async (t) => {
  const f = await fixture(t);
  f.manager.config.caseManagement.ownerIntermediateItems = false;
  const scope = await f.ingest();
  const main = await f.start(scope);
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const named = await f.start(namedId);
  await main.progress("hidden");
  await named.finish();
  await main.finish();
  assert.deepEqual(f.sent.map((item) => item.text), [
    "[project-a] finished",
    "finished",
  ]);
});

test("overlapping silent sessions remain silent", async (t) => {
  const f = await fixture(t);
  const scope = await f.ingest();
  const main = await f.start(scope);
  f.caseStore.createSession(scope, "project-a");
  const namedId = await f.ingest();
  const named = await f.start(namedId);
  await named.finish('{"reply_text":"","attachments":[]}');
  await main.finish();
  assert.deepEqual(f.sent.map((item) => item.text), ["[done] finished"]);
  assert.equal(f.caseStore.detail(namedId).drafts.length, 0);
});

for (const transport of ["telegram", "pad"]) {
  test(`${transport} labels switches with their origin and previews the destination`, async (t) => {
    const f = await fixture(t, transport);
    const scope = await f.ingest();
    const main = await f.start(scope);
    await main.finish({ text: "main result", model: "main-model" });
    await f.ingest("test-self", "test-source", "/session new project-a");
    assert.match(f.sent.at(-1).text, /^已新建并切换 session「main」→「project-a」/);
    const namedId = await f.ingest();
    const named = await f.start(namedId);
    await named.finish({ text: "project result", model: "gpt-6-astra" });
    f.caseStore.setRuntimeSetting(`assistant_model:${namedId}`, "next-model");
    await f.ingest("test-self", "test-source", "/session main");
    assert.equal(f.sent.at(-1).text,
      "[project-a] 已切换 session「project-a」→「main」。\nuser: task\nmain-model: main result");
    await f.ingest("test-self", "test-source", "/session project-a");
    assert.equal(f.sent.at(-1).text,
      "已切换 session「main」→「project-a」。\nuser: task\ngpt-6-astra: project result");
    await f.ingest("test-self", "test-source", "/status");
    assert.match(f.sent.at(-1).text, /^\[project-a\] 当前 session/);
    const status = f.sent.at(-1).text;
    await f.ingest("test-self", "test-source", "/st");
    assert.equal(f.sent.at(-1).text, status);
    await f.ingest("test-self", "test-source", "/session main");
    await f.ingest("test-self", "test-source", "/session project-a");
    assert.equal(f.sent.at(-1).text,
      "已切换 session「main」→「project-a」。\nuser: task\ngpt-6-astra: project result");
    assert.equal((await f.sessionStore.history(namedId)).at(-1).content, "project result");
  });
}

test("single-session output stays unlabelled and deleted sessions do not count", async (t) => {
  const f = await fixture(t);
  const scope = await f.ingest();
  const main = await f.start(scope);
  await main.progress("single progress");
  await main.finish("single result");
  assert.deepEqual(f.sent.map((item) => item.text), [
    "single progress",
    "[done] single result",
  ]);
  f.caseStore.createSession(scope, "temporary");
  f.caseStore.activateSession(scope, "main");
  f.caseStore.deleteSession(scope, "temporary");
  await f.ingest();
  const next = await f.start(scope);
  await next.progress("next progress");
  await next.finish("next result");
  assert.deepEqual(f.sent.slice(-2).map((item) => item.text), [
    "next progress",
    "[done] next result",
  ]);
});

test("a main draft created before a second session stays unlabelled when sent later", async (t) => {
  const f = await fixture(t, "telegram", false);
  const scope = await f.ingest();
  const main = await f.start(scope);
  await main.finish("main result");
  const draft = f.caseStore.detail(scope).drafts[0];
  assert.equal(draft.output_session_name, "");
  f.caseStore.createSession(scope, "project-a");
  await f.manager.sendDraft(scope, draft.id);
  assert.equal(f.sent.at(-1).text, "[done] main result");
});
