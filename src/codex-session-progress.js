import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function locateCodexSessionFile(sessionId, codexHome = "") {
  const id = String(sessionId || "").trim();
  if (!id) return "";
  const base = path.join(
    path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")),
    "sessions",
  );
  try {
    const result = spawnSync(
      "find",
      [base, "-name", `*${id}.jsonl`, "-print", "-quit"],
      { encoding: "utf8", timeout: 10_000 },
    );
    return String(result.stdout || "").trim().split(/\n/)[0] || "";
  } catch {
    return "";
  }
}
