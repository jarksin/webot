#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { loadConfig } from "../src/config.js";
import { childEnvironment, resolveCodexBin } from "../src/codex-provider.js";

// Separate service lifetime: a Webot reload must not stop desktop-owned turns.
const dataDir = process.env.WEBOT_DATA_DIR || path.join(os.homedir(), "Library", "Application Support", "Webot");
const settingsFile = process.env.WEBOT_SETTINGS_FILE || path.join(dataDir, "settings.json");
const config = loadConfig(process.env, JSON.parse(await fs.readFile(settingsFile, "utf8"))).assistant;
const port = Number(process.env.WEBOT_CODEX_SERVER_PORT || 18121);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("invalid local App Server port");
const child = spawn(process.env.WEBOT_CODEX_SERVER_BIN || resolveCodexBin(config), ["app-server", "--listen", `ws://127.0.0.1:${port}`], {
  cwd: os.homedir(), env: childEnvironment(config), stdio: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.once("error", error => { console.error(error.message); process.exitCode = 1; });
child.once("exit", code => { process.exitCode = code ?? 1; });
