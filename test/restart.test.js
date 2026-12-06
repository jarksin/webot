import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { WebotApplication } from "../src/application.js";
import { createSourceActivator, sourceCandidate } from "../src/source-activation.js";

test("explicit console restart can resolve the current committed revision", async () => {
  const options = {
    env: { WEBOT_RUNTIME_MODE: "source", WEBOT_SOURCE_REVISION: "a".repeat(40) },
    repoDir: "/fixture",
    run: async () => ({ stdout: "a".repeat(40) }),
    readFile: async () => '{"version":"0.6.40"}',
  };
  assert.equal(await sourceCandidate(options), null);
  assert.equal((await sourceCandidate({ ...options, includeCurrent: true })).revision, "a".repeat(40));
});

test("console restart submits only the pinned revision and source through the parent broker", async () => {
  let payload;
  const activation = createSourceActivator({
    env: { WEBOT_ACTIVATION_BROKER_URL: "http://broker.test" },
    now: () => 123,
    candidate: async ({ includeCurrent }) => {
      assert.equal(includeCurrent, true);
      return { revision: "a".repeat(40), version: "0.6.40" };
    },
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      assert.ok(options.signal);
      return { ok: true, json: async () => ({ ok: true, activation_id: "fixture" }) };
    },
  });
  const result = await activation.restartFromConsole({ sourceId: "fixture-source" });
  assert.equal(result.requested, true);
  assert.equal(payload.case_id, "console-restart-123");
  assert.equal(payload.expected_source_id, "fixture-source");
  assert.equal(payload.expected_source_revision, "a".repeat(40));
  assert.equal(payload.restart_mode, undefined);
});

test("confirmed manual restart submits immediately while workers are busy", async () => {
  let payload;
  const activation = createSourceActivator({
    env: { WEBOT_ACTIVATION_BROKER_URL: "http://broker.test" },
    idle: () => false,
    reserveIdle: () => assert.fail("manual restart must not wait for idle"),
    candidate: async () => ({ revision: "a".repeat(40), version: "0.6.42" }),
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  const result = await activation.restartFromConsole({ sourceId: "fixture", stopRunning: true });
  assert.equal(result.requested, true);
  assert.equal(payload.restart_mode, "stop_running");
  assert.match(payload.case_id, /^console-restart-\d+$/);
  assert.equal((await activation.activate({ caseId: "auto" })).reason, "manual-restart-pending");
});

test("manual restart cancels deferred automatic submissions", async () => {
  const scheduled = [];
  let submissions = 0;
  let idle = false;
  const activation = createSourceActivator({
    env: { WEBOT_ACTIVATION_BROKER_URL: "http://broker.test" },
    idle: () => idle,
    candidate: async () => ({ revision: "a".repeat(40), version: "0.6.42" }),
    schedule(callback) { scheduled.push(callback); return {}; },
    fetchImpl: async () => {
      submissions++;
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  await activation.activate({ caseId: "auto" });
  await activation.restartFromConsole({ sourceId: "fixture", stopRunning: true });
  idle = true;
  await scheduled.shift()();
  assert.equal(submissions, 1);
});

test("all reload modes accept offline ingress while settings must be settled", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return { ok: true, json: async () => ({ ok: true }) };
  });
  for (const mode of ["automatic", "idle", "manual"]) {
    const app = new WebotApplication({
      env: { WEBOT_RUNTIME_MODE: "source", WEBOT_ACTIVATION_BROKER_URL: "http://broker.test" },
      settingsStore: {},
    });
    app.config = { pad: { sources: [{ id: "offline", enabled: true }] } };
    app.status = () => ({
      ok: false,
      padSources: [{ id: "offline", enabled: true, websocket: { connected: false } }],
    });
    app.caseManager = { idle: () => true, reserveIdle: () => ({ release() {} }) };
    if (mode === "automatic") {
      assert.equal((await app.sourceActivator.activate({ caseId: "owner" })).requested, true);
    } else {
      app.pendingSettings = {};
      await assert.rejects(app.requestRestart({ stopRunning: mode === "manual" }), /尚未就绪/);
      app.pendingSettings = null;
      assert.equal((await app.requestRestart({ stopRunning: mode === "manual" })).requested, true);
    }
  }
  assert.equal(requests, 3);
});

function restartApplication(restartFromConsole) {
  const app = Object.create(WebotApplication.prototype);
  app.env = { WEBOT_RUNTIME_MODE: "source" };
  app.config = { pad: { sources: [{ id: "fixture", enabled: true }] } };
  app.restartResult = null;
  app.restartOperation = null;
  app.logger = { warn() {} };
  app.status = () => ({
    ok: true,
    padSources: [{ id: "fixture", enabled: true, websocket: { connected: true } }],
  });
  app.sourceActivator = { restartFromConsole };
  return app;
}

test("idle restart selects a connected Pad instead of an offline first account", async () => {
  let submitted;
  const app = restartApplication(async (options) => {
    submitted = options;
    return { requested: true };
  });
  app.config.pad.sources.unshift({ id: "offline", enabled: true });
  app.status = () => ({
    ok: false,
    padSources: [
      { id: "offline", enabled: true, websocket: { connected: false } },
      { id: "disabled", enabled: false, websocket: { connected: true } },
      { id: "fixture", enabled: true, websocket: { connected: true } },
    ],
  });
  assert.equal((await app.requestRestart()).requested, true);
  assert.deepEqual(submitted, { sourceId: "fixture", stopRunning: false });
});

test("launchd can restart a source installation with no Pad accounts", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", () => assert.fail("must not contact an HTTP broker"));
  const app = new WebotApplication({
    env: { WEBOT_RUNTIME_MODE: "source" },
    settingsStore: {},
    async launchdReload(candidate, options) { calls.push({ candidate, options }); },
  });
  app.status = () => ({ ok: false, padSources: [] });
  app.config = { pad: { sources: [] } };
  const result = await app.requestRestart({ stopRunning: true });
  assert.equal(result.requested, true);
  assert.deepEqual(calls, [{
    candidate: { version: result.version, revision: result.revision },
    options: { stopRunning: true },
  }]);
});

test("duplicate clicks share one request and acceptance is not completion", async () => {
  let calls = 0;
  let release;
  const app = restartApplication(async () => {
    calls++;
    await new Promise((resolve) => { release = resolve; });
    return { requested: true, revision: "a".repeat(40) };
  });
  const first = app.requestRestart();
  const second = app.requestRestart();
  assert.equal(calls, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].requested, true);
  assert.match(results[0].message, /等待/);
  assert.deepEqual(await app.requestRestart(), results[0]);
  assert.equal(calls, 1);
});

test("a known deferred reload failure permits a corrected console retry", async () => {
  const app = restartApplication(async () => ({ requested: true }));
  app.restartResult = { requested: false, failed: true, message: "known failure" };
  assert.equal((await app.requestRestart()).requested, true);
});

test("manual console restart can supersede an accepted idle restart", async () => {
  const modes = [];
  const app = restartApplication(async ({ stopRunning }) => {
    modes.push(stopRunning);
    return { requested: true };
  });
  await app.requestRestart();
  const result = await app.requestRestart({ stopRunning: true });
  assert.deepEqual(modes, [false, true]);
  assert.match(result.message, /停止运行任务/);
  await app.requestRestart({ stopRunning: true });
  assert.equal(modes.length, 2);
});

test("uncertain submissions never retry; known rejections can be corrected", async () => {
  for (const uncertain of [true, false]) {
    let calls = 0;
    const app = restartApplication(async () => {
      calls++;
      const error = new Error("fixture broker failure");
      error.activationUncertain = uncertain;
      throw error;
    });
    if (uncertain) {
      assert.equal((await app.requestRestart()).requested, false);
      assert.equal(app.restartResult.uncertain, true);
      assert.equal(app.restartResult.failed, false);
      await app.requestRestart();
    } else {
      await assert.rejects(app.requestRestart(), /fixture broker failure/);
      assert.equal(app.restartResult.failed, true);
      assert.match(app.restartResult.message, /重启未提交/);
      await assert.rejects(app.requestRestart(), /fixture broker failure/);
    }
    assert.equal(calls, uncertain ? 1 : 2);
  }
});

test("restart endpoint requires a local same-origin console nonce and explicit confirmation", async (t) => {
  let calls = 0;
  const config = loadConfig({ WEBOT_HOST: "127.0.0.1", WEBOT_PORT: "0" });
  const application = {
    config,
    startConnectors() {},
    stopConnectors() {},
    status: () => ({ ok: true, runtime: {} }),
    requestRestart: async ({ stopRunning }) => {
      calls++;
      assert.equal(stopRunning, true);
      return { requested: true, message: "waiting" };
    },
  };
  const server = createServer({ application, config, logger: { error() {} } });
  const address = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${address.port}`;
  const html = await fetch(base).then((r) => r.text());
  const token = html.match(/name="webot-restart-token" content="([a-f0-9]{64})"/)?.[1];
  assert.ok(token);
  async function post(headers, body = { confirm: true }) {
    return fetch(`${base}/api/admin/service/restart`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }
  const correct = { Origin: base, "X-Webot-Restart-Token": token };
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ ...correct, Origin: "http://evil.invalid" })).status, 403);
  assert.equal((await post({ ...correct, "X-Webot-Restart-Token": "wrong" })).status, 403);
  assert.equal((await post(correct, {})).status, 400);
  assert.equal((await post(correct, { confirm: true, mode: "invalid" })).status, 400);
  assert.equal(calls, 0);
  const response = await post(correct, { confirm: true, mode: "stop_running" });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).restart.requested, true);
  assert.equal(calls, 1);
});
