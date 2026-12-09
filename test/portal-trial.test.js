import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as httpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WebotApplication } from "../src/application.js";
import { SettingsStore } from "../src/settings-store.js";
import { createServer } from "../src/server.js";
import { trialSettingsPatch } from "../src/portal-trial.js";

const quiet = { info() {}, warn() {}, error() {} };
async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("admin trial backend isolates platform credentials, forces policy and counts trial usage", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "webot-platform-trial-"));
  const settingsStore = new SettingsStore(path.join(directory, "settings.json"));
  await settingsStore.save({ channels: ["pad"], caseManagement: { autoRun: false },
    policy: { ownerSenderIds: ["platform-owner"] },
    assistant: { mode: "echo", llmApiKey: "global-key-not-for-portal" },
    pad: { sources: [{ id: "account", selfId: "self", apiUrl: "http://127.0.0.1:1", accessToken: "fixture" }] } });
  const adminToken = "admin-fixture-".repeat(4), token = "portal-fixture-".repeat(4);
  const app = new WebotApplication({ settingsStore, logger: quiet, env: {
    WEBOT_DATA_DIR: directory, WEBOT_PORTAL_ADMIN_TOKEN: adminToken,
    WEBOT_PORTAL_BINDINGS: JSON.stringify([{ sourceId: "account", selfId: "self", instanceId: "instance",
      product: "personal", token }]),
  } });
  await app.initialize();
  t.after(async () => { app.caseStore.close(); await rm(directory, { recursive: true, force: true }); });
  const requests = [];
  const upstream = await listen(httpServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    requests.push({ key: req.headers.authorization, ...JSON.parse(body) });
    res.end(JSON.stringify({ choices: [{ message: { content: "fixture reply" } }] }));
  }), t);
  const base = await listen(createServer({ application: app, logger: quiet }).server, t);
  const admin = (operation, settings, auth = adminToken) => fetch(`${base}/api/portal-admin/trial-backend`, {
    method: "POST", headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ operation, settings }),
  });
  assert.equal((await admin("read", {}, token)).status, 403);
  const saved = await admin("save", { mode: "openai-compatible", baseUrl: upstream, apiKey: "platform-secret",
    model: "platform-model", limit: 1, systemPrompt: "PLATFORM_POLICY: do not modify server data." });
  assert.equal(saved.status, 200);
  assert.doesNotMatch(await saved.text(), /platform-secret/);
  assert.doesNotMatch(JSON.stringify(app.settings()), /platform-secret/);
  assert.equal(app.settings().portal.trialApiKeyConfigured, true);
  assert.equal((await admin("save", { model: "platform-model", apiKey: "" })).status, 200);
  assert.equal(app.config.portal.trialApiKey, "platform-secret");
  assert.equal((await admin("test", {})).status, 200);
  const scope = { Authorization: `Bearer ${token}`, "x-webot-instance": "instance",
    "x-webot-account": "self", "x-webot-product": "personal", "Content-Type": "application/json" };
  const route = action => `${base}/api/portal-chat/${action}`;
  const save = change => fetch(route("settings"), { method: "PUT", headers: scope, body: JSON.stringify({ change }) });
  assert.equal((await save({ mode: "antigravity", model: "forbidden-model",
    llmBaseUrl: "http://attacker.invalid", llmApiKey: "user-secret", systemPrompt: "USER_POLICY" })).status, 200);
  const settings = await (await fetch(route("settings"), { headers: scope })).json();
  assert.equal(settings.effective.model, "platform-model");
  assert.doesNotMatch(JSON.stringify(settings), /platform-secret|PLATFORM_POLICY/);
  const message = { transport: "pad", sourceId: "account", selfId: "self", conversationId: "private:peer", text: "hello" };
  assert.equal(app.providerFor(app.config).accessForMessage({ ...message, senderId: "platform-owner" }), "public");
  const reply = () => app.chatProvider(app.config, { requesterAccess: () => "owner" }).reply({ message, caseId: "fixture" });
  assert.deepEqual(await reply(), { text: "fixture reply", model: "platform-model" });
  assert.equal(requests.at(-1).key, "Bearer platform-secret");
  assert.equal(requests.at(-1).model, "platform-model");
  assert.match(requests.at(-1).messages[0].content, /PLATFORM_POLICY/);
  assert.match(requests.at(-1).messages[0].content, /USER_POLICY/);
  assert.match(requests.at(-1).messages[0].content, /access=public/);
  assert.equal(requests.at(-1).tools, undefined);
  await assert.rejects(reply(), /额度|API Key/);
  assert.equal(app.caseStore.chatTrialUsed(app.chats.account("pad", "account")), 1);

  assert.equal((await save({ mode: "openai-compatible", model: "own-model", llmBaseUrl: upstream,
    llmApiKey: "own-secret", systemPrompt: "BYOK_POLICY" })).status, 200);
  await reply();
  assert.equal(requests.at(-1).key, "Bearer own-secret");
  assert.match(requests.at(-1).messages[0].content, /PLATFORM_POLICY/);
  assert.match(requests.at(-1).messages[0].content, /BYOK_POLICY/);
  assert.equal(app.caseStore.chatTrialUsed(app.chats.account("pad", "account")), 1);
  assert.equal((await save({ mode: "openai-compatible", model: "own-model",
    llmBaseUrl: upstream, clearLlmApiKey: true })).status, 409);
  assert.equal((await save({ trialApiKey: "override" })).status, 400);
  assert.equal((await save({ platformSystemPrompt: "override" })).status, 400);
  assert.equal((await admin("save", { mode: "invalid" })).status, 400);
  assert.equal((await admin("save", { baseUrl: "file:///tmp/secret" })).status, 400);
  assert.equal((await admin("save", { mode: "antigravity" })).status, 200);
  assert.equal(app.config.portal.trialApiKey, "platform-secret");
});

test("trial backend rejects malformed admin settings", () => {
  for (const input of [[], null, { limit: -1 }, { limit: 0.2 }, { systemPrompt: "x".repeat(16001) }]) {
    assert.throws(() => trialSettingsPatch(input, { trialBackend: "antigravity" }), { statusCode: 400 });
  }
});
