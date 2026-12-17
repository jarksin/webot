import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { runCodexAppServer } from "../src/codex-app-server.js";
import { SharedAppServerClient, sharedServerURL } from "../src/codex-shared-server.js";
import { CaseManager, transientProviderFailure } from "../src/case-manager.js";
import { CaseStore } from "../src/case-store.js";
import { createCodexProvider } from "../src/codex-provider.js";
import { loadConfig } from "../src/config.js";
import { SessionStore } from "../src/session-store.js";
import { markHydratedImage } from "../src/inbound-images.js";

async function fixture(t, handler) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => server.once("listening", resolve));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-shared-rpc-"));
  server.on("connection", socket => socket.on("message", raw => {
    const message = JSON.parse(raw);
    if (message.id === undefined) return;
    const reply = result => socket.send(JSON.stringify({ id: message.id, result }));
    if (message.method === "initialize") {
      assert.equal(message.params.capabilities.experimentalApi, true);
      return reply({ codexHome: directory });
    }
    handler(message, reply, socket);
  }));
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { server, config: { codexHome: directory, workingDirectory: directory,
    codexBin: "/does-not-exist/no-private-process", timeoutMs: 3000,
    codexAppServerUrl: `ws://127.0.0.1:${server.address().port}` } };
}
const send = (socket, method, params) => socket.send(JSON.stringify({ method, params }));
const completed = (socket, threadId, turnId, text) => send(socket, "turn/completed", {
  threadId, turn: { id: turnId, status: "completed", items: [{ type: "agentMessage", text }] },
});

test("archived sessions recover once with local history and images from missed customer messages", async t => {
  let starts = 0;
  let resumes = 0;
  const inputs = [];
  const { config: assistant } = await fixture(t, (message, reply, socket) => {
    if (message.method === "thread/resume") {
      resumes++;
      assert.equal(message.params.threadId, "archived-thread");
      return socket.send(JSON.stringify({ id: message.id, error: {
        code: -32600, message: "session archived-thread is archived. Run `codex unarchive` first.",
      } }));
    }
    if (message.method === "thread/start") {
      starts++;
      return reply({ thread: { id: "replacement-thread" } });
    }
    if (message.method === "turn/start") {
      inputs.push(message.params.input);
      reply({ turn: { id: "replacement-turn" } });
      setTimeout(() => completed(socket, "replacement-thread", "replacement-turn", "image read"), 10);
      return;
    }
    reply({});
  });
  const store = new CaseStore(path.join(assistant.codexHome, "case.sqlite"));
  t.after(() => store.close());
  const config = loadConfig({ WEBOT_DATA_DIR: assistant.codexHome }, {
    channels: ["pad"],
    pad: { sources: [{ id: "pad", selfId: "bot", ignoreAllowlist: true, botNames: ["webot"] }] },
    caseManagement: { autoRun: false, autoSend: false },
  });
  const sessions = new SessionStore(path.join(assistant.codexHome, "sessions"));
  const downloaded = [];
  const manager = new CaseManager({
    config, caseStore: store, sessionStore: sessions,
    requesterAccess: () => "owner",
    provider: createCodexProvider({ ...assistant, codexBin: process.execPath }, { requesterAccess: () => "owner" }),
    hydratePadMedia: async message => {
      if (!message.attachments?.length) return message;
      downloaded.push(message.messageId);
      return { ...message, attachments: message.attachments.map(item => markHydratedImage(item, { localPath: "/cache/photo.png" })) };
    },
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  const base = { transport: "pad", sourceId: "pad", selfId: "bot", chatType: "private",
    chatId: "customer", conversationId: "private:pad:customer", mentions: [] };
  // Older than the recent-media window and from a different sender than the owner trigger.
  store.ingestSyncedMessage({ ...base, messageId: "photo", senderId: "customer", direction: "incoming",
    timestamp: Date.now() - 30 * 60_000, text: "[图片]", attachments: [{ kind: "image",
      downloadContext: { endpoint: "/api/v1/media/download-img-binary", msgId: "photo" } }] });
  manager.setPaused(true);
  const result = await manager.receive({ ...base, messageId: "trigger", senderId: "bot", direction: "outgoing",
    timestamp: Date.now(), text: "@webot check the customer screenshot" });
  assert.equal(result.accepted, true);
  store.startRun(result.caseId);
  store.recordProviderResult(result.caseId, { sessionId: "archived-thread" });
  await sessions.append(result.caseId, "assistant", "Previous investigation");
  manager.setPaused(false);
  await manager.runPromises.get(result.caseId);
  assert.equal(starts, 1);
  assert.equal(resumes, 1);
  assert.deepEqual(downloaded, ["photo"]);
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].filter(item => item.type === "localImage"), [{ type: "localImage", path: "/cache/photo.png" }]);
  assert.match(inputs[0][0].text, /Previous investigation/);
  assert.equal(inputs[0][0].text.split("[图片]").length - 1, 1);
  assert.equal(store.workerSession(result.caseId).codex_session_id, "replacement-thread");
});

test("resume errors and ambiguous turn failures never create replacement chats", async t => {
  for (const phase of ["thread/resume", "turn/start"]) {
    let starts = 0;
    const { config } = await fixture(t, (message, reply, socket) => {
      if (message.method === "thread/start") starts++;
      if (message.method === phase) return socket.send(JSON.stringify({ id: message.id, error: {
        code: -32600, message: phase === "thread/resume" ? "permission denied" : "session old is archived",
      } }));
      reply({ thread: { id: "old" } });
    });
    const provider = createCodexProvider({ ...config, codexBin: process.execPath });
    await assert.rejects(provider.reply({ caseId: "case", codexSessionId: "old", message: { text: "task" }, history: [] }),
      phase === "thread/resume" ? /permission denied/ : { code: "WEBOT_CODEX_OUTCOME_UNKNOWN" });
    assert.equal(starts, 0);
  }
});

test("private customer and owner alternation starts one Codex thread and resumes it for every subsequent turn", async t => {
  let starts = 0;
  let resumes = 0;
  const policies = [];
  const { config: assistant } = await fixture(t, (message, reply, socket) => {
    if (message.method === "thread/start") {
      starts++;
      return reply({ thread: { id: "customer-thread", status: { type: "idle" } } });
    }
    if (message.method === "thread/resume") {
      resumes++;
      assert.equal(message.params.threadId, "customer-thread");
      return reply({ thread: { id: "customer-thread", status: { type: "idle" } } });
    }
    if (message.method === "turn/start") {
      policies.push(message.params.additionalContext["webot.instance-policy"].value);
      if (policies.at(-1).includes("Access level: public")) {
        assert.match(message.params.input[0].text, /^\["Customer name" \(customer\)\]/);
      }
      const turnId = `turn-${policies.length}`;
      reply({ turn: { id: turnId } });
      setTimeout(() => completed(socket, "customer-thread", turnId, "reply"), 5);
      return;
    }
    reply({});
  });
  const store = new CaseStore(path.join(assistant.codexHome, "case.sqlite"));
  const config = loadConfig({ WEBOT_DATA_DIR: assistant.codexHome }, {
    channels: ["pad"],
    pad: { sources: [{ id: "pad", selfId: "bot", ignoreAllowlist: true, botNames: ["webot"] }] },
    caseManagement: { autoRun: true, autoSend: false },
  });
  const access = ({ senderId }) => senderId === "bot" ? "owner" : "public";
  store.upsertIdentity({ sourceId: "pad", entityId: "customer", entityType: "user", displayName: "Customer name", origin: "contacts" });
  const manager = new CaseManager({
    config, caseStore: store, requesterAccess: access,
    sessionStore: new SessionStore(path.join(assistant.codexHome, "sessions")),
    provider: createCodexProvider({ ...assistant, codexBin: process.execPath }, { requesterAccess: access }),
    transports: {}, logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => { manager.stopAll(); await Promise.allSettled(manager.runPromises.values()); store.close(); });
  for (const [index, senderId] of ["customer", "bot", "customer", "bot", "customer"].entries()) {
    const result = await manager.receive({
      transport: "pad", sourceId: "pad", selfId: "bot", chatType: "private",
      chatId: "customer", conversationId: "private:pad:customer", senderId,
      direction: senderId === "bot" ? "outgoing" : "incoming",
      messageId: String(index), timestamp: Date.now(), mentions: [],
      text: senderId === "bot" ? "@webot continue with my guidance" : "customer follow-up",
    });
    assert.equal(result.accepted, true);
    while (manager.runPromises.size) await Promise.all(manager.runPromises.values());
    assert.equal(store.workerSession(result.caseId).codex_session_id, "customer-thread");
  }
  assert.equal(starts, 1);
  assert.equal(resumes, 4);
  assert.deepEqual(policies.map(value => value.match(/Access level: (\w+)/)[1]),
    ["public", "owner", "public", "owner", "public"]);
});

test("shared endpoint remains local and never accepts URL credentials", () => {
  assert.equal(sharedServerURL(""), "");
  assert.equal(sharedServerURL("ws://127.0.0.1:1234"), "ws://127.0.0.1:1234/");
  assert.equal(sharedServerURL("ws://[::1]:1234"), "ws://[::1]:1234/");
  for (const url of ["ws://example.com", "wss://127.0.0.1", "ws://u:p@127.0.0.1", "ws://127.0.0.1/?token=x"]) {
    assert.throws(() => sharedServerURL(url), /shared App Server/);
  }
});

test("two clients resume the same thread and retain trusted policy without replaying desktop output", async t => {
  const history = ["desktop answer"];
  let sequence = 0;
  const { config, server } = await fixture(t, (message, reply, socket) => {
    if (message.method === "thread/resume") {
      assert.equal(message.params.threadId, "shared-thread");
      return reply({ thread: { id: "shared-thread", status: { type: "idle" } } });
    }
    if (message.method === "turn/start") {
      const turnId = `turn-${++sequence}`;
      const context = message.params.additionalContext["webot.instance-policy"];
      assert.equal(context.kind, "application");
      assert.equal(context.value, "CURRENT_OWNER_POLICY");
      history.push(message.params.input[0].text);
      reply({ turn: { id: turnId } });
      for (const client of server.clients) {
        // Same turn ID from another thread must never become this Case's output.
        send(client, "item/completed", { threadId: "other-thread", turnId,
          item: { type: "agentMessage", text: "private-other-case" } });
        send(client, "error", { threadId: "other-thread", turnId, error: { message: "other error" } });
        completed(client, "other-thread", turnId, "wrong-answer");
        completed(client, "shared-thread", "desktop-earlier-turn", "old desktop answer");
      }
      setTimeout(() => completed(socket, "shared-thread", turnId, history.join(" | ")), 10);
      return;
    }
    reply({});
  });
  const desktop = new SharedAppServerClient({ url: config.codexAppServerUrl });
  await desktop.start();
  t.after(() => desktop.close());
  await desktop.request("thread/resume", { threadId: "shared-thread" });
  for (const prompt of ["webot continuation", "webot next message"]) {
    const items = [];
    const result = await runCodexAppServer(config, { sessionId: "shared-thread", prompt,
      instancePolicy: "CURRENT_OWNER_POLICY", onItem: item => items.push(item.text) });
    assert.equal(result.sessionId, "shared-thread");
    assert.equal(result.text, history.join(" | "));
    assert.deepEqual(items, []);
    assert.equal(desktop.socket.readyState, 1, "Webot must not stop the shared server");
  }
  assert.equal(sequence, 2);
});

test("Webot waits for a desktop turn and cancellation never interrupts that turn", async t => {
  let reads = 0;
  let starts = 0;
  const controller = new AbortController();
  const { config } = await fixture(t, (message, reply) => {
    if (message.method === "thread/resume" || message.method === "thread/read") {
      reads++;
      if (reads === 2) controller.abort();
      return reply({ thread: { id: "busy-thread", status: { type: "active" } } });
    }
    if (message.method === "turn/start" || message.method === "turn/interrupt") starts++;
    reply({});
  });
  await assert.rejects(runCodexAppServer(config, { sessionId: "busy-thread", prompt: "queued work",
    instancePolicy: "POLICY", signal: controller.signal }), /abort|closed|stopped/i);
  assert.equal(reads, 2);
  assert.equal(starts, 0);
});

test("triggered WeChat group text reaches an active desktop turn once as native user messages", async t => {
  let desktopActive = false;
  const submissions = [];
  const nativeFollowups = [];
  let finishFirstTurn;
  const liveRuntime = Promise.withResolvers();
  const { config: assistant } = await fixture(t, (message, reply, socket) => {
    if (["thread/resume", "thread/start", "thread/read"].includes(message.method)) {
      return reply({ thread: { id: "group-thread", status: { type: desktopActive ? "active" : "idle" } } });
    }
    if (message.method === "thread/turns/list") {
      return reply({ data: [{ id: "desktop-turn", status: "inProgress" }] });
    }
    if (message.method === "turn/steer") {
      nativeFollowups.push(message.params);
      return reply({ turnId: "desktop-turn" });
    }
    if (message.method === "turn/start") {
      submissions.push(message.params);
      if (desktopActive) {
        reply({ turn: { id: "desktop-turn" } });
        completed(socket, "group-thread", "desktop-turn", "desktop-only output");
      } else {
        reply({ turn: { id: "webot-turn" } });
        finishFirstTurn = () => completed(socket, "group-thread", "webot-turn", "initial reply");
      }
      return;
    }
    assert.equal(message.method, "thread/name/set");
    reply({});
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-desktop-group-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  const recordProviderRuntime = store.recordProviderRuntime.bind(store);
  t.mock.method(store, "recordProviderRuntime", (...args) => {
    recordProviderRuntime(...args);
    liveRuntime.resolve();
  });
  const config = loadConfig({ WEBOT_DATA_DIR: directory }, {
    channels: ["pad"],
    pad: { sources: [{ id: "pad", selfId: "bot", ignoreAllowlist: true, groupPolicies: {
      room: { listenAll: true, batchWindowMs: 0, supportInstructions: "Group support context." },
    } }] },
    caseManagement: { autoRun: false, autoSend: false },
  });
  const imagePath = path.join(directory, "screenshot.png");
  const imageData = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=", "base64");
  await fs.writeFile(imagePath, imageData);
  const access = ({ senderId }) => ["large", "small"].includes(senderId) ? "owner" : "support";
  const manager = new CaseManager({
    config, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions")),
    requesterAccess: access,
    hydratePadMedia: async message => ({ ...message, attachments: (message.attachments || []).map(attachment =>
      markHydratedImage(attachment, { localPath: imagePath })) }),
    provider: createCodexProvider({ ...assistant, codexBin: process.execPath, codexModel: "new-model" }, {
      requesterAccess: access,
      supportInstructionsForMessage: () => "Group support context.",
    }),
    transports: {},
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const receive = (messageId, senderId, senderName, text, fields = {}) => manager.receive({
    sourceId: "pad", transport: "pad", selfId: "bot", chatType: "group", chatId: "room", direction: "incoming",
    conversationId: "group:pad:room", messageId, senderId, senderName, text,
    mentions: [], timestamp: Date.now(), ...fields,
  });
  const { caseId } = await receive("1", "alice", "Alice", "initial question");
  store.startRun(caseId);
  store.recordProviderResult(caseId, { model: "old-model" });
  store.finishRun(caseId, "failed");
  const firstRun = manager.run(caseId);
  await Promise.race([liveRuntime.promise, firstRun]);
  assert.equal(store.workerSession(caseId).status, "running");
  assert.equal(store.workerSession(caseId).model, "new-model");
  assert.deepEqual(store.drafts(caseId), []);
  finishFirstTurn();
  await firstRun;
  desktopActive = true;
  await receive("2", "alice", "Alice", "error details");
  await receive("3", "bob", "Bob", "confirmed");
  await manager.run(caseId);
  await manager.run(caseId);
  await receive("4", "large", "Large", "try again");
  await receive("5", "small", "Small", "use the new log");
  await manager.run(caseId);
  await manager.run(caseId);
  assert.equal(submissions.length, 1);
  assert.deepEqual(nativeFollowups, [{
    threadId: "group-thread", expectedTurnId: "desktop-turn", clientUserMessageId: "3",
    input: [{ type: "text", text: '["Alice" (alice)] error details\n["Bob" (bob)] confirmed' }],
  }, {
    threadId: "group-thread", expectedTurnId: "desktop-turn", clientUserMessageId: "5",
    input: [{ type: "text", text: '["Large" (large)] try again\n["Small" (small)] use the new log' }],
  }]);
  assert.equal(store.workerSession(caseId).last_processed_message_id, 5);
  assert.deepEqual(store.drafts(caseId).map(({ text }) => text), ["initial reply"]);
  await receive("6", "alice", "Alice", "[image]", { attachments: [{ kind: "image" }] });
  config.assistant.mode = "codex";
  config.caseManagement.autoRun = true;
  config.pad.sources[0].groupPolicies.room.mentionOnlySenderIds = ["large"];

  config.pad.sources[0].groupPolicies.room.listenAll = false;
  config.pad.sources[0].allowedChatIds.clear();
  config.pad.sources[0].groupMentionAnywhere = true;
  assert.equal((await receive("background", "alice", "Alice", "new failure details")).contextStored, true);
  assert.equal((await receive("7", "alice", "Alice", "@bot", { mentions: ["bot"] })).steered, true);
  assert.equal((await receive("8", "large", "Large", "please double-check")).steered, true);
  assert.equal((await receive("7", "alice", "Alice", "@bot", { mentions: ["bot"] })).reason, "duplicate");
  assert.deepEqual(store.pendingMessages(caseId, 5).map((entry) => entry.message_id), []);
  assert.deepEqual(nativeFollowups.at(-2).input, [
    { type: "text", text: '["Alice" (alice)] [image]\n["Alice" (alice)] new failure details\n["Alice" (alice)] @bot' },
    { type: "localImage", path: imagePath },
  ]);
  assert.equal(submissions.length, 1);
  assert.deepEqual(nativeFollowups.at(-1).input,
    [{ type: "text", text: '["Large" (large)] please double-check' }]);
  assert.equal(nativeFollowups.length, 4);
  const history = store.groupContextBefore({
    transport: "pad", sourceId: "pad", chatType: "group", chatId: "room",
    conversationId: "group:pad:room", messageId: "next", timestamp: Date.now() + 1,
  }, { caseId, limit: 10 });
  assert.deepEqual(history.filter((entry) => entry.message.desktopFollowupSessionId)
    .map((entry) => entry.message_id), ["2", "3", "4", "5", "6", "background", "7", "8"]);

  // A fixed window also applies when the active turn belongs to the desktop app.
  config.pad.sources[0].groupPolicies.room.batchWindowMs = 10_000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await receive("9", "alice", "Alice", "before the mention");
  assert.equal((await receive("10", "alice", "Alice", "@bot", { mentions: ["bot"] })).batched, true);
  t.mock.timers.tick(5_000);
  await receive("11", "bob", "Bob", "after the mention");
  assert.equal(nativeFollowups.length, 4);
  t.mock.timers.tick(5_000);
  manager.enqueue(caseId);
  await Promise.all(manager.runPromises.values());
  assert.equal(nativeFollowups.length, 5);
  assert.deepEqual(nativeFollowups.at(-1), {
    threadId: "group-thread", expectedTurnId: "desktop-turn", clientUserMessageId: "7",
    input: [{ type: "text", text: '["Alice" (alice)] before the mention\n["Alice" (alice)] @bot\n["Bob" (bob)] after the mention' }],
  });
  assert.equal(submissions.length, 1); // No new turn or model override.
  assert.equal((await receive("12", "alice", "Alice", "@bot", { mentions: ["bot"] })).batched, true);
  t.mock.timers.tick(10_000);
  manager.enqueue(caseId);
  await Promise.all(manager.runPromises.values());
  assert.deepEqual(nativeFollowups.at(-1).input, [{ type: "text", text: '["Alice" (alice)] @bot' }]);
  assert.equal(nativeFollowups.length, 6);
  assert.equal(manager.idle(), true);

  // Conversation "all" overrides account mention admission, including after desktop intervention.
  config.pad.sources[0].ignoreAllowlist = false;
  config.pad.sources[0].keywordOnly = true;
  config.pad.sources[0].groupPolicies.room.triggerMode = "all";
  assert.equal(config.pad.sources[0].allowedChatIds.size, 0);
  assert.equal((await receive("13", "alice", "Alice", "new details without a mention")).batched, true);
  t.mock.timers.tick(5_000);
  assert.equal((await receive("14", "bob", "Bob", "another detail without a mention")).batched, true);
  assert.equal(nativeFollowups.length, 6);
  t.mock.timers.tick(5_000);
  manager.enqueue(caseId);
  await Promise.all(manager.runPromises.values());
  assert.equal(nativeFollowups.length, 7);
  assert.deepEqual(nativeFollowups.at(-1), {
    threadId: "group-thread", expectedTurnId: "desktop-turn", clientUserMessageId: "10",
    input: [{ type: "text", text: '["Alice" (alice)] new details without a mention\n["Bob" (bob)] another detail without a mention' }],
  });
  assert.equal((await receive("14", "bob", "Bob", "another detail without a mention")).reason, "duplicate");
  assert.equal(nativeFollowups.length, 7);
  assert.equal(submissions.length, 1);
  assert.equal(manager.idle(), true);

});

test("disconnect after submission remains unknown and cannot be transiently replayed", async t => {
  let starts = 0;
  const { config } = await fixture(t, (message, reply, socket) => {
    if (message.method === "thread/resume") return reply({ thread: { id: "shared-thread", status: { type: "idle" } } });
    if (message.method === "turn/start") { starts++; socket.terminate(); return; }
    reply({});
  });
  await assert.rejects(runCodexAppServer(config, { sessionId: "shared-thread", prompt: "do once", instancePolicy: "POLICY" }), error => {
    assert.equal(error.code, "WEBOT_CODEX_OUTCOME_UNKNOWN");
    assert.equal(transientProviderFailure(error), false);
    return true;
  });
  assert.equal(starts, 1);
});

test("a writer held in another backend is reported without forking or starting a turn", async t => {
  const calls = [];
  const { config } = await fixture(t, (message, reply, socket) => {
    calls.push(message.method);
    if (message.method === "thread/resume") return socket.send(JSON.stringify({ id: message.id,
      error: { code: -32600, message: "thread shared-thread already has an active writer" } }));
    reply({});
  });
  await assert.rejects(runCodexAppServer(config, { sessionId: "shared-thread", prompt: "continue", instancePolicy: "POLICY" }), /同一个共享 App Server/);
  assert.deepEqual(calls, ["thread/resume"]);
});

test("a queued Webot turn starts after the desktop becomes idle", async t => {
  let reads = 0;
  let started = false;
  const { config } = await fixture(t, (message, reply, socket) => {
    if (message.method === "thread/resume") return reply({ thread: { id: "shared-thread", status: { type: "active" } } });
    if (message.method === "thread/read") {
      reads++;
      return reply({ thread: { id: "shared-thread", status: { type: "idle" } } });
    }
    if (message.method === "turn/start") {
      assert.equal(reads, 1);
      started = true;
      reply({ turn: { id: "webot-turn" } });
      setTimeout(() => completed(socket, "shared-thread", "webot-turn", "webot result"), 10);
      return;
    }
    assert.notEqual(message.method, "turn/interrupt");
    reply({});
  });
  const result = await runCodexAppServer(config, { sessionId: "shared-thread", prompt: "next task", instancePolicy: "POLICY" });
  assert.equal(result.text, "webot result");
  assert.equal(started, true);
});

test("stopping Webot interrupts only its own admitted turn on the shared connection", async t => {
  const controller = new AbortController();
  const interrupted = [];
  const { config } = await fixture(t, (message, reply) => {
    if (message.method === "thread/resume") return reply({ thread: { id: "shared-thread", status: { type: "idle" } } });
    if (message.method === "turn/start") return reply({ turn: { id: "owned-webot-turn" } });
    if (message.method === "turn/interrupt") interrupted.push(message.params);
    reply({});
  });
  await assert.rejects(runCodexAppServer(config, { sessionId: "shared-thread", prompt: "task", instancePolicy: "POLICY",
    signal: controller.signal, onActiveTurn: () => controller.abort() }), /stopped/);
  assert.deepEqual(interrupted, [{ threadId: "shared-thread", turnId: "owned-webot-turn" }]);
});

test("a shared backend with another Codex home cannot receive this Case", async t => {
  let nativeCalls = 0;
  const { config } = await fixture(t, () => { nativeCalls++; });
  config.codexHome = path.join(config.codexHome, "another-home");
  await assert.rejects(runCodexAppServer(config, { sessionId: "shared-thread", prompt: "task", instancePolicy: "POLICY" }), /different Codex home/);
  assert.equal(nativeCalls, 0);
});
