import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { WebotApplication } from "../src/application.js";
import { SettingsStore } from "../src/settings-store.js";
import { TelegramLogin } from "../src/telegram-login.js";

test("QR login isolates three accounts, protects existing owner identity, and removes cancelled sessions", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "webot-tg-login-"));
  const settingsStore = new SettingsStore(path.join(root, "settings.json"));
  const original = {
    id: "first", apiId: "123", apiHash: "test-secret", sessionPath: path.join(root, "original.session"),
    trustSelfAsOwner: true, verifiedId: "tg:1",
  };
  await settingsStore.save({ channels: ["telegram"], telegram: { sources: [original] } });
  const app = new WebotApplication({ settingsStore, env: { WEBOT_DATA_DIR: root } });
  await app.initialize();
  t.after(async () => {
    await app.stopConnectors();
    app.caseStore.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  let child;
  const login = new TelegramLogin(app, (bin, args, options) => {
    assert.equal(options.env.TG_API_HASH, original.apiHash);
    assert.ok(!args.includes(original.apiHash));
    child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    return child;
  });
  const emit = (data) => child.stdout.write(`${JSON.stringify(data)}\n`);
  async function authorize(selfId, sourceId) {
    const { token } = await login.request({ action: "start", sourceId });
    emit({ type: "qr", png: "example" });
    assert.equal((await login.request({ token, action: "poll" })).png, "example");
    emit({ type: "password" });
    await login.request({ token, action: "password", password: "temporary-2fa" });
    assert.equal(JSON.parse(child.stdin.read()).password, "temporary-2fa");
    emit({ type: "authorized", selfId, name: "Account" });
    child.emit("close", 0);
    return login.request({ token, action: "poll" });
  }
  await authorize("tg:2");
  await authorize("tg:3");
  await assert.rejects(authorize("tg:2"), /已接入/);
  await assert.rejects(authorize("tg:4", "first"), /不匹配/);
  const sources = app.config.telegram.sources;
  assert.equal(sources.length, 3);
  assert.equal(new Set(sources.map((s) => s.sessionPath)).size, 3);
  assert.equal(sources[0].sessionPath, original.sessionPath);
  assert.equal(sources[0].trustSelfAsOwner, true);
  assert.equal(sources[1].trustSelfAsOwner, false);
  const policy = app.chats.forMessage({ transport: "telegram", sourceId: sources[1].id });
  assert.equal(policy.autoRun, false);
  assert.equal(policy.autoSend, false);
  await app.chats.request("settings", { transport: "telegram", sourceId: sources[1].id,
    change: { autoRun: true, autoSend: true } });
  assert.deepEqual(app.status().telegramSources[1].replyOverride, { autoRun: true, autoSend: true });
  const change = await app.updateSettings({ telegram: { sources: sources.map(({ id }) =>
    id === sources[1].id ? { id, assistant: { autoRun: true, autoSend: false } } : { id }) } });
  assert.equal(change.apply.mode, "dynamic");
  assert.equal(app.status().telegramSources[1].replyOverride, null);
  assert.equal(app.chats.forMessage({ transport: "telegram", sourceId: sources[1].id }).autoSend, false);
  const bridge = app.telegramClients[1];
  const renamed = await app.updateSettings({ telegram: { sources: sources.map(({ id }) =>
    id === sources[1].id ? { id, displayName: "Updated", blockedSenderIds: ["tg:88"] } : { id }) } });
  assert.equal(renamed.apply.mode, "dynamic");
  assert.equal(bridge, app.telegramClients[1]);
  assert.equal(bridge.source.displayName, "Updated");
  assert.ok(bridge.source.blockedSenderIds.has("tg:88"));
  assert.equal(app.chats.forMessage({ transport: "telegram", sourceId: sources[1].id }).autoRun, true);
  assert.equal(app.chats.forMessage({ transport: "telegram", sourceId: sources[2].id }).autoRun, false);
  assert.doesNotMatch(JSON.stringify(settingsStore.current()), /temporary-2fa/);
  assert.doesNotMatch(JSON.stringify(app.settings()), /test-secret/);
  const { token } = await login.request({ action: "start" });
  const directory = login.job.directory;
  await login.request({ action: "cancel", token });
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  await authorize("tg:1", "first");
  assert.notEqual(app.config.telegram.sources[0].sessionPath, original.sessionPath);
  assert.equal(app.config.telegram.sources[0].trustSelfAsOwner, true);
});
