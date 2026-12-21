import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeHookEvent } from "./normalize.js";
import { validSignature } from "./security.js";
import { normalizeXianyuEvent } from "./xianyu-sources.js";
import {
  ADMIN_CSS,
  ADMIN_HTML,
  ADMIN_JS,
  CHAT_HTML, CHAT_CSS, CHAT_JS,
} from "./generated/admin-assets.js";

async function readBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function respond(response, status, body, contentType = "application/json", frame = "DENY") {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": frame,
  });
  if (typeof body === "string") {
    response.end(body);
    return;
  }
  response.end(`${JSON.stringify(body)}\n`);
}

function localRequest(request) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
    request.socket.remoteAddress,
  );
}

function adminHtml(application, restartToken) {
  let revision = "";
  try {
    revision = String(application?.status()?.runtime?.sourceRevision || "");
  } catch {
    revision = "";
  }
  const escaped = revision
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return ADMIN_HTML.replace("__WEBOT_RUNTIME_REVISION__", escaped)
    .replace("__WEBOT_RESTART_TOKEN__", restartToken);
}

export function createServer({
  application,
  config,
  runtime,
  padClient,
  padClients = padClient ? [padClient] : [],
  logger = console,
}) {
  const startedAt = Date.now();
  const restartToken = randomBytes(32).toString("hex");
  // Binding changes replace the same persisted source list, even across instances.
  let bindingWrites = Promise.resolve();
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      const currentConfig = application?.config || config;
      const currentRuntime = application?.runtime || runtime;
      if (request.method === "GET" && url.pathname === "/health") {
        const health = application?.status() || {
          ok: true,
          service: "webot",
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          channels: [...currentConfig.channels],
          outboundMode: currentConfig.outboundMode,
        };
        respond(
          response,
          health.ok === false ? 503 : 200,
          health,
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/") {
        respond(
          response,
          200,
          adminHtml(application, restartToken),
          "text/html; charset=utf-8",
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/assets/admin.css") {
        respond(response, 200, ADMIN_CSS, "text/css; charset=utf-8");
        return;
      }
      if (request.method === "GET" && url.pathname === "/assets/admin.js") {
        respond(
          response,
          200,
          ADMIN_JS,
          "text/javascript; charset=utf-8",
        );
        return;
      }

      if (url.pathname.startsWith("/api/portal-admin/") && application) {
        if (!localRequest(request)) {
          respond(response, 403, { ok: false, error: "local access only" });
          return;
        }
        const expected = String(application.env?.WEBOT_PORTAL_ADMIN_TOKEN || "");
        const provided = String(request.headers.authorization || "").replace(/^Bearer /, "");
        const left = Buffer.from(expected);
        const right = Buffer.from(provided);
        if (expected.length < 32 || left.length !== right.length || !timingSafeEqual(left, right)) {
          respond(response, 403, { ok: false, error: "portal admin unauthorized" });
          return;
        }
        const upsert = url.pathname === "/api/portal-admin/bindings/upsert";
        if (request.method === "POST" && (upsert || url.pathname === "/api/portal-admin/bindings/remove")) {
          const body = JSON.parse((await readBody(request, (upsert ? 64 : 16) * 1024)).toString("utf8"));
          const write = bindingWrites.then(() => upsert
            ? application.upsertPortalBinding(body)
            : application.removePortalBinding(body.instanceId));
          bindingWrites = write.catch(() => {});
          const result = await write;
          respond(response, 200, upsert ? { ok: true, binding: result } : { ok: true, ...result });
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/portal-admin/defaults") {
          try {
            const body = JSON.parse((await readBody(request, 512 * 1024)).toString("utf8"));
            respond(response, 200, { ok: true, ...application.chats.managePortalDefaults(body) });
          } catch (error) {
            respond(response, error.statusCode || 400, { ok: false, error: error.message });
          }
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/portal-admin/trial-backend") {
          try {
            const body = JSON.parse((await readBody(request, 64 * 1024)).toString("utf8"));
            respond(response, 200, { ok: true, ...await application.portalTrialBackend(body.operation, body.settings) });
          } catch (error) {
            respond(response, error.statusCode || 400, { ok: false, error: error.message });
          }
          return;
        }
        respond(response, 404, { ok: false, error: "not found" });
        return;
      }

      const chat = url.pathname.match(/^\/(chat|api\/portal-chat)\/(ui|style|script|accounts|account-name|conversations|messages|contacts|sync-contacts|settings|kb|send|test-backend|draft-action|case-list|case-detail|case-action|workers)$/);
      if (chat && application) {
        const [, prefix, action] = chat;
        const portal = prefix === "api/portal-chat";
        try {
          if (!portal && (!localRequest(request) ||
            !/^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$/.test(request.headers.host || ""))) {
            respond(response, 403, { ok: false, error: "local access only" });
            return;
          }
          const scoped = portal ? application.portalChatAccount(
            request.headers["x-webot-instance"], request.headers.authorization?.replace(/^Bearer /, ""),
            request.headers["x-webot-account"], request.headers["x-webot-product"],
          ) : undefined;
          const assets = {
            ui: [CHAT_HTML, "text/html; charset=utf-8"],
            style: [CHAT_CSS, "text/css; charset=utf-8"],
            script: [CHAT_JS, "text/javascript; charset=utf-8"],
          };
          if (request.method === "GET" && assets[action]) {
            respond(response, 200, ...assets[action], "SAMEORIGIN");
            return;
          }
          const postActions = new Set(["send", "sync-contacts", "test-backend", "draft-action", "case-action"]);
          const write = (postActions.has(action) && request.method === "POST") ||
            (action === "kb" && request.method === "POST") ||
            (["settings", "workers", "account-name"].includes(action) && request.method === "PUT");
          if (!write && (request.method !== "GET" || assets[action] || postActions.has(action) || action === "account-name")) {
            respond(response, 405, { ok: false, error: "method not allowed" });
            return;
          }
          if (write && (!request.headers["content-type"]?.startsWith("application/json") ||
            !portal && (request.headers["x-webot-chat"] !== "1" ||
              request.headers.origin !== `http://${request.headers.host}`))) {
            respond(response, 403, { ok: false, error: "invalid request origin" });
            return;
          }
          const input = write
            ? JSON.parse((await readBody(request, 64 * 1024)).toString("utf8"))
            : Object.fromEntries(url.searchParams);
          // GET requests cannot submit settings.
          if (!input || typeof input !== "object" || Array.isArray(input) ||
            (write && action === "settings" && !Object.hasOwn(input, "change")) ||
            (write && action === "workers" &&
              ["paused", "autoReply", "discard"].filter((key) => Object.hasOwn(input, key)).length !== 1)) {
            respond(response, 400, { ok: false, error: "invalid chat request" });
            return;
          }
          if (!write) {
            delete input.change;
            delete input.paused;
            delete input.autoReply;
            delete input.discard;
          }
          respond(response, 200, { ok: true, ...await application.chats.request(action, input, scoped) });
        } catch (error) {
          const status = error.statusCode || (error instanceof SyntaxError ? 400 : 500);
          if (status >= 500 && status !== 502) logger.error("chat request failed", { error: error.message });
          respond(response, status, { ok: false, error: error.statusCode ? error.message :
            status === 400 ? "聊天请求无效" : "聊天服务暂不可用" });
        }
        return;
      }

      if (url.pathname.startsWith("/api/admin/")) {
        if (!application) {
          respond(response, 503, { ok: false, error: "admin unavailable" });
          return;
        }
        if (!localRequest(request)) {
          respond(response, 403, { ok: false, error: "local access only" });
          return;
        }
        if (request.method === "POST" &&
            ["/api/admin/service/restart", "/api/admin/telegram/login", "/api/admin/auto-reply"].includes(url.pathname)) {
          const token = Buffer.from(String(request.headers["x-webot-restart-token"] || ""));
          const expected = Buffer.from(restartToken);
          let sameOrigin = false;
          try {
            const origin = new URL(String(request.headers.origin || ""));
            sameOrigin = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) &&
              origin.protocol === "http:" && origin.host === request.headers.host;
          } catch {}
          if (!sameOrigin || token.length !== expected.length || !timingSafeEqual(token, expected)) {
            respond(response, 403, { ok: false, error: "请从本机 Webot 控制台提交请求" });
            return;
          }
          if (url.pathname === "/api/admin/telegram/login") {
            try {
              const input = JSON.parse((await readBody(request, 8192)).toString("utf8"));
              respond(response, 200, { ok: true, ...await application.telegramLogin.request(input) });
            } catch (error) {
              respond(response, 400, { ok: false, error: error instanceof SyntaxError ? "无效登录请求" : error.message });
            }
            return;
          }
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          if (url.pathname === "/api/admin/auto-reply") {
            if (typeof body?.enabled !== "boolean") {
              respond(response, 400, { ok: false, error: "enabled must be a boolean" });
              return;
            }
            respond(response, 200, { ok: true, workers: application.caseManager.setAutoReply(body.enabled) });
            return;
          }
          if (body.confirm !== true) {
            respond(response, 400, { ok: false, error: "请确认重载" });
            return;
          }
          if (body.mode !== undefined && !["idle", "stop_running"].includes(body.mode)) {
            respond(response, 400, { ok: false, error: "未知重载模式" });
            return;
          }
          const restart = await application.requestRestart({
            stopRunning: body.mode === "stop_running",
          });
          respond(response, 202, { ok: true, restart });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/status"
        ) {
          respond(response, 200, application.status());
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/settings"
        ) {
          respond(response, 200, {
            ok: true,
            settings: application.settings(),
          });
          return;
        }
        if (
          request.method === "PUT" &&
          url.pathname === "/api/admin/settings"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          const result = await application.updateSettings(body);
          respond(response, 200, { ok: true, ...result });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/kb/sync"
        ) {
          respond(response, 200, {
            ok: true,
            knowledgeBase: await application.syncKnowledgeBase(),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/agent"
        ) {
          respond(response, 200, {
            ok: true,
            document: await application.agentDocument(
              String(url.searchParams.get("sourceId") || ""),
              url.searchParams.get("transport"),
            ),
          });
          return;
        }
        if (
          request.method === "PUT" &&
          url.pathname === "/api/admin/agent"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            document: await application.saveAgentDocument(
              body.content,
              String(body.baseHash || ""),
              String(body.sourceId || ""),
              body.transport,
            ),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/kb/documents"
        ) {
          respond(response, 200, {
            ok: true,
            documents: await application.knowledgeDocuments(),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/kb/document"
        ) {
          respond(response, 200, {
            ok: true,
            document: await application.knowledgeDocument(
              String(url.searchParams.get("file") || ""),
            ),
          });
          return;
        }
        if (
          request.method === "PUT" &&
          url.pathname === "/api/admin/kb/document"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            document: await application.saveKnowledgeDocument(
              body.file,
              body.content,
              String(body.baseHash || ""),
            ),
          });
          return;
        }
        if (
          request.method === "DELETE" &&
          url.pathname === "/api/admin/kb/document"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            deleted: await application.deleteKnowledgeDocument(
              body.file,
              String(body.baseHash || ""),
            ),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/opt/enabled"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          const result = await application.setPadSourceEnabled(
            String(body.sourceId || ""),
            body.enabled,
          );
          respond(response, 200, { ok: true, ...result });
          return;
        }
        if (request.method === "POST" && ["/api/admin/opt/test", "/api/admin/telegram/test"].includes(url.pathname)) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          const sourceId = String(body.sourceId || "");
          respond(response, 200, {
            ok: true,
            source: url.pathname === "/api/admin/telegram/test"
              ? await application.testTelegram(sourceId) : await application.testOpt(sourceId),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/directory"
        ) {
          respond(response, 200, {
            ok: true,
            entries: application.directory({
              sourceId: url.searchParams.get("sourceId"),
              entityType: url.searchParams.get("type"),
              query: url.searchParams.get("query"),
              limit: url.searchParams.get("limit"),
            }),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/captured"
        ) {
          respond(response, 200, {
            ok: true,
            ...application.capturedMessages({
              sourceId: url.searchParams.get("sourceId"),
              chatType: url.searchParams.get("chatType"),
              result: url.searchParams.get("result"),
              query: url.searchParams.get("query"),
              limit: url.searchParams.get("limit"),
              offset: url.searchParams.get("offset"),
            }),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/captured/replay"
        ) {
          const contentType = String(request.headers["content-type"] || "")
            .split(";")[0].trim().toLowerCase();
          if (contentType !== "application/json") {
            respond(response, 415, { ok: false, error: "JSON body required" });
            return;
          }
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          const result = await application.replayCapturedMessage(
            body?.sourceId,
            body?.messageId,
          );
          respond(response, 200, { ok: true, ...result });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/directory/sync"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            ...(await application.syncDirectory(String(body.sourceId || ""))),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/cases"
        ) {
          const page = application.listCases({
            limit: url.searchParams.get("limit"),
            offset: url.searchParams.get("offset"),
          });
          respond(response, 200, {
            ok: true,
            ...page,
            workers: application.caseManager.status(),
          });
          return;
        }
        if (
          request.method === "GET" &&
          url.pathname === "/api/admin/case"
        ) {
          const value = application.caseDetail(
            String(url.searchParams.get("caseId") || ""),
            {
              expanded: url.searchParams.get("history") === "1",
            },
          );
          if (!value) {
            respond(response, 404, { ok: false, error: "case not found" });
            return;
          }
          respond(response, 200, { ok: true, case: value });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/case/run"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            ...application.runCase(String(body.caseId || "")),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/case/stop"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            stopped: application.stopCase(String(body.caseId || "")),
          });
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/admin/case/discard") {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, { ok: true, ...application.discardCase(String(body.caseId || "")) });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/case/clear"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            ...await application.clearCaseContext(String(body.caseId || "")),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/case/session/reset"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            reset: application.resetCaseSession(String(body.caseId || "")),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/case/send"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          respond(response, 200, {
            ok: true,
            outbound: await application.sendDraft(
              String(body.caseId || ""),
              Number(body.draftId || 0),
            ),
          });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/workers/pause"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8"));
          if (typeof body.paused !== "boolean") {
            respond(response, 400, { ok: false, error: "paused must be a boolean" });
            return;
          }
          respond(response, 200, { ok: true, ...application.setWorkersPaused(body.paused, body.confirmation) });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/workers/discard"
        ) {
          respond(response, 200, { ok: true, ...application.discardWorkerQueue() });
          return;
        }
        if (
          request.method === "POST" &&
          url.pathname === "/api/admin/workers/drain"
        ) {
          const body = JSON.parse((await readBody(request)).toString("utf8") || "{}");
          respond(response, 200, {
            ok: true,
            workers: application.beginWorkerDrain(body),
          });
          return;
        }
        respond(response, 404, { ok: false, error: "not found" });
        return;
      }

      const xianyuRoute = url.pathname.match(/^\/webhooks\/xianyu\/([A-Za-z0-9._-]+)$/);
      if (request.method === "POST" && xianyuRoute) {
        const source = currentConfig.xianyu?.sources.find(
          (item) => item.id === xianyuRoute[1],
        );
        if (!source) {
          respond(response, 404, { ok: false, error: "source not configured" });
          return;
        }
        if (!currentConfig.channels.has("xianyu") || !source.enabled) {
          respond(response, 503, { ok: false, error: "channel disabled" });
          return;
        }
        const rawBody = await readBody(request, 128 * 1024);
        if (!source.secret ||
          !validSignature(rawBody, request.headers["x-webot-signature"], source.secret)) {
          respond(response, 401, { ok: false, error: "invalid signature" });
          return;
        }
        let message;
        try {
          message = normalizeXianyuEvent(JSON.parse(rawBody.toString("utf8")), source);
        } catch {
          respond(response, 400, { ok: false, error: "invalid or expired Xianyu event" });
          return;
        }
        const result = await (application
          ? application.receive(message)
          : currentRuntime.receive(message));
        respond(response, 202, {
          ok: true,
          results: [{
            accepted: result.accepted === true,
            ...(result.reason ? { reason: result.reason } : {}),
          }],
        });
        return;
      }

      const routes = {
        "/webhooks/hook": {
          channel: "hook",
          secret: currentConfig.hook.callbackSecret,
          normalize(value) {
            const message = normalizeHookEvent(value);
            return message ? [message] : [];
          },
        },
      };
      const route = routes[url.pathname];
      if (request.method !== "POST" || !route) {
        respond(response, 404, { ok: false, error: "not found" });
        return;
      }
      if (!currentConfig.channels.has(route.channel)) {
        respond(response, 503, { ok: false, error: "channel disabled" });
        return;
      }

      const rawBody = await readBody(request);
      if (
        !validSignature(
          rawBody,
          request.headers["x-webot-signature"],
          route.secret,
        )
      ) {
        respond(response, 401, { ok: false, error: "invalid signature" });
        return;
      }

      const messages = route.normalize(JSON.parse(rawBody.toString("utf8")));
      const results = await Promise.all(
        messages.map((message) =>
          application
            ? application.receive(message)
            : currentRuntime.receive(message),
        ),
      );
      respond(response, 202, { ok: true, messages: messages.length, results });
    } catch (error) {
      logger.error("request failed", { error: error.message });
      respond(
        response,
        ["FILE_CONFLICT", "KB_CONFLICT"].includes(error.code) ? 409 : 400,
        {
          ok: false,
          error: error.message,
          ...(error.current ? { current: error.current } : {}),
        },
      );
    }
  });

  return {
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        const currentConfig = application?.config || config;
        server.listen(currentConfig.server.port, currentConfig.server.host, async () => {
          server.off("error", reject);
          if (application) await application.startConnectors();
          else for (const client of padClients) client.start();
          resolve(server.address());
        });
      });
    },
    async stop() {
      if (application?.telegramLogin?.job) application.telegramLogin.cancel(application.telegramLogin.job);
      if (application) await application.stopConnectors();
      else for (const client of padClients) client.stop();
      if (!server.listening) return;
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
    server,
  };
}
