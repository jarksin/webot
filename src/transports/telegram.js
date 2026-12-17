import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { normalizeTelegramBridgeEvent } from "../normalize.js";
import { telegramSourceForMessage } from "../telegram-sources.js";

const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 15_000;
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 5_000;
const MAX_INBOUND_IMAGE_BYTES = 32 * 1024 * 1024;

function safeFileSegment(value, fallback) {
  const segment = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 120);
  return segment || fallback;
}

function imageExtension(attachment = {}) {
  const filename = path.extname(String(attachment.filename || ""));
  if (/^\.[A-Za-z0-9]{1,8}$/.test(filename)) return filename.toLowerCase();
  const mime = String(attachment.mime || "").toLowerCase();
  const match = mime.match(/^image\/(jpeg|png|gif|webp|bmp|heic|avif)$/);
  return match ? `.${match[1] === "jpeg" ? "jpg" : match[1]}` : ".img";
}

function replyMessageId(message = {}) {
  const value = Number(message.telegramMessageId || 0);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export class TelegramTransport {
  constructor(config, outboundMode, logger = console) {
    this.config = config;
    this.outboundMode = outboundMode;
    this.logger = logger;
    this.clients = new Map();
  }

  setClients(clients) {
    this.clients = new Map(
      (clients || []).map((client) => [client.source.id, client]),
    );
  }

  source(message = {}) {
    const source = telegramSourceForMessage(
      { telegram: this.config },
      message,
    );
    if (!source) {
      throw new Error(
        `Telegram source is not configured: ${message.sourceId || "<empty>"}`,
      );
    }
    if (source.enabled === false || this.channelEnabled?.() === false) throw new Error("Telegram channel is disabled");
    return source;
  }

  client(message = {}) {
    const source = this.source(message);
    const client = this.clients.get(source.id);
    if (!client) {
      throw new Error(`Telegram source is unavailable: ${source.id}`);
    }
    return client;
  }

  async send(message, text) {
    const source = this.source(message);
    if (this.outboundMode !== "live") {
      this.logger.info("telegram outbound dry-run", {
        sourceId: source.id,
        chatId: message.chatId,
        bytes: Buffer.byteLength(String(text || "")),
      });
      return { ok: true, dryRun: true };
    }
    const result = await this.client(message).request({
      action: "send_message",
      chat_id: message.replyTarget || message.chatId,
      text: String(text || ""),
      reply_to: message.chatType === "group"
        ? replyMessageId(message)
        : undefined,
    });
    return { ok: true, result };
  }

  async sendArtifact(message, artifact) {
    const source = this.source(message);
    const filePath = String(artifact?.path || "");
    if (!filePath || !fs.statSync(filePath).isFile()) {
      throw new Error("Telegram attachment path is not a file");
    }
    if (this.outboundMode !== "live") {
      this.logger.info("telegram attachment dry-run", {
        sourceId: source.id,
        chatId: message.chatId,
        path: filePath,
      });
      return { ok: true, dryRun: true };
    }
    const result = await this.client(message).request({
      action: "send_file",
      chat_id: message.replyTarget || message.chatId,
      path: filePath,
      reply_to: message.chatType === "group"
        ? replyMessageId(message)
        : undefined,
    }, 180_000);
    return { ok: true, result };
  }

  async downloadInboundAttachment(message, attachment, dataDir) {
    const context = attachment?.downloadContext;
    if (
      attachment?.kind !== "image" ||
      context?.type !== "telegram" ||
      !context?.chatId ||
      !Number.isSafeInteger(Number(context.messageId)) ||
      Number(context.messageId) <= 0
    ) {
      throw new Error("attachment does not expose a Telegram image locator");
    }
    const source = this.source(message);
    const directory = path.join(
      path.resolve(dataDir),
      "inbound-media",
      "telegram",
      safeFileSegment(source.id, "default"),
    );
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const base = safeFileSegment(
      `${context.chatId}_${context.messageId}`,
      crypto.randomUUID(),
    );
    const filePath = path.join(directory, `${base}${imageExtension(attachment)}`);
    if (fs.existsSync(filePath)) {
      const existing = fs.statSync(filePath);
      if (existing.isFile() && existing.size > 0 && existing.size <= MAX_INBOUND_IMAGE_BYTES) {
        return {
          localPath: filePath,
          filename: path.basename(filePath),
          mime: attachment.mime || "application/octet-stream",
          size: existing.size,
        };
      }
    }
    const temporary = `${filePath}.${process.pid}.tmp`;
    try {
      const result = await this.client(message).request({
        action: "download_media",
        chat_id: context.chatId,
        message_id: Number(context.messageId),
        path: temporary,
      }, 180_000);
      if (!fs.existsSync(temporary)) {
        throw new Error("Telegram image download returned no file");
      }
      const downloaded = fs.statSync(temporary);
      if (!downloaded.isFile() || downloaded.size <= 0 || downloaded.size > MAX_INBOUND_IMAGE_BYTES) {
        throw new Error("Telegram image download returned an invalid size");
      }
      fs.renameSync(temporary, filePath);
      return {
        localPath: filePath,
        filename: path.basename(filePath),
        mime: result.mime || attachment.mime || "application/octet-stream",
        size: downloaded.size,
      };
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }
}

export class TelegramBridgeClient {
  constructor(
    source,
    onMessage,
    logger = console,
    options = {},
  ) {
    this.source = source;
    this.onMessage = onMessage;
    this.logger = logger;
    this.spawn = options.spawnImpl || spawn;
    this.onIdentity = options.onIdentity;
    this.selfCommandPrefixes = options.selfCommandPrefixes || [
      ...(source.triggerKeywords || []),
      ...(source.botNames || []),
    ];
    this.child = null;
    this.buffer = "";
    this.pending = new Map();
    this.reconnectTimer = null;
    this.healthTimer = null;
    this.stopped = true;
    this.ready = false;
    this.connectedAt = 0;
    this.lastMessageAt = 0;
    this.lastHealthCheckAt = 0;
    this.lastError = "";
    this.reconnects = 0;
    this.selfId = "";
    this.healthCheckIntervalMs = Math.max(
      1,
      Number(
        options.healthCheckIntervalMs || DEFAULT_HEALTH_CHECK_INTERVAL_MS,
      ),
    );
    this.healthCheckTimeoutMs = Math.max(
      1,
      Number(
        options.healthCheckTimeoutMs || DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
      ),
    );
  }

  start() {
    if (!this.stopped || this.child) return;
    this.stopped = false;
    this.connect();
  }

  connect() {
    if (this.stopped || this.child) return;
    this.ready = false;
    this.lastError = "";
    const args = [
      "-u",
      this.source.bridgeScript,
      "--session",
      this.source.sessionPath,
      this.source.listenSelf ? "--listen-self" : "--no-listen-self",
    ];
    const child = this.spawn(this.source.pythonBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        TG_API_ID: this.source.apiId,
        TG_API_HASH: this.source.apiHash,
        TG_SESSION_PATH: this.source.sessionPath,
        TG_SELF_COMMAND_PREFIXES: JSON.stringify(this.selfCommandPrefixes),
      },
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.consume(child, chunk));
    child.stderr.on("data", (chunk) => {
      if (this.child !== child) return;
      const detail = String(chunk || "").trim().slice(-1000);
      if (detail) {
        this.logger.warn("telegram bridge stderr", {
          sourceId: this.source.id,
          detail,
        });
      }
    });
    child.once("error", (error) => this.disconnected(child, error));
    child.once("close", (code, signal) => {
      this.disconnected(
        child,
        new Error(
          `Telegram bridge exited (${code ?? "null"}${
            signal ? `, ${signal}` : ""
          })`,
        ),
      );
    });
  }

  consume(child, chunk) {
    if (this.child !== child) return;
    this.buffer += String(chunk || "");
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) {
      this.recycle(
        child,
        new Error("Telegram bridge line exceeds 1 MiB"),
      );
      return;
    }
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        this.handle(child, JSON.parse(line));
      } catch (error) {
        this.logger.warn("invalid telegram bridge event", {
          sourceId: this.source.id,
          error: error.message,
        });
      }
    }
  }

  handle(child, event) {
    if (this.child !== child) return;
    if (event?.type === "ready") {
      if (this.onIdentity && !this.onIdentity(event.self_id)) {
        this.recycle(child, new Error("Telegram 账号身份不匹配，请重新授权"));
        return;
      }
      this.ready = true;
      this.connectedAt = Date.now();
      this.lastError = "";
      this.selfId = String(event.self_id || "");
      this.logger.info("telegram bridge ready", {
        sourceId: this.source.id,
        accountType: event.account_type || "unknown",
      });
      this.scheduleHealthCheck(child);
      return;
    }
    if (event?.type === "response") {
      const pending = this.pending.get(String(event.id || ""));
      if (!pending || pending.child !== child) return;
      this.pending.delete(String(event.id));
      clearTimeout(pending.timer);
      if (event.ok) pending.resolve(event);
      else pending.reject(new Error(event.error || "Telegram request failed"));
      return;
    }
    if (event?.type === "fatal") {
      this.recycle(
        child,
        new Error(event.error || "Telegram bridge failed"),
      );
      return;
    }
    if (event?.type !== "message" || !this.ready) return;
    const message = normalizeTelegramBridgeEvent(event, this.source);
    if (!message) return;
    this.lastMessageAt = Date.now();
    Promise.resolve(this.onMessage(message)).catch((error) => {
      this.logger.error("telegram inbound failed", {
        sourceId: this.source.id,
        error: error.message,
      });
    });
  }

  request(payload, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    return this.requestForChild(this.child, payload, timeoutMs);
  }

  async probe() {
    if (!this.ready) return { ready: false, lastError: this.reconnectTimer ? "等待重连" : "尚未连接" };
    if ([...this.pending.values()].some((request) => request.action !== "health")) {
      return { ready: false, lastError: "连接忙，请稍后再检测" };
    }
    const started = Date.now();
    try {
      const result = await this.request({ action: "probe" }, 10_000);
      if (!result.connected) return { ready: false, lastError: "无法验证当前账号，请检查登录授权" };
      this.lastHealthCheckAt = Date.now();
      return { ready: true, latencyMs: this.lastHealthCheckAt - started };
    } catch {
      return { ready: false, lastError: "Telegram 请求超时或失败，请检查网络和授权" };
    }
  }

  requestForChild(child, payload, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (
      !child ||
      child !== this.child ||
      !this.ready ||
      !child.stdin.writable
    ) {
      return Promise.reject(new Error("Telegram bridge is not ready"));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Telegram request timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { child, action: payload.action, resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  clearHealthTimer() {
    clearTimeout(this.healthTimer);
    this.healthTimer = null;
  }

  scheduleHealthCheck(child) {
    this.clearHealthTimer();
    if (this.stopped || this.child !== child || !this.ready) return;
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      void this.checkHealth(child);
    }, this.healthCheckIntervalMs);
    this.healthTimer.unref?.();
  }

  async checkHealth(child) {
    if (this.stopped || this.child !== child || !this.ready) return;
    // Python processes commands serially. A probe queued behind a valid
    // upload/send must not terminate that operation after only five seconds.
    if ([...this.pending.values()].some((request) =>
      request.child === child && request.action !== "health"
    )) {
      this.scheduleHealthCheck(child);
      return;
    }
    try {
      const response = await this.requestForChild(
        child,
        { action: "health" },
        this.healthCheckTimeoutMs,
      );
      if (response.connected !== true) {
        throw new Error("Telegram bridge reported a disconnected client");
      }
      this.lastHealthCheckAt = Date.now();
      this.scheduleHealthCheck(child);
    } catch (error) {
      if (this.child !== child) return;
      this.recycle(
        child,
        new Error(`Telegram health check failed: ${error.message}`),
      );
    }
  }

  recycle(child, error) {
    if (this.child !== child) return;
    this.disconnected(child, error);
    try {
      child.kill("SIGTERM");
    } catch {
      // The bridge is already exiting.
    }
  }

  disconnected(child, error) {
    if (this.child !== child) return;
    this.clearHealthTimer();
    this.child = null;
    this.ready = false;
    this.buffer = "";
    this.lastError = String(error?.message || error || "");
    for (const [id, pending] of this.pending) {
      if (pending.child !== child) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error("Telegram bridge disconnected"));
      this.pending.delete(id);
    }
    if (this.stopped || this.reconnectTimer) return;
    this.reconnects += 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnects, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearHealthTimer();
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (child) {
      child.stdin.end();
      child.kill("SIGTERM");
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Telegram bridge stopped"));
    }
    this.pending.clear();
  }

  status() {
    return {
      sourceId: this.source.id,
      connected: Boolean(this.child && this.ready),
      connectionState: this.stopped
        ? "stopped"
        : this.ready
          ? "connected"
          : this.reconnectTimer ? "reconnecting" : "connecting",
      connectedAt: this.connectedAt || null,
      lastMessageAt: this.lastMessageAt || null,
      lastHealthCheckAt: this.lastHealthCheckAt || null,
      lastError: this.lastError,
      reconnects: this.reconnects,
      selfId: this.selfId,
    };
  }
}
