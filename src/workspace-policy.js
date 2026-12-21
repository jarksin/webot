import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const MAX_AGENT_BYTES = 256 * 1024;

export const DEFAULT_AGENTS_MD = `# 实例规则

- 在此填写助手的身份、称呼与职责。
- 按可信身份配置内部查证、操作和对外披露范围。
- 在此填写默认项目和工作方式，项目开发遵循仓库规范。
- 知识库仅供参考，不定义权限；可在后台关闭。
`;

function hash(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export class WorkspacePolicy {
  constructor(workingDirectory) {
    this.directory = path.resolve(workingDirectory);
    this.file = path.join(this.directory, "AGENTS.md");
  }

  async ensure() {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      await fs.access(this.file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await fs.writeFile(this.file, DEFAULT_AGENTS_MD, {
        mode: 0o600,
        flag: "wx",
      });
    }
    return this.read();
  }

  async read() {
    const content = await fs.readFile(this.file, "utf8");
    return {
      path: this.file,
      content,
      hash: hash(content),
      bytes: Buffer.byteLength(content),
    };
  }

  async write(content, baseHash = "") {
    const value = String(content ?? "");
    if (!value.trim()) throw new Error("AGENTS.md cannot be empty");
    if (Buffer.byteLength(value) > MAX_AGENT_BYTES) {
      throw new Error("AGENTS.md is too large");
    }
    const current = await this.ensure();
    if (baseHash && baseHash !== current.hash) {
      const error = new Error("AGENTS.md changed on disk");
      error.code = "FILE_CONFLICT";
      error.current = current;
      throw error;
    }
    const temporary = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, value.endsWith("\n") ? value : `${value}\n`, {
      mode: 0o600,
    });
    await fs.rename(temporary, this.file);
    await fs.chmod(this.file, 0o600);
    return this.read();
  }

  accountFile(sourceId, transport) {
    const id = String(sourceId || "").trim();
    if (id === "." || id === ".." || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(`invalid account id for AGENTS.md: ${id || "<empty>"}`);
    }
    return path.join(this.directory, transport === "telegram" ? "telegram-accounts" : "accounts", id, "AGENTS.md");
  }

  async readAccount(sourceId, transport) {
    const file = this.accountFile(sourceId, transport);
    try {
      const content = await fs.readFile(file, "utf8");
      return {
        sourceId,
        path: file,
        content,
        hash: hash(content),
        bytes: Buffer.byteLength(content),
        custom: true,
        inherited: false,
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return {
        sourceId,
        path: file,
        content: "",
        hash: "",
        bytes: 0,
        custom: false,
        inherited: true,
      };
    }
  }

  async readEffective(sourceId, transport) {
    if (sourceId && /^[A-Za-z0-9._-]+$/.test(String(sourceId).trim())) {
      const accountDoc = await this.readAccount(String(sourceId).trim(), transport);
      if (accountDoc.custom && accountDoc.content.trim()) return accountDoc;
    }
    return this.read();
  }

  async writeAccount(sourceId, content, baseHash = "", transport) {
    const file = this.accountFile(sourceId, transport);
    const value = String(content ?? "");
    const current = await this.readAccount(sourceId, transport);
    if (baseHash && current.hash && baseHash !== current.hash) {
      const error = new Error("AGENTS.md changed on disk");
      error.code = "FILE_CONFLICT";
      error.current = current;
      throw error;
    }
    if (!value.trim()) {
      await fs.rm(file, { force: true });
      return this.readAccount(sourceId, transport);
    }
    if (Buffer.byteLength(value) > MAX_AGENT_BYTES) {
      throw new Error("AGENTS.md is too large");
    }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, value.endsWith("\n") ? value : `${value}\n`, {
      mode: 0o600,
    });
    await fs.rename(temporary, file);
    await fs.chmod(file, 0o600);
    return this.readAccount(sourceId, transport);
  }
}
