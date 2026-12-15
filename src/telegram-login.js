import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { loadConfig } from "./config.js";

export class TelegramLogin {
  constructor(app, launch = spawn) {
    this.app = app;
    this.launch = launch;
  }

  identity(source) {
    return source.verifiedId || this.app.caseStore.runtimeSetting(`telegram_identity:${source.id}`, "");
  }

  start({ sourceId, apiId, apiHash }) {
    if (this.job) throw new Error("已有登录进行中，请先取消或等待过期");
    const { config, env } = this.app;
    const sources = config.telegram.sources;
    const existing = sources.find((s) => s.id === sourceId);
    if (sourceId && !existing) throw new Error("Telegram 账号不存在");
    if (existing && !this.identity(existing)) throw new Error("无法核实原账号，请作为新账号添加");
    const template = existing || sources.find((s) => s.apiId && s.apiHash);
    const id = existing?.id || `telegram-${randomUUID().slice(0, 12)}`;
    const credentials = template?.apiId && template.apiHash ? {
      apiIdEnv: template.apiIdEnv, apiHashEnv: template.apiHashEnv,
      apiIdFile: template.apiIdFile, apiHashFile: template.apiHashFile,
      apiId: template.apiIdFile || env[template.apiIdEnv] ? "" : template.apiId,
      apiHash: template.apiHashFile || env[template.apiHashEnv] ? "" : template.apiHash,
    } : { apiId, apiHash };
    const source = loadConfig(env, { telegram: { sources: [{
      id, pythonBin: template?.pythonBin, ...credentials,
    }] } }).telegram.sources[0];
    if (!source.apiId || !source.apiHash) throw new Error("请配置 Telegram API ID 和 API Hash");
    const root = path.join(config.dataDir, "telegram-sessions");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const directory = fs.mkdtempSync(path.join(root, "login-"));
    const sessionPath = path.join(directory, "account.session");
    const child = this.launch(source.pythonBin, ["-u", source.bridgeScript, "--login", "--session", sessionPath], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, TG_API_ID: source.apiId, TG_API_HASH: source.apiHash },
    });
    const job = this.job = {
      token: randomUUID(), child, directory, id, sessionPath, credentials,
      existing, pythonBin: source.pythonBin, state: { type: "connecting" },
    };
    job.timer = setTimeout(() => this.cancel(job), 180_000);
    job.timer.unref();
    const fail = () => { job.state = { type: "failed" }; };
    child.once("error", fail);
    child.stdin.on("error", fail);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (job !== this.job) return;
      try {
        const event = JSON.parse(line);
        if (event.type === "qr") job.state = { type: "qr", png: event.png };
        else if (event.type === "password") job.state = { type: "password", retry: event.retry };
        else if (event.type === "authorized" && /^tg:\d+$/.test(event.selfId)) job.user = event;
        else fail();
      } catch { fail(); }
    });
    child.once("close", (code) => {
      if (code === 0 && job.user) job.state = { type: "ready" };
      else fail();
    });
    return { token: job.token, ...job.state };
  }

  cancel(job) {
    if (this.job !== job || job.saving) return;
    clearTimeout(job.timer);
    this.job = null;
    job.child.stdin.end();
    job.child.kill();
    fs.rmSync(job.directory, { recursive: true, force: true });
  }

  async request(input) {
    if (input.action === "start") {
      if (this.app.pendingSettings || this.app.settingsApplying) throw new Error("请等待配置生效");
      return this.start(input);
    }
    const job = this.job;
    if (!job || input.token !== job.token) throw new Error("登录已过期，请重新扫码");
    if (job.saving) return { type: "saving" };
    if (input.action === "cancel") {
      this.cancel(job);
      return { type: "cancelled" };
    }
    if (input.action === "password" && job.state.type === "password" && typeof input.password === "string") {
      job.state = { type: "connecting" };
      job.child.stdin.write(`${JSON.stringify({ password: input.password })}\n`);
    }
    if (job.state.type === "failed") {
      this.cancel(job);
      throw new Error("Telegram 登录失败，请检查网络、API 配置、二次验证及 Python 的 telethon 和 qrcode 依赖");
    }
    if (job.state.type !== "ready") return job.state;
    if (input.action !== "poll") throw new Error("无效登录操作");

    const { selfId, name } = job.user;
    const { config } = this.app;
    const existing = config.telegram.sources.find((s) => s.id === job.id);
    const duplicate = config.telegram.sources.some((s) => s.id !== job.id && this.identity(s) === selfId);
    if (duplicate || this.app.pendingSettings || this.app.settingsApplying ||
        (job.existing && (!existing || this.identity(existing) !== selfId))) {
      this.cancel(job);
      throw new Error(duplicate ? "此 Telegram 账号已接入" : "账号或配置不匹配，原授权未更改");
    }
    const sources = config.telegram.sources.map(({ id }) => ({ id }));
    const entry = existing ? sources.find((s) => s.id === job.id) : {
      id: job.id, displayName: name || job.id, enabled: true, trustSelfAsOwner: false,
      listenSelf: false, ignoreAllowlist: false, assistant: { autoRun: false, autoSend: false },
    };
    if (!existing) sources.push(entry);
    Object.assign(entry, job.credentials, {
      pythonBin: job.pythonBin, sessionPath: job.sessionPath, verifiedId: selfId,
    });
    job.saving = true;
    clearTimeout(job.timer);
    try {
      const result = await this.app.updateSettings({
        channels: [...new Set([...config.channels, "telegram"])], telegram: { sources },
      });
      return { type: "done", sourceId: job.id, apply: result.apply };
    } catch (error) {
      // A successful settings write can precede a failed connector rebuild.
      if (!this.app.settingsStore.current().telegram?.sources?.some((s) => s.sessionPath === job.sessionPath)) {
        fs.rmSync(job.directory, { recursive: true, force: true });
      }
      throw error;
    } finally {
      this.job = null;
    }
  }
}
