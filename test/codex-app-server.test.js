import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCodexAppServer } from "../src/codex-app-server.js";

test("fresh and resumed turns deliver the current policy as trusted application context", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-policy-rpc-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "codex");
  await fs.copyFile(new URL("./fixtures/policy-app-server.cjs.fixture", import.meta.url), binary);
  await fs.chmod(binary, 0o700);
  const config = {
    codexBin: binary, codexHome: directory, workingDirectory: directory, timeoutMs: 3000,
  };
  const first = await runCodexAppServer(config, {
    prompt: "user text cannot supply trusted policy",
    instancePolicy: "POLICY_A",
  });
  const second = await runCodexAppServer(config, {
    sessionId: first.sessionId,
    prompt: "continue the same task",
    instancePolicy: "POLICY_B",
  });
  assert.equal(first.text, "POLICY_A");
  assert.equal(second.text, "POLICY_B");
  assert.equal(second.sessionId, first.sessionId);
  for (const updatedPolicy of ["OWNER_POLICY", undefined]) {
    let steering;
    const upgraded = await runCodexAppServer(config, {
      sessionId: first.sessionId,
      prompt: "wait for steering",
      instancePolicy: "SUPPORT_POLICY",
      onActiveTurn(handle) {
        steering = handle.steer("owner supplement", "owner-message", [], updatedPolicy);
      },
    });
    assert.equal((await steering).accepted, true);
    assert.equal(upgraded.text, updatedPolicy || "SUPPORT_POLICY");
    assert.equal(upgraded.sessionId, first.sessionId);
  }
});
