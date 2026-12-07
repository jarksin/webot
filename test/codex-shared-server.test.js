import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { runCodexAppServer } from "../src/codex-app-server.js";
import { SharedAppServerClient, sharedServerURL } from "../src/codex-shared-server.js";
import { transientProviderFailure } from "../src/case-manager.js";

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
