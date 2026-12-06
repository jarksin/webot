import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { SettingsStore } from "../src/settings-store.js";
import { serializeConfig } from "../src/settings-store.js";

test("redacts secrets and preserves them by account id", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-settings-"));
  const file = path.join(directory, "settings.json");
  const store = new SettingsStore(file);
  await store.load();
  await store.save({
    assistant: { llmApiKey: "llm-secret" },
    pad: {
      sources: [
        { id: "first", accessToken: "first-secret" },
        { id: "second", accessToken: "second-secret" },
      ],
    },
    telegram: {
      sources: [{
        id: "telegram",
        apiId: "123456",
        apiHash: "telegram-secret",
      }],
    },
  });

  const publicValue = store.publicSettings();
  assert.equal(publicValue.assistant.llmApiKey, "");
  assert.equal(publicValue.assistant.llmApiKeyConfigured, true);
  assert.equal(publicValue.pad.sources[0].accessToken, "");
  assert.equal(publicValue.telegram.sources[0].apiId, "");
  assert.equal(publicValue.telegram.sources[0].apiIdConfigured, true);
  assert.equal(publicValue.telegram.sources[0].apiHash, "");
  assert.equal(publicValue.telegram.sources[0].apiHashConfigured, true);

  await store.save({
    assistant: { llmApiKey: "" },
    pad: {
      sources: [
        { id: "second", accessToken: "" },
        { id: "first", accessToken: "" },
      ],
    },
    telegram: {
      sources: [{
        id: "telegram",
        apiId: "",
        apiHash: "",
      }],
    },
  });
  const persisted = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(persisted.assistant.llmApiKey, "llm-secret");
  assert.equal(persisted.pad.sources[0].accessToken, "second-secret");
  assert.equal(persisted.pad.sources[1].accessToken, "first-secret");
  assert.equal(persisted.telegram.sources[0].apiId, "123456");
  assert.equal(persisted.telegram.sources[0].apiHash, "telegram-secret");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("can redact the active runtime configuration instead of stale persisted settings", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-settings-"));
  const store = new SettingsStore(path.join(directory, "settings.json"));
  await store.save({
    pad: {
      sources: [{
        id: "main",
        accessToken: "",
        accessTokenFile: "/tmp/access-code",
      }],
    },
  });

  const publicValue = store.publicSettings({
    pad: {
      sources: [{
        id: "main",
        accessToken: "active-secret",
        accessTokenFile: "/tmp/access-code",
      }],
    },
  }, { preferFallback: true });

  assert.equal(publicValue.pad.sources[0].accessToken, "");
  assert.equal(publicValue.pad.sources[0].accessTokenConfigured, true);
  assert.equal(publicValue.pad.sources[0].accessTokenFile, "/tmp/access-code");
});

test("merges partial settings without discarding unrelated sections", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-settings-"));
  const file = path.join(directory, "settings.json");
  const store = new SettingsStore(file);
  await store.save({
    channels: ["pad"],
    outboundMode: "live",
    assistant: { mode: "codex", codexModel: "gpt-test" },
    caseManagement: {
      autoRun: true,
      autoSend: true,
      workerConcurrency: 1,
      ownerIntermediateItems: true,
    },
    pad: {
      sources: [{
        id: "small",
        accessToken: "secret",
        enabled: true,
      }],
    },
  });

  const merged = store.merged({
    caseManagement: { ownerIntermediateItems: false },
  });
  assert.deepEqual(merged.channels, ["pad"]);
  assert.equal(merged.outboundMode, "live");
  assert.equal(merged.assistant.codexModel, "gpt-test");
  assert.deepEqual(merged.caseManagement, {
    autoRun: true,
    autoSend: true,
    workerConcurrency: 1,
    ownerIntermediateItems: false,
  });
  assert.equal(merged.pad.sources[0].accessToken, "secret");
});

test("serialized opt settings omit callback compatibility fields", () => {
  const config = loadConfig({}, {
    channels: ["pad"],
    policy: {
      ownerSenderIds: ["owner_wxid", "wxid_small"],
    },
    pad: {
      sources: [{
        id: "small",
        displayName: "小号",
        selfId: "wxid_small",
        wsUrl: "ws://127.0.0.1:18102/ws/wxid_small",
        apiUrl: "http://127.0.0.1:18102/api",
        accessToken: "secret",
        ignoreAllowlist: true,
        groupMentionAnywhere: true,
        keywordOnly: true,
        selfChatWithoutPrefix: true,
        allowlistOnly: true,
        mentionDisplayNames: {
          owner_wxid: "大号",
        },
        blockedChatIds: ["blocked@chatroom"],
        blockedSenderIds: ["wxid_blocked"],
        ingressMode: "callback",
        callbackUrl: "http://legacy.invalid/webhooks/pad",
        manageCallback: true,
      }],
    },
  });

  const source = serializeConfig(config).pad.sources[0];
  assert.deepEqual(
    serializeConfig(config).policy.ownerSenderIds,
    ["owner_wxid", "wxid_small"],
  );
  assert.equal(source.wsUrl, "ws://127.0.0.1:18102/ws/wxid_small");
  assert.equal(source.ignoreAllowlist, true);
  assert.equal(source.groupMentionAnywhere, true);
  assert.equal(loadConfig({}, serializeConfig(config)).pad.sources[0].groupMentionAnywhere, true);
  assert.equal(source.keywordOnly, true);
  assert.equal(source.selfChatWithoutPrefix, true);
  assert.equal(source.allowlistOnly, true);
  assert.deepEqual(source.mentionDisplayNames, {
    owner_wxid: "大号",
  });
  assert.deepEqual(source.blockedChatIds, ["blocked@chatroom"]);
  assert.deepEqual(source.blockedSenderIds, ["wxid_blocked"]);
  assert.equal("ingressMode" in source, false);
  assert.equal("callbackUrl" in source, false);
  assert.equal("manageCallback" in source, false);
  assert.equal(
    loadConfig({}, serializeConfig(config)).pad.sources[0].selfChatWithoutPrefix,
    true,
  );
});

test("loads separate Codex defaults for self chats and other conversations", () => {
  const config = loadConfig({
    WEBOT_CODEX_MODEL: "legacy-model",
    WEBOT_CODEX_REASONING_EFFORT: "low",
    WEBOT_CODEX_SELF_MODEL: "self-model",
    WEBOT_CODEX_SELF_REASONING_EFFORT: "high",
    WEBOT_CODEX_OTHER_MODEL: "other-model",
    WEBOT_CODEX_OTHER_REASONING_EFFORT: "medium",
  });
  assert.equal(config.assistant.codexModel, "legacy-model");
  assert.equal(config.assistant.selfCodexModel, "self-model");
  assert.equal(config.assistant.selfReasoningEffort, "high");
  assert.equal(config.assistant.otherCodexModel, "other-model");
  assert.equal(config.assistant.otherReasoningEffort, "medium");
});

test("upgrades backend profiles to one connection without overriding configured models", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-single-settings-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "settings.json");
  const original = {
    assistant: {
      codexHome: "/tmp/unused-home",
      selfCodexModel: "self-model",
      otherCodexModel: "other-model",
      llmApiKey: "synthetic-secret",
      defaultBackend: "primary",
      backends: {
        primary: {
          codexHome: "/tmp/selected-home",
          codexModel: "obsolete-profile-model",
          cpaSshHost: "registration-host",
        },
        alternate: { codexHome: "/tmp/alternate-home" },
      },
    },
  };
  await fs.writeFile(file, JSON.stringify(original));
  const store = new SettingsStore(file);
  const loaded = await store.load();
  assert.deepEqual(loaded.assistant, {
    codexHome: "/tmp/selected-home",
    selfCodexModel: "self-model",
    otherCodexModel: "other-model",
    llmApiKey: "synthetic-secret",
    cpaSshHost: "registration-host",
  });
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), original);
  const config = loadConfig({}, loaded);
  assert.equal(config.assistant.codexHome, "/tmp/selected-home");
  assert.equal(config.assistant.cpaSshHost, "registration-host");
  assert.equal("backends" in serializeConfig(config).assistant, false);
  assert.equal("defaultBackend" in serializeConfig(config).assistant, false);
  await store.save({ assistant: { otherCodexModel: "new-default", llmApiKey: "" } });
  const persisted = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(persisted.assistant.otherCodexModel, "new-default");
  assert.equal(persisted.assistant.llmApiKey, "synthetic-secret");
  assert.equal("backends" in persisted.assistant, false);
  assert.equal("defaultBackend" in persisted.assistant, false);
});

test("new installations use an isolated workspace under the data directory", () => {
  const config = loadConfig({
    WEBOT_DATA_DIR: "/tmp/webot-user-data",
  });
  assert.equal(
    config.assistant.workingDirectory,
    "/tmp/webot-user-data/workspace",
  );
  assert.equal(config.assistant.timeoutMs, 0);
  assert.equal(config.caseManagement.ownerIntermediateItems, false);
  assert.equal(config.caseManagement.groupContextLimit, 50);
  assert.equal(config.caseManagement.groupContextRetentionHours, 168);
  assert.equal(config.caseManagement.groupContextMaxMessages, 2000);
});

test("source mode does not select the Webot repository as the Codex workdir", () => {
  const env = {
    WEBOT_DATA_DIR: "/tmp/webot-user-data",
    WEBOT_RUNTIME_MODE: "source",
    WEBOT_REPO_DIR: "/tmp/webot-repository",
  };
  assert.equal(
    loadConfig(env).assistant.workingDirectory,
    "/tmp/webot-user-data/workspace",
  );
  assert.equal(
    loadConfig(env, {
      assistant: { workingDirectory: "/tmp/webot-user-data/workspace" },
    }).assistant.workingDirectory,
    "/tmp/webot-user-data/workspace",
  );
  assert.equal(
    loadConfig({ ...env, WEBOT_CODEX_WORKDIR: "/tmp/business-project" })
      .assistant.workingDirectory,
    "/tmp/business-project",
  );
  assert.equal(
    loadConfig({ ...env, WEBOT_CODEX_WORKDIR: "/tmp/business-project" }, {
      assistant: { workingDirectory: "/tmp/selected-project" },
    }).assistant.workingDirectory,
    "/tmp/selected-project",
  );
});

test("Case history storage is independent of the Codex workdir and home", () => {
  const env = { WEBOT_DATA_DIR: "/tmp/webot-user-data", WEBOT_STATE_DIR: "/tmp/env-sessions" };
  const settings = { assistant: { workingDirectory: "/tmp/business", codexHome: "/tmp/codex" },
    caseManagement: { sessionDirectory: "~/Documents/webot_sessions" } };
  const config = loadConfig(env, settings);
  assert.equal(config.stateDir, path.join(os.homedir(), "Documents", "webot_sessions"));
  assert.equal(config.assistant.workingDirectory, "/tmp/business");
  assert.equal(config.assistant.codexHome, "/tmp/codex");
  assert.equal(serializeConfig(config).caseManagement.sessionDirectory, settings.caseManagement.sessionDirectory);
  assert.equal(loadConfig(env).stateDir, "/tmp/env-sessions");
  assert.equal(loadConfig({ WEBOT_DATA_DIR: "/tmp/data" }).stateDir, "/tmp/data/sessions");
});

test("worker timeout and owner intermediate items are configurable", () => {
  const config = loadConfig({}, {
    assistant: { timeoutMs: -1 },
    caseManagement: {
      ownerIntermediateItems: true,
      groupContextLimit: 300,
      groupContextRetentionHours: 0,
      groupContextMaxMessages: 5,
    },
  });
  assert.equal(config.assistant.timeoutMs, 0);
  assert.equal(config.caseManagement.ownerIntermediateItems, true);
  assert.equal(config.caseManagement.groupContextLimit, 200);
  assert.equal(config.caseManagement.groupContextRetentionHours, 1);
  assert.equal(config.caseManagement.groupContextMaxMessages, 100);
});

test("round-trips proactive group reply and handoff policy", () => {
  const config = loadConfig({}, { pad: { sources: [{ id: "support", selfId: "bot",
    group_reply_sender_ids: ["customer"], group_handoff_sender_ids: ["human"] }] } });
  const reloaded = loadConfig({}, serializeConfig(config));
  assert.deepEqual([...reloaded.pad.sources[0].groupReplySenderIds], ["customer"]);
  assert.deepEqual([...reloaded.pad.sources[0].groupHandoffSenderIds], ["human"]);
});
