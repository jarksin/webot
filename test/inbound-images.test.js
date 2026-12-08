import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { modelImages, markHydratedImage, codexImageInput } from "../src/inbound-images.js";
import { createCodexProvider } from "../src/codex-provider.js";
import { CaseStore } from "../src/case-store.js";
import { WebotApplication } from "../src/application.js";
import { PadTransport } from "../src/transports/pad.js";
import { CaseManager } from "../src/case-manager.js";
import { SessionStore } from "../src/session-store.js";
import { loadConfig } from "../src/config.js";
import { runCodexAppServer } from "../src/codex-app-server.js";
import { normalizePadEnvelope, padImageCDNDownloadContext } from "../src/normalize.js";

const scope = {
  transport: "pad", sourceId: "source", chatId: "friend",
  conversationId: "private:source:friend", senderId: "friend",
  direction: "incoming", chatType: "private",
};
const attachment = {
  kind: "image",
  downloadContext: { endpoint: "/api/v1/media/download-img-binary", msgId: 7 },
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

test("image CDN capabilities survive normalization and old saved contexts recover only matching ordinary-image metadata", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-cdn-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const aesKey = "1".repeat(32);
  const raw = `<msg><img length="800" cdnmidimgurl="ordinary-file" aeskey="${aesKey}" cdnbigimgurl="original-file" md5="${"2".repeat(32)}"/></msg>`;
  const [message] = normalizePadEnvelope({ schema: "wechatpad.message.v2", messages: [{
    id: "image", type: 3, sender_id: "friend", recipient_id: "bot", conversation_id: "room@chatroom",
    content: raw, display_text: "[图片]", created_at: 1790000000,
    image: { data_len: 800, download_context: {
      endpoint: "/api/v1/media/download-img-binary", msg_id: 7, data_len: 800,
      cdn_image_file_no: "ordinary-file", aes_key: aesKey, image_type: 2, chat_type: 1,
    } },
  }] }, { id: "source", selfId: "bot" });
  const transport = new PadTransport({ sources: [{ id: "source", apiUrl: "http://pad.invalid/api", accessToken: "test" }] }, "live", console,
    async (_url, options) => {
      const payload = JSON.parse(options.body).image.download_context;
      assert.equal(payload.cdn_image_file_no, "ordinary-file");
      assert.equal(payload.aes_key, aesKey);
      assert.equal(payload.image_type, 2);
      assert.equal(payload.chat_type, 1);
      assert.equal(payload.md5, undefined);
      return new Response(png);
    });
  const context = message.attachments[0].downloadContext;
  assert.equal(context.cdnImageFileNo, "ordinary-file");
  assert.equal(context.imageType, 2);
  await transport.downloadInboundAttachment(message, message.attachments[0], directory);
  const legacy = { endpoint: context.endpoint, msgId: 7, dataLen: 800, aesKey };
  const restored = padImageCDNDownloadContext(raw, legacy, "group");
  assert.equal(restored.cdnImageFileNo, "ordinary-file");
  assert.equal(restored.imageType, 2);
  await transport.downloadInboundAttachment({ ...message, messageId: "saved", chatType: "group" },
    { kind: "image", downloadContext: legacy }, directory);
  for (const other of [{ ...legacy, dataLen: 799 }, { ...legacy, aesKey: "3".repeat(32) }, { ...legacy, compressType: 1 }]) {
    assert.equal(padImageCDNDownloadContext(raw, other, "group"), other);
  }
});

test("only hydrated images from this conversation become native input", () => {
  const verified = markHydratedImage(attachment, { localPath: "/cache/one.png" });
  const current = {
    ...scope, messageId: "current",
    attachments: [{ kind: "image", localPath: "/private/secret.png" }, verified],
    reference: { messageId: "quoted", attachments: [verified] },
  };
  const images = modelImages(current, [{
    message: { ...scope, chatId: "other", attachments: [
      markHydratedImage(attachment, { localPath: "/cache/other.png" }),
    ] },
  }]);
  assert.deepEqual(images, [{ path: "/cache/one.png", messageId: "current" }]);
  assert.deepEqual(modelImages({
    ...current, attachments: [JSON.parse(JSON.stringify(verified))], reference: null,
  }), []);
  assert.deepEqual(codexImageInput("question", images), [
    { type: "text", text: "question" },
    { type: "localImage", path: "/cache/one.png" },
  ]);
  assert.equal(modelImages({ ...scope, attachments: Array.from({ length: 9 }, (_, i) =>
    markHydratedImage(attachment, { localPath: `/cache/${i}.png` })) }).length, 6);
});

test("public direct and quoted images reach the provider without private metadata", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-provider-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "codex");
  await fs.writeFile(binary, "", { mode: 0o700 });
  const native = markHydratedImage({
    ...attachment, error: "sensitive download error",
    downloadContext: { secret: "hidden-download-secret" },
  }, { localPath: "/private/inbound/current.png" });
  let received;
  const config = { codexBin: binary, codexHome: directory };
  const provider = createCodexProvider(config, {
    runCodex: async (_config, request) => {
      received = request;
      return { text: "read image" };
    },
  });
  await provider.reply({
    caseId: "case", message: {
      ...scope, messageId: "image-message", text: "[图片]",
      attachments: [native],
      reference: {
        text: "previous", rawContent: "hidden-reference-raw",
        originalMessage: { localPath: "hidden-original-path" },
        attachments: [native],
      },
    },
    history: [],
  });
  assert.equal(received.images.length, 1);
  assert.match(received.prompt, /Images:/);
  assert.match(received.instancePolicy, /Apply the configured instance policy/);
  assert.doesNotMatch(received.prompt, /\/private\/|hidden-|sensitive download error/);

});

test("unquoted Pad image context is bounded to recent incoming images of this sender and chat", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-context-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  t.after(async () => { store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const now = Date.now();
  const save = (messageId, extra = {}) => store.ingestSyncedMessage({
    ...scope, messageId, timestamp: now - 1000, text: "[图片]",
    attachments: [attachment], ...extra,
  });
  save("old", { timestamp: now - 11 * 60_000 });
  save("first", { timestamp: now - 3000 });
  save("second", { timestamp: now - 2000 });
  save("third");
  save("future", { timestamp: now + 1000 });
  save("other-source", { sourceId: "elsewhere" });
  save("other-chat", { conversationId: "private:source:other" });
  save("other-sender", { senderId: "someone" });
  save("outgoing", { direction: "outgoing" });
  const rows = store.mediaContextBefore({ ...scope, timestamp: now, text: "现在提示这个" });
  assert.deepEqual(rows.map((row) => row.message_id), ["second", "third"]);
  assert.equal(rows[0].message.transport, "pad");
  assert.equal(rows[0].message.attachments[0].downloadContext.msgId, 7);
});

test("framework hydrates public plain and referenced Pad images; errors are safe", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-hydrate-image-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = Object.create(WebotApplication.prototype);
  app.config = { dataDir: "/cache" };
  app.logger = { warn() {} };
  const requested = [];
  app.serializePadMediaRequest = async (_source, fn) => fn();
  app.transports = { pad: { async downloadInboundAttachment(message) {
    requested.push(message.messageId);
    if (message.messageId === "failed") throw new Error("sensitive-token");
    const localPath = path.join(directory, `${message.messageId}.png`);
    await fs.writeFile(localPath, png);
    return { localPath, size: png.length, mime: "image/png" };
  } } };
  const hydrated = await app.hydratePadMedia({
    ...scope, messageId: "plain", attachments: [attachment],
    reference: { messageId: "quote", attachments: [attachment] },
  });
  assert.deepEqual(requested, ["plain", "quote"]);
  assert.equal(modelImages(hydrated).length, 2);
  const failed = await app.hydratePadMedia({
    ...scope, messageId: "failed", attachments: [attachment],
  });
  assert.equal(failed.attachments[0].error, "image_download_failed");
  assert.equal(modelImages(failed).length, 0);
});

test("Pad cached originals are reused and scoped, and non-image responses fail", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-cache-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let calls = 0;
  let bytes = png;
  const transport = new PadTransport({
    sources: [{ id: "source", apiUrl: "http://pad.invalid/api", accessToken: "test" }],
  }, "live", console, async () => {
    calls++;
    return new Response(bytes);
  });
  const message = { ...scope, messageId: "image" };
  const first = await transport.downloadInboundAttachment(message, attachment, directory);
  const second = await transport.downloadInboundAttachment(message, attachment, directory);
  assert.equal(calls, 1);
  assert.equal(first.localPath, second.localPath);
  assert.equal((await fs.stat(first.localPath)).mode & 0o777, 0o600);
  const third = await transport.downloadInboundAttachment({
    ...message, chatId: "different",
  }, attachment, directory);
  assert.notEqual(third.localPath, first.localPath);
  assert.equal(calls, 2);
  await assert.rejects(transport.downloadInboundAttachment(message, {
    ...attachment, downloadContext: { endpoint: "/api/v1/media/download-img-binary/../other" },
  }, directory), /complete image endpoint/);
  bytes = Buffer.from('{"error":"not an image"}');
  await assert.rejects(transport.downloadInboundAttachment({
    ...message, messageId: "bad-image",
  }, attachment, directory), /not a supported image/);
});

test("queued public image and its following text cannot be consumed by text-only steering", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-queue-"));
  const store = new CaseStore(path.join(directory, "case.sqlite"));
  t.after(async () => { store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const config = loadConfig({ WEBOT_DATA_DIR: directory }, {
    channels: ["pad"],
    pad: { sources: [{
      id: "source", apiUrl: "http://pad.invalid/api", selfId: "self",
      allowedChatIds: ["friend"], allowedSenderIds: ["friend"],
    }] },
    caseManagement: { autoRun: true, autoSend: false, workerConcurrency: 1 },
  });
  let release;
  let start;
  const started = new Promise((resolve) => { start = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const turns = [];
  const hydratedIds = [];
  let steered = 0;
  const manager = new CaseManager({
    config, caseStore: store,
    sessionStore: new SessionStore(path.join(directory, "sessions"), 10),
    transports: {},
    logger: { info() {}, warn() {}, error() {} },
    hydratePadMedia: async (message) => {
      if (!message.attachments?.length) return message;
      hydratedIds.push(message.messageId);
      return { ...message, attachments: message.attachments.map((item) =>
        markHydratedImage(item, { localPath: `/cache/${message.messageId}.png` })) };
    },
    provider: {
      async reply(request) {
        turns.push(request);
        if (turns.length === 1) { start(); await gate; }
        return { text: "done", sessionId: "session" };
      },
      async steer() { steered++; return { accepted: true }; },
    },
  });
  const make = (messageId, extra = {}) => ({
    ...scope, messageId, timestamp: Date.now(), text: "question", ...extra,
  });
  const first = await manager.receive(make("first"));
  assert.equal(first.accepted, true);
  await started;
  await manager.receive(make("photo", { text: "[图片]", attachments: [attachment] }));
  await manager.receive(make("followup", { text: "现在提示这个" }));
  assert.equal(steered, 0);
  release();
  const deadline = Date.now() + 3000;
  while ((manager.status().active || turns.length < 2) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(manager.status().active, 0);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].currentMessageCount, 2);
  assert.match(turns[1].message.text, /现在提示这个/);
  assert.deepEqual(hydratedIds, ["photo"]);
  assert.equal(modelImages(turns[1].message).length, 1);
  const rejected = await manager.receive(make("denied", {
    chatId: "unknown", senderId: "unknown", attachments: [attachment],
  }));
  assert.equal(rejected.accepted, false);
  assert.deepEqual(hydratedIds, ["photo"]);
});

test("app-server sends native image input in fresh and resumed turns", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-rpc-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "codex");
  await fs.copyFile(new URL("./fixtures/image-app-server.cjs.fixture", import.meta.url), binary);
  await fs.chmod(binary, 0o700);
  for (const sessionId of ["", "image-test-thread"]) {
    const result = await runCodexAppServer({
      codexBin: binary, codexHome: directory, workingDirectory: directory, timeoutMs: 3000,
    }, {
      sessionId,
      title: "Support group",
      prompt: "Read the screenshot.",
      images: [{ path: "/test/image.png" }],
    });
    assert.equal(result.text, "native image received");
  }
});

test("app-server steers native images and rejects steering after completion", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-steer-rpc-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "codex");
  await fs.copyFile(new URL("./fixtures/steer-app-server.cjs.fixture", import.meta.url), binary);
  await fs.chmod(binary, 0o700);
  let handle, steering;
  const result = await runCodexAppServer({
    codexBin: binary, codexHome: directory, workingDirectory: directory, timeoutMs: 3000,
  }, {
    prompt: "original",
    onActiveTurn(active) {
      handle = active;
      steering = active.steer("follow-up", "followup", [{ path: "/test/followup.png" }]);
    },
  });
  assert.equal((await steering).accepted, true);
  assert.equal(result.text, "follow-up image received");
  assert.equal((await handle.steer("too late")).accepted, false);
});

test("provider steers only verified images within the original requester scope", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-image-steer-provider-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const completion = Promise.withResolvers();
  t.after(() => completion.resolve());
  const inputs = [];
  const provider = createCodexProvider({
    codexBin: process.execPath, codexHome: directory,
  }, {
    requesterAccess: (message) => message.senderId === "owner" ? "owner" : "public",
    runCodex: async (_config, request) => {
      request.onActiveTurn({ async steer(text, id, images) {
        inputs.push({ text, id, images });
        return { accepted: true };
      } });
      started.resolve();
      await completion.promise;
      return { text: "done", sessionId: "thread" };
    },
  });
  const run = provider.reply({
    caseId: "images", message: { ...scope, text: "original" }, history: [],
  });
  await started.promise;
  const quoted = {
    ...scope, text: "look", reference: {
      messageId: "photo", attachments: [
        markHydratedImage({ kind: "image", downloadContext: { secret: "hidden" } },
          { localPath: "/cache/verified.png" }),
        { kind: "image", localPath: "/private/untrusted.png" },
      ],
    },
  };
  assert.equal((await provider.steer({
    caseId: "images", text: "look", message: quoted, messageId: "followup",
  })).accepted, true);
  assert.deepEqual(inputs[0].images, [{ path: "/cache/verified.png", messageId: "photo" }]);
  assert.doesNotMatch(inputs[0].text, /hidden|untrusted\.png|verified\.png/);
  for (const extra of [{ chatId: "other" }, { sourceId: "other" }]) {
    assert.equal((await provider.steer({
      caseId: "images", text: "wrong scope", message: { ...quoted, ...extra },
    })).accepted, false);
  }
  assert.equal(inputs.length, 1);
  assert.equal((await provider.steer({
    caseId: "images", text: "owner supplement", message: { ...quoted, senderId: "owner" },
  })).accepted, true);
  assert.deepEqual(inputs[1].images, inputs[0].images);
  assert.equal((await provider.steer({
    caseId: "images", text: "member supplement", message: quoted,
  })).accepted, false);
  completion.resolve();
  await run;
});
