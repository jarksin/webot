import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assistantConfigForMessage } from "../src/assistant-routing.js";
import { childEnvironment, createCodexProvider } from "../src/codex-provider.js";
import { applyControlCommand, effectiveRuntime, parseControlCommand, runtimeOverrides } from "../src/control-commands.js";
import { CaseStore } from "../src/case-store.js";
import { SessionStore } from "../src/session-store.js";

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "webot-single-codex-"));
  await fs.writeFile(path.join(home, "config.toml"),
    'model = "local-fallback"\n[model_providers.example]\nenv_key = "EXAMPLE_KEY"\n');
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({
    OPENAI_API_KEY: "local-key", EXAMPLE_KEY: "local-custom-key",
  }));
  const caseStore = new CaseStore(path.join(home, "cases.sqlite"));
  const sessionStore = new SessionStore(path.join(home, "history"), 4);
  t.after(async () => {
    caseStore.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const config = {
    codexBin: process.execPath, codexHome: home,
    codexModel: "legacy-model", reasoningEffort: "low",
    selfCodexModel: "self-model", selfReasoningEffort: "high",
    otherCodexModel: "other-model", otherReasoningEffort: "medium",
    defaultBackend: "obsolete",
    backends: { obsolete: { codexHome: "/unused-home", codexModel: "obsolete-model" } },
  };
  return { home, config, caseStore, sessionStore };
}

test("all sessions use one connection and keep independent model overrides", async (t) => {
  const f = await fixture(t);
  const selected = [];
  const provider = createCodexProvider(f.config, {
    runCodex: async (config) => {
      selected.push([config.codexHome, config.codexModel, config.reasoningEffort]);
      return { text: "done" };
    },
  });
  for (const [caseId, chatType, selfConversation, overrides] of [
    ["self", "private", true, {}],
    ["group", "group", true, { backend: "obsolete" }],
    ["temporary", "private", true, { model: "temporary-model", reasoningEffort: "low" }],
  ]) {
    await provider.reply({
      caseId, message: { text: "run", chatType, selfConversation },
      history: [], runtimeOverrides: overrides,
    });
  }
  assert.deepEqual(selected, [
    [f.home, "self-model", "high"],
    [f.home, "other-model", "medium"],
    [f.home, "temporary-model", "low"],
  ]);
});

for (const command of ["/clear", "/new", "/reset", "/clear session", "/reset case", "/model default"]) {
  test(`${command} restores current Webot defaults without changing credentials`, async (t) => {
    const f = await fixture(t);
    const before = await fs.readFile(path.join(f.home, "auth.json"), "utf8");
    for (const self of [true, false]) {
      const caseId = self ? "self" : "group";
      const message = { chatType: self ? "private" : "group", selfConversation: true };
      f.caseStore.setRuntimeSetting(`assistant_model:${caseId}`, "temporary-model");
      f.caseStore.setRuntimeSetting(`assistant_effort:${caseId}`, "low");
      f.caseStore.setRuntimeSetting(`assistant_backend:${caseId}`, "obsolete");
      f.caseStore.setRuntimeSetting("assistant_model:other-session", "keep-model");
      await f.sessionStore.append(caseId, "user", "prior conversation");
      f.config[self ? "selfCodexModel" : "otherCodexModel"] = "updated-default";
      const routed = assistantConfigForMessage(f.config, message);
      const result = await applyControlCommand({
        command: parseControlCommand(command), caseId,
        caseStore: f.caseStore, sessionStore: f.sessionStore, config: routed,
      });
      assert.match(result.text, /updated-default/);
      assert.doesNotMatch(result.text, /后端|obsolete|legacy-model|local-fallback/);
      assert.equal(effectiveRuntime(f.caseStore, caseId, routed).model, "updated-default");
      assert.equal(runtimeOverrides(f.caseStore, caseId).model, "");
      assert.equal(f.caseStore.runtimeSetting("assistant_model:other-session"), "keep-model");
      if (command !== "/model default") {
        assert.equal(runtimeOverrides(f.caseStore, caseId).reasoningEffort, "");
        assert.deepEqual(await f.sessionStore.history(caseId), []);
      } else {
        assert.equal(runtimeOverrides(f.caseStore, caseId).reasoningEffort, "low");
        assert.equal((await f.sessionStore.history(caseId)).length, 1);
      }
    }
    assert.equal(await fs.readFile(path.join(f.home, "auth.json"), "utf8"), before);
  });
}

test("one local authentication file takes precedence and invalid credentials never inherit keys", async (t) => {
  const f = await fixture(t);
  const inherited = {
    OPENAI_API_KEY: "unrelated-key", EXAMPLE_KEY: "unrelated-custom-key",
    OPENAI_BASE_URL: "https://unrelated.invalid", PATH: "/bin",
  };
  const env = childEnvironment(f.config, inherited);
  assert.equal(env.CODEX_HOME, f.home);
  assert.equal(env.OPENAI_API_KEY, "local-key");
  assert.equal(env.EXAMPLE_KEY, "local-custom-key");
  assert.equal(env.OPENAI_BASE_URL, undefined);
  assert.equal(env.PATH, "/bin");
  await fs.writeFile(path.join(f.home, "auth.json"), "{}");
  const empty = childEnvironment(f.config, inherited);
  assert.equal(empty.OPENAI_API_KEY, undefined);
  assert.equal(empty.EXAMPLE_KEY, undefined);
  assert.equal(empty.OPENAI_BASE_URL, undefined);
  await fs.rm(path.join(f.home, "auth.json"));
  assert.equal(childEnvironment(f.config, inherited).OPENAI_API_KEY, inherited.OPENAI_API_KEY);
});

test("upgrade retires backend continuations once while retaining history, overrides, and unaffected sessions", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-single-migration-"));
  const file = path.join(directory, "cases.sqlite");
  let store = new CaseStore(file);
  t.after(async () => {
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const sessions = new SessionStore(path.join(directory, "history"), 4);
  const cases = ["legacy", "untouched"].map((name) => store.ingest({
    sourceId: "test", transport: "pad", chatType: "private", chatId: name,
    conversationId: `private:${name}`, senderId: name,
    messageId: name, timestamp: Date.now(), text: name,
  }, name).caseId);
  for (const caseId of cases) {
    store.startRun(caseId);
    store.finishRun(caseId, "replied");
    store.db.prepare("UPDATE worker_sessions SET codex_session_id=?, model=? WHERE case_id=?")
      .run(`${caseId}-continuation`, "prior-model", caseId);
    await sessions.append(caseId, "user", "retained conversation");
  }
  store.setRuntimeSetting(`assistant_backend:${cases[0]}`, "obsolete");
  store.setRuntimeSetting(`assistant_model:${cases[0]}`, "session-model");
  const before = store.workerSession(cases[0]);
  store.close();
  store = new CaseStore(file, { recoverInterruptedRuns: false });
  assert.equal(store.workerSession(cases[0]).codex_session_id, `${cases[0]}-continuation`);
  assert.equal(store.runtimeSetting(`assistant_backend:${cases[0]}`), "obsolete");
  store.close();
  store = new CaseStore(file);
  assert.equal(store.workerSession(cases[0]).codex_session_id, "");
  assert.equal(store.workerSession(cases[0]).model, before.model);
  assert.equal(store.workerSession(cases[0]).run_count, before.run_count);
  assert.equal(store.workerSession(cases[1]).codex_session_id, `${cases[1]}-continuation`);
  assert.equal(store.runtimeSetting(`assistant_backend:${cases[0]}`, ""), "");
  assert.equal(store.runtimeSetting(`assistant_model:${cases[0]}`), "session-model");
  assert.equal(store.detail(cases[0]).messages.length, 1);
  assert.equal((await sessions.history(cases[0]))[0].content, "retained conversation");
  store.db.prepare("UPDATE worker_sessions SET codex_session_id='new-continuation' WHERE case_id=?").run(cases[0]);
  store.close();
  store = new CaseStore(file);
  assert.equal(store.workerSession(cases[0]).codex_session_id, "new-continuation");
});
