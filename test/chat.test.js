import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WebotApplication } from "../src/application.js";
import { SettingsStore } from "../src/settings-store.js";
import { createServer } from "../src/server.js";
import { createProvider } from "../src/providers.js";

const quiet = { info() {}, warn() {}, error() {} };

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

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
    app.caseStore.ingestSyncedMessage({
      sourceId, selfId: sourceId, chatId: "peer", chatType: "private",
      conversationId: "private:peer", senderId: "peer", transport: "pad",
      messageId: "same-id", text: `message-${sourceId}`,
    });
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
  const list = await (await fetch(route("conversations"), { headers: scope })).json();
  assert.equal(list.conversations.length, 1);
  const put = (content) => fetch(route("settings"), {
    method: "PUT", headers: { ...scope, "Content-Type": "application/json" },
    body: JSON.stringify(content),
  });
  assert.equal((await put({ change: { mode: "codex", autoRun: true } })).status, 400);
  assert.equal((await put({ change: { mode: "openai-compatible", autoRun: true } })).status, 200);
  assert.equal((await put({ conversation: "private:peer", change: { autoSend: false } })).status, 200);
  const effective = app.chats.forMessage({ transport: "pad", sourceId: "one", conversationId: "private:peer" });
  assert.deepEqual(effective, { mode: "openai-compatible", autoRun: true, autoSend: false });
  assert.equal(app.chats.forMessage({ transport: "pad", sourceId: "two", conversationId: "private:peer" }).mode, "echo");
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
printf '%s\\n' '{"status":"SUCCESS","response":"agy reply"}'
`, { mode: 0o700 });
  const cli = createProvider({
    mode: "antigravity", agyBin: binary, agyHome: directory, workingDirectory: directory, agyModel: "fixture-ags",
  }, { requesterAccess: () => "owner" });
  assert.deepEqual(await cli.reply({ message: { text: "current" } }), { text: "agy reply", model: "fixture-ags" });
});
