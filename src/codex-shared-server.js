import { randomUUID } from "node:crypto";
import path from "node:path";
import WebSocket from "ws";

export function sharedServerURL(value) {
  if (!String(value || "").trim()) return "";
  const url = new URL(String(value).trim());
  // This integration deliberately supports a local server without bearer tokens.
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Codex shared App Server must use ws://127.0.0.1 or ws://[::1] without credentials");
  }
  return url.href;
}

export class SharedAppServerClient {
  constructor({ url, expectedHome, ownsServerRequest, onNotification, onClose, signal }) {
    this.url = sharedServerURL(url);
    this.onNotification = onNotification;
    this.onClose = onClose;
    this.expectedHome = expectedHome;
    this.ownsServerRequest = ownsServerRequest;
    this.signal = signal;
    this.pending = new Map();
    this.closing = false;
    this.socket = null;
  }

  async start() {
    this.signal?.throwIfAborted();
    const socket = new WebSocket(this.url, { handshakeTimeout: 10_000, maxPayload: 100 << 20 });
    this.socket = socket;
    const initializeTimeout = setTimeout(() => socket.terminate(), 10_000);
    initializeTimeout.unref();
    this.abort = () => socket.terminate();
    this.signal?.addEventListener("abort", this.abort, { once: true });
    socket.on("message", (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.method) {
        if (message.id !== undefined) {
          if (!this.ownsServerRequest?.(message)) return;
          // Approval and tool execution belong to the selected turn's host;
          // Webot never approves an incoming server request implicitly.
          socket.send(JSON.stringify({ id: message.id, error: {
            code: -32601, message: "Webot does not handle server-initiated requests",
          } }));
        } else this.onNotification?.(message);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message || "Codex shared App Server request failed");
        error.code = message.error.code;
        error.data = message.error.data;
        pending.reject(error);
      } else pending.resolve(message.result);
    });
    socket.on("error", (error) => this.disconnected(error));
    socket.on("close", () => this.disconnected(new Error("Codex shared App Server connection closed")));
    try {
      await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
        socket.once("close", () => reject(new Error("Codex shared App Server closed before connecting")));
      });
      const initialized = await this.request("initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "webot", title: "Webot", version: "0.6" },
      });
      if (this.expectedHome && (!initialized?.codexHome ||
          path.resolve(initialized.codexHome) !== path.resolve(this.expectedHome))) {
        throw new Error("Codex shared App Server uses a different Codex home; check its credentials and history configuration");
      }
      this.notify("initialized", {});
    } finally {
      clearTimeout(initializeTimeout);
      // After connection setup the runner owns turn cancellation. Do not tear
      // down its connection before the turn/interrupt frame has been sent.
      this.signal?.removeEventListener("abort", this.abort);
    }
  }

  disconnected(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (!this.closing) this.onClose?.(error);
  }

  request(method, params) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Codex shared App Server is not connected"));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) { this.pending.delete(id); reject(error); }
      });
    });
  }

  notify(method, params) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ method, params }));
    }
  }

  async close() {
    this.closing = true;
    this.signal?.removeEventListener("abort", this.abort);
    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
      const socket = this.socket;
      await new Promise(resolve => {
        const timer = setTimeout(() => { socket.terminate(); resolve(); }, 1000);
        socket.once("close", () => { clearTimeout(timer); resolve(); });
        if (socket.readyState === WebSocket.OPEN) socket.close();
        else socket.terminate();
      });
    }
    this.disconnected(new Error("Webot disconnected from shared App Server"));
  }
}
