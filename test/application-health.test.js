import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { WebotApplication } from "../src/application.js";
import { loadConfig } from "../src/config.js";

function fixture(options = {}) {
  const app = new WebotApplication({
    env: {},
    settingsStore: { file: "/fixture/settings.json" },
    ...options,
  });
  app.config = loadConfig({ WEBOT_CHANNELS: "pad" });
  app.config.pad.sources = [
    { id: "active", enabled: true },
    { id: "disabled", enabled: false },
  ];
  app.workspacePolicy = { file: "/fixture/AGENTS.md" };
  app.knowledgeBase = { status: () => ({}), start() {} };
  app.caseStore = { stats: () => ({}), runtimeSetting: (_, fallback) => fallback };
  app.caseManager = { status: () => ({}), resumePending: () => ({ queued: 0 }) };
  return app;
}

test("Webot readiness follows its WS, not stale account or aggregate probes", () => {
  const app = fixture();
  let connected = true;
  app.padClients = [{
    source: { id: "active" },
    status: () => ({ connected }),
  }];
  app.padStatuses.set("active", { ready: false, lastError: "HTTP404" });
  assert.equal(app.status().ok, true);
  app.padStatuses.clear();
  assert.equal(app.status().ok, true);
  connected = false;
  app.padStatuses.set("active", { ready: true });
  assert.equal(app.status().ok, false);
  assert.deepEqual(app.status().ingress.degradedSourceIds, ["pad:active"]);
});

test("an enabled source without a WS is unhealthy", () => {
  const app = fixture();
  assert.equal(app.status().ok, false);
  app.config.pad.sources = [];
  assert.equal(app.status().ok, false);
});

test("source restart support needs a controller or a launchd handoff", () => {
  const app = fixture({ env: { WEBOT_RUNTIME_MODE: "source" } });
  assert.equal(app.status().restart.supported, false);
  const configured = fixture({ env: {
    WEBOT_RUNTIME_MODE: "source",
    WEBOT_ACTIVATION_BROKER_URL: "http://broker.invalid",
  } });
  assert.equal(configured.status().restart.supported, true);
  const launchd = fixture({
    env: { WEBOT_RUNTIME_MODE: "source" },
    launchdReload: async () => {},
  });
  assert.equal(launchd.status().restart.supported, true);
});

test("automatic reload submits with offline ingress without reporting it healthy", async () => {
  for (const padConnected of [true, false]) {
    let submitted;
    const app = fixture({
      env: {
        WEBOT_RUNTIME_MODE: "source",
        WEBOT_SOURCE_REVISION: "0".repeat(40),
        WEBOT_REPO_DIR: fileURLToPath(new URL("..", import.meta.url)),
        WEBOT_ACTIVATION_BROKER_URL: "http://broker.invalid",
      },
      fetchImpl: async (_url, options) => {
        submitted = JSON.parse(options.body);
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    app.config.channels.add("telegram");
    app.config.telegram.sources = [{ id: "offline", enabled: true }];
    app.padClients = [{
      source: { id: "active" },
      status: () => ({ connected: padConnected }),
    }];
    app.caseManager.idle = () => true;
    app.caseManager.reserveIdle = () => ({ release() {} });
    const before = app.status().ingress;
    assert.equal(before.ready, false);
    assert.equal((await app.sourceActivator.activate({
      caseId: "owner-case", sourceId: "active", message: { text: "update" },
    })).requested, true);
    assert.equal(submitted.expected_source_id, "active");
    assert.equal(submitted.restart_mode, undefined, "automatic reload must not cancel workers");
    assert.deepEqual(app.status().ingress, before);
    assert.equal(app.status().ok, false);
  }
});

test("starting connectors resumes work without account HTTP probes or polling", async () => {
  const app = fixture();
  let starts = 0;
  let resumed = false;
  app.padClients = [{ start() { starts++; } }];
  app.probePads = () => assert.fail("startup must not probe account HTTP endpoints");
  app.caseManager.resumePending = () => {
    resumed = true;
    return { queued: 0 };
  };
  await app.startConnectors();
  assert.equal(starts, 1);
  assert.equal(resumed, true);
  assert.equal(app.padTimer, undefined);
});

test("restart status distinguishes submission errors from pending requests", () => {
  const app = fixture();
  for (const result of [
    { requested: false, failed: true, message: "connection refused" },
    { requested: false, uncertain: true, message: "acknowledgement lost" },
  ]) {
    app.restartResult = result;
    assert.equal(app.status().restart.pending, false);
    assert.equal(app.status().restart.error, result.message);
  }
  for (const result of [{ requested: true }, { pending: true }]) {
    app.restartResult = result;
    assert.equal(app.status().restart.pending, true);
    assert.equal(app.status().restart.error, "");
  }
});
