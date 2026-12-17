import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HookTransport } from "../src/transports/hook.js";
import { normalizePadEnvelope } from "../src/normalize.js";
import {
  cleanPadMentionDisplayName,
  formatPadReplyText,
  formatPadMentionText,
  PadTransport,
  PadWebSocketClient,
} from "../src/transports/pad.js";

function replaceWebSocket(context, replacement) {
  const original = globalThis.WebSocket;
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: replacement,
  });
  context.after(() => {
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: original,
    });
  });
}

test("Hook transport uses OneBot private and group endpoints", async (context) => {
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ status: "ok", retcode: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const transport = new HookTransport(
    { apiUrl: "http://hook.local", accessToken: "" },
    "live",
  );

  await transport.send(
    { chatType: "private", chatId: "wxid_peer" },
    "private reply",
  );
  await transport.send(
    { chatType: "group", chatId: "room@chatroom" },
    "group reply",
  );

  assert.equal(calls[0].url, "http://hook.local/send_private_msg");
  assert.equal(calls[0].body.user_id, "wxid_peer");
  assert.equal(calls[1].url, "http://hook.local/send_group_msg");
  assert.equal(calls[1].body.group_id, "room@chatroom");
});

test("Pad transport sends the expected text contract", async (context) => {
  let call;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    call = {
      url,
      headers: options.headers,
      body: JSON.parse(options.body),
    };
    return new Response(JSON.stringify({ BaseResponse: { Ret: 0 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const transport = new PadTransport(
    {
      apiUrl: "http://pad.local",
      accessToken: "test-token",
      requireWriteConfirmation: true,
    },
    "live",
  );

  await transport.send(
    { chatType: "private", chatId: "wxid_peer" },
    "pad reply",
  );

  assert.equal(call.url, "http://pad.local/v1/messages/send-text");
  assert.equal(call.headers["X-Access-Token"], "test-token");
  assert.equal(call.body.to, "wxid_peer");
  assert.equal(call.body.content, "pad reply");
  assert.equal(call.body.type, 1);
  assert.equal(call.body.confirm, true);
  assert.match(call.body.request_id, /^[0-9a-f-]{36}$/);
});

test("Pad group replies quote the exact original message through the confirmed gateway API", async () => {
  const calls = [];
  const source = {
    id: "small", apiUrl: "http://pad.local/api", selfId: "wxid_bot",
    requireWriteConfirmation: true,
  };
  const transport = new PadTransport(source, "live", console, async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ Code: 0 });
  });
  const original = {
    new_msg_id: "18446744073709551615", msg_type: 1,
    from_user_name: "room@chatroom", to_user_name: "wxid_bot",
    content: "wxid_member:\noriginal <question> & details", actual_nickname: "Member",
  };
  for (const msgType of [1, 3, 49]) {
    const raw = { ...original, msg_type: msgType,
      ...(msgType !== 1 ? { content: "<msg>original media</msg>", actual_sender: "wxid_member" } : {}),
    };
    const [message] = normalizePadEnvelope({ data: [raw] }, source);
    const result = await transport.send(message, "answer");
    const call = calls.at(-1);
    assert.equal(call.url, "http://pad.local/api/v1/messages/quote");
    assert.deepEqual(call.body.reply_context, {
      new_msg_id: original.new_msg_id, msg_type: msgType,
      from_user_id: "wxid_member", chat_user_id: "room@chatroom", to_wxid: "room@chatroom",
      quote_content: msgType === 1 ? "original <question> & details" : raw.content,
    });
    assert.equal(call.body.content, "answer");
    assert.equal(call.body.display_name, "Member");
    assert.equal(call.body.confirm, true);
    assert.match(call.body.request_id, /^[0-9a-f-]{36}$/);
    assert.equal(result.quotedMessageId, original.new_msg_id);
  }
  for (const id of [undefined, 9007199254740992, "18446744073709551616", "not-a-server-id"]) {
    const [message] = normalizePadEnvelope({ data: [{ ...original, new_msg_id: id, MsgId: 123 }] }, source);
    assert.equal(message.replyContext, undefined);
    await transport.send(message, "answer");
    assert.equal(calls.at(-1).url, "http://pad.local/api/v1/messages/send-text");
    assert.equal(calls.at(-1).body.at, "wxid_member");
  }
  const [message] = normalizePadEnvelope({ data: [original] }, source);
  await transport.send({ ...message, replyTarget: "different@chatroom" }, "answer");
  assert.equal(calls.at(-1).url, "http://pad.local/api/v1/messages/send-text");
  let attempts = 0;
  const failing = new PadTransport(source, "live", console, async () => {
    attempts++;
    return Response.json({ Code: 1, Message: "quote rejected" });
  });
  await assert.rejects(failing.send(message, "answer"), /quote rejected/);
  assert.equal(attempts, 1); // Never send a duplicate plain reply after an ambiguous quote failure.
});

test("GW Pad text follows Runtime admission and retries only confirmed rate limits", async () => {
  const bodies = [];
  const pacing = [];
  const rateLimit = { category: "text", retry_after_ms: 1, Message: "text rate limited" };
  const replies = [
    Response.json(rateLimit, { status: 429 }),
    Response.json({ Code: 0 }),
    Response.json({ Message: "send outcome unknown" }, { status: 502 }),
    Response.json(rateLimit, { status: 429 }),
  ];
  const transport = new PadTransport({ id: "test", apiUrl: "http://pad.local" }, "live", console,
    async (_url, options) => {
      bodies.push(options.body);
      assert.ok(replies.length, "unexpected gateway retry");
      return replies.shift();
    }, {
      scheduleBusinessRequest: (_source, operation, { paced }) => {
        pacing.push(paced);
        return operation();
      },
    });
  const target = { chatType: "private", chatId: "wxid_peer" };

  assert.equal((await transport.send(target, "text")).ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  await assert.rejects(transport.send(target, "uncertain"), /send outcome unknown/);
  assert.equal(bodies.length, 3);
  await assert.rejects(transport.send({ ...target, protocol: "qw_pad" }, "QW text"), /text rate limited/);
  assert.equal(bodies.length, 4);
  assert.deepEqual(pacing, [false, false, true]);
});

test("Pad rechecks auto reply before a rate-limit retry without blocking manual delivery", async () => {
  let enabled = true;
  let calls = 0;
  const transport = new PadTransport({ id: "test", apiUrl: "http://pad.local" }, "live", console,
    async () => {
      calls++;
      enabled = false;
      return calls === 1 ? Response.json({ category: "text", retry_after_ms: 1 }, { status: 429 })
        : Response.json({ Code: 0 });
    }, { autoReply: () => enabled });
  const target = { chatType: "private", chatId: "peer" };
  await assert.rejects(transport.send(target, "automatic", { automatic: true }), /自动回复已关闭/);
  assert.equal(calls, 1);
  assert.equal((await transport.send(target, "manual")).ok, true);
});

test("Pad transport mentions the triggering sender in group replies", async (context) => {
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ Code: 0 });
  });
  const transport = new PadTransport(
    {
      apiUrl: "http://pad.local",
      accessToken: "test-token",
      requireWriteConfirmation: true,
      selfId: "wxid_bot",
    },
    "live",
    console,
    globalThis.fetch,
    {
      resolveMentionDisplayName: (message) =>
        message.senderId === "wxid_member" ? "群成员甲" : "",
    },
  );

  await transport.send({
    chatType: "group",
    chatId: "room@chatroom",
    senderId: "wxid_member",
    senderName: "群昵称",
  }, "group reply");
  await transport.send({
    chatType: "group",
    chatId: "room@chatroom",
    senderId: "wxid_bot",
  }, "self reply");

  assert.equal(calls[0].body.to, "room@chatroom");
  assert.equal(calls[0].body.content, "@群成员甲\u2005 group reply");
  assert.equal(calls[0].body.at, "wxid_member");
  assert.equal(calls[1].body.content, "self reply");
  assert.equal(calls[1].body.at, "");
});

test("Pad transport mention aliases override transient group nicknames", async (context) => {
  let call;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    call = { url, body: JSON.parse(options.body) };
    return Response.json({ Code: 0 });
  });
  const transport = new PadTransport(
    {
      apiUrl: "http://pad.local",
      accessToken: "test-token",
      requireWriteConfirmation: true,
      selfId: "wxid_small",
    },
    "live",
    console,
    globalThis.fetch,
    {
      resolveMentionDisplayName: () => "大号",
    },
  );

  await transport.send({
    chatType: "group",
    chatId: "room@chatroom",
    senderId: "huwatermelon",
    senderName: "大西瓜",
  }, "group reply");

  assert.equal(call.body.content, "@大号\u2005 group reply");
  assert.equal(call.body.at, "huwatermelon");
});

test("Pad group text aliases produce native mentions of configured users beyond the triggering sender", async () => {
  const calls = [];
  const transport = new PadTransport({
    apiUrl: "http://pad.local", selfId: "wxid_bot",
    mentionDisplayNames: { wxid_owner: "大号", wxid_bot: "机器人" },
  }, "live", console, async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ Code: 0 });
  });
  const sent = await transport.send({ chatType: "group", chatId: "room@chatroom",
    senderId: "wxid_member", senderName: "提问者" }, "这个需要 @大号 确认。@大号，麻烦看一下。");
  assert.deepEqual(sent.mentionedUserIds, ["wxid_member", "wxid_owner"]);
  assert.equal(calls[0].at, "wxid_member,wxid_owner");
  assert.equal(calls[0].content, "@提问者\u2005 这个需要 @大号\u2005 确认。@大号\u2005，麻烦看一下。");
  await transport.send({ chatType: "group", chatId: "room@chatroom",
    senderId: "wxid_owner", senderName: "大号" }, "@大号\u2005 已确认。");
  assert.equal(calls[1].at, "wxid_owner");
  assert.equal(calls[1].content, "@大号\u2005 已确认。");
  await transport.send({ chatType: "private", chatId: "wxid_member",
    senderId: "wxid_member" }, "需要 @大号 确认。");
  assert.equal(calls[2].at, "");
  assert.equal(calls[2].content, "需要 @大号 确认。");
  await transport.send({ chatType: "group", chatId: "room@chatroom",
    senderId: "wxid_bot" }, "@大号2 @其他人 @机器人");
  assert.equal(calls[3].at, "");
});

test("Pad source-account group replies carry an assistant marker without a self mention", async () => {
  const calls = [];
  const source = {
    id: "main", selfId: "wxid_owner", strictPolicy: true,
    apiUrl: "http://pad.local/api", accessToken: "test-token",
  };
  const transport = new PadTransport({ sources: [source] }, "live", console,
    async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return Response.json({ Code: 0 });
    });
  const message = {
    sourceId: "main", chatType: "group", chatId: "room@chatroom",
    senderId: "WXID_OWNER", direction: "outgoing",
  };
  await transport.send(message, "@webot hello");
  assert.equal(calls[0].body.to, "room@chatroom");
  assert.equal(calls[0].body.content, "【AI】@webot hello");
  assert.equal(calls[0].body.at, "");
  assert.equal(formatPadReplyText("【AI 1/2】hello", message, source), "【AI】hello");
  assert.equal(formatPadReplyText("hello", message, {
    ...source, strictPolicy: false,
  }), "【AI】hello");
  assert.equal(formatPadReplyText("hello", {
    ...message, direction: "incoming",
  }, source), "hello");
  assert.equal(formatPadReplyText("hello", {
    ...message, senderId: "wxid_member",
  }, source), "hello");
});

test("Pad mention labels prefer safe sender names and never expose raw IDs", () => {
  assert.equal(
    formatPadMentionText("group reply", "晴耕雨读", "wxid_member"),
    "@晴耕雨读\u2005 group reply",
  );
  assert.equal(
    formatPadMentionText("@晴耕雨读\u2005 group reply", "晴耕雨读", "wxid_member"),
    "@晴耕雨读\u2005 group reply",
  );
  assert.equal(
    formatPadMentionText("group reply", "wxid_member", "wxid_member"),
    "@微信用户\u2005 group reply",
  );
  assert.equal(
    cleanPadMentionDisplayName("wxid_member", "wxid_member"),
    "",
  );
});

test("Pad transport sends images, audio, and generic file cards", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-files-"));
  const image = path.join(directory, "cover.png");
  const audioFile = path.join(directory, "audio-file.mp3");
  const voice = path.join(directory, "voice.mp3");
  const video = path.join(directory, "clip.mp4");
  await fs.writeFile(image, "image-bytes");
  await fs.writeFile(audioFile, "audio-file-bytes");
  await fs.writeFile(voice, "voice-bytes");
  await fs.writeFile(video, "video-bytes");
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ Code: 0 });
  });
  const transport = new PadTransport({
    apiUrl: "http://pad.local/api",
    accessToken: "test-token",
    requireWriteConfirmation: true,
  }, "live");
  const target = {
    chatType: "private",
    chatId: "wxid_peer",
    replyTarget: "wxid_peer",
  };

  await transport.sendArtifact(target, { path: image, kind: "image" });
  await transport.sendArtifact(target, {
    path: audioFile,
    filename: "audio-file.mp3",
    kind: "file",
    mime: "audio/mpeg",
  });
  await transport.sendArtifact(target, {
    path: voice,
    filename: "voice.mp3",
    kind: "audio",
    mime: "audio/mpeg",
    durationMs: 12_345,
  });
  await transport.sendArtifact(target, {
    path: video,
    filename: "holiday.mp4",
    kind: "file",
    mime: "video/mp4",
  });

  assert.equal(calls[0].url, "http://pad.local/api/v1/messages/send-image");
  assert.equal(calls[0].body.to, "wxid_peer");
  assert.equal(calls[1].url, "http://pad.local/api/v1/messages/send-file");
  assert.equal(calls[1].body.FileName, "audio-file.mp3");
  assert.equal(
    Buffer.from(calls[1].body.Base64, "base64").toString(),
    "audio-file-bytes",
  );
  assert.equal(calls[2].url, "http://pad.local/api/v1/messages/send-voice");
  assert.equal(calls[2].body.duration_ms, 12_345);
  assert.equal(calls[2].body.format, 2);
  assert.equal(
    Buffer.from(calls[2].body.data_base64, "base64").toString(),
    "voice-bytes",
  );
  assert.equal(calls[3].url, "http://pad.local/api/v1/messages/send-file");
  assert.equal(calls[3].body.FileName, "holiday.mp4");
  assert.equal(
    Buffer.from(calls[3].body.Base64, "base64").toString(),
    "video-bytes",
  );
  assert.equal(calls[3].body.confirm, true);
});

test("Pad transport reports a missing file-card capability", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-files-"));
  const file = path.join(directory, "report.pdf");
  await fs.writeFile(file, "report");
  context.mock.method(globalThis, "fetch", async () =>
    new Response("404 page not found", { status: 404 })
  );
  const transport = new PadTransport({
    apiUrl: "http://pad.local/api",
    accessToken: "test-token",
    requireWriteConfirmation: true,
  }, "live");

  await assert.rejects(
    transport.sendArtifact(
      { chatId: "wxid_peer" },
      { path: file, mime: "application/pdf" },
    ),
    /does not expose WeChat file-card delivery/,
  );
});

test("Pad transport identifies oversized attachments for text fallback", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-files-"));
  const file = path.join(directory, "oversized.tar.gz");
  await fs.writeFile(file, Buffer.alloc(1));
  await fs.truncate(file, 64 * 1024 * 1024 + 1);
  const transport = new PadTransport({
    apiUrl: "http://pad.local/api",
    accessToken: "test-token",
    requireWriteConfirmation: true,
  }, "live");

  await assert.rejects(
    transport.sendArtifact(
      { chatId: "wxid_peer" },
      { path: file, mime: "application/gzip" },
    ),
    (error) =>
      error.code === "WEBOT_ATTACHMENT_TOO_LARGE" &&
      error.filePath === file &&
      error.fileSize === 64 * 1024 * 1024 + 1,
  );
});

test("Pad transport caches a complete inbound image from its structured context", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webot-inbound-"));
  const png = Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "binary"),
    Buffer.from("fixture"),
  ]);
  let call;
  const transport = new PadTransport({
    apiUrl: "http://pad.local/api",
    accessToken: "test-token",
    sources: [{
      id: "small",
      apiUrl: "http://pad.local/api",
      accessToken: "test-token",
    }],
  }, "live", console, async (url, options) => {
    call = {
      url,
      headers: options.headers,
      body: JSON.parse(options.body),
    };
    return new Response(png, {
      status: 200,
      headers: { "Content-Length": String(png.length) },
    });
  });

  const result = await transport.downloadInboundAttachment({
    sourceId: "small",
    messageId: "image:1",
  }, {
    kind: "image",
    downloadContext: {
      endpoint: "/api/v1/media/download-img-binary",
      msgId: 7,
      dataLen: png.length,
      section: { dataLen: 65536 },
    },
  }, directory);

  assert.equal(call.url, "http://pad.local/api/v1/media/download-img-binary");
  assert.equal(call.headers["X-Access-Token"], "test-token");
  assert.deepEqual(call.body.image.download_context, {
    msg_id: 7,
    data_len: png.length,
    section: { start_pos: 0, data_len: 65536 },
  });
  assert.equal(result.mime, "image/png");
  assert.match(result.filename, /^[a-f0-9]{64}\.png$/);
  assert.deepEqual(await fs.readFile(result.localPath), png);

  await transport.downloadInboundAttachment({
    sourceId: "small",
    messageId: "image:2",
  }, {
    kind: "image",
    downloadContext: {
      endpoint: "/api/v1/media/download-img-binary",
      msgId: 7,
      newMsgId: "18446744073709551615",
      dataLen: png.length,
    },
  }, directory);
  assert.deepEqual(call.body.image.download_context, {
    msg_id: 7,
    new_msg_id: "18446744073709551615",
    data_len: png.length,
  });
});

test("Pad transport rejects uppercase API failures", async (context) => {
  context.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { Success: false, Code: -2, Message: "发送失败" },
      { status: 200 },
    ),
  );
  const transport = new PadTransport(
    {
      apiUrl: "http://pad.local",
      accessToken: "test-token",
      requireWriteConfirmation: false,
    },
    "live",
  );

  await assert.rejects(
    transport.send(
      { chatType: "private", chatId: "wxid_peer" },
      "pad reply",
    ),
    /Pad send failed/,
  );
});

test("Pad transport replies through the originating source account", async (context) => {
  let call;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    call = {
      url,
      headers: options.headers,
      body: JSON.parse(options.body),
    };
    return new Response(JSON.stringify({ BaseResponse: { Ret: 0 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const transport = new PadTransport({
    requireWriteConfirmation: false,
    sources: [{
      id: "small",
      apiUrl: "http://small.local",
      accessToken: "small-token",
      selfId: "wxid_small",
      strictPolicy: true,
    }],
  }, "live");

  await transport.send({
    sourceId: "small",
    chatType: "private",
    chatId: "owner_wxid",
    replyTarget: "owner_wxid",
  }, "收到");

  assert.equal(call.url, "http://small.local/v1/messages/send-text");
  assert.equal(call.headers["X-Access-Token"], "small-token");
  assert.equal(call.body.to, "owner_wxid");
  assert.equal(call.body.content, "收到");
  assert.match(call.body.request_id, /^[0-9a-f-]{36}$/);
  assert.equal(Object.hasOwn(call.body, "confirm"), false);
});

test("Pad transport keeps the AI marker only for same-account self replies", () => {
  const source = {
    id: "main",
    selfId: "owner_wxid",
    strictPolicy: true,
  };

  assert.equal(
    formatPadReplyText(
      "收到",
      {
        chatType: "private",
        replyTarget: "owner_wxid",
      },
      source,
    ),
    "【AI】收到",
  );
  assert.equal(
    formatPadReplyText(
      "【AI】跨账号回复",
      {
        chatType: "private",
        replyTarget: "wxid_small",
      },
      source,
    ),
    "跨账号回复",
  );
  assert.equal(
    formatPadReplyText(
      "【AI 1/2】群回复",
      {
        chatType: "group",
        replyTarget: "room@chatroom",
      },
      source,
    ),
    "群回复",
  );
  assert.equal(
    formatPadReplyText(
      "【AI】旧模式原文",
      {
        chatType: "private",
        replyTarget: "wxid_peer",
      },
      {
        selfId: "wxid_bot",
        strictPolicy: false,
      },
    ),
    "【AI】旧模式原文",
  );
});

test("Pad WebSocket error does not recursively close the failing socket", (context) => {
  class FakeWebSocket extends EventTarget {
    static instances = [];

    constructor(url) {
      super();
      this.url = String(url);
      this.closeCalls = 0;
      this.readyState = 0;
      FakeWebSocket.instances.push(this);
    }

    close() {
      this.closeCalls += 1;
      this.dispatchEvent(new Event("error"));
    }
  }

  replaceWebSocket(context, FakeWebSocket);
  const client = new PadWebSocketClient(
    {
      id: "small-opt",
      selfId: "wxid_small",
      wsUrl: "ws://127.0.0.1:18102/ws/wxid_small",
      accessToken: "test-token",
    },
    "wxid_small",
    async () => {},
    { info() {}, warn() {}, error() {} },
  );

  client.start();
  const socket = FakeWebSocket.instances[0];
  socket.dispatchEvent(new Event("error"));

  assert.equal(client.status().lastError, "websocket error");
  assert.equal(client.status().connectionState, "reconnecting");
  assert.ok(client.timer);
  assert.equal(client.socket, null);
  assert.equal(socket.closeCalls, 1);
  client.stop();
  assert.equal(socket.closeCalls, 1);
});

test("Pad WebSocket ignores stale socket events after reconnect", (context) => {
  class FakeWebSocket extends EventTarget {
    static instances = [];

    constructor() {
      super();
      FakeWebSocket.instances.push(this);
    }

    close() {}
  }

  replaceWebSocket(context, FakeWebSocket);
  const client = new PadWebSocketClient(
    {
      id: "small-opt",
      selfId: "wxid_small",
      wsUrl: "ws://127.0.0.1:18102/ws/wxid_small",
      accessToken: "test-token",
    },
    "wxid_small",
    async () => {},
    { info() {}, warn() {}, error() {} },
  );

  client.start();
  const oldSocket = FakeWebSocket.instances[0];
  oldSocket.dispatchEvent(new Event("close"));
  clearTimeout(client.timer);
  client.timer = null;
  client.connect();
  const currentSocket = FakeWebSocket.instances[1];
  currentSocket.dispatchEvent(new Event("open"));
  oldSocket.dispatchEvent(new Event("close"));

  assert.equal(client.socket, currentSocket);
  assert.equal(client.status().connected, true);
  client.stop();
});

test("Pad WebSocket retries a connection that never finishes opening", async (context) => {
  class FakeWebSocket extends EventTarget {
    static instances = [];

    constructor() {
      super();
      this.readyState = 0;
      FakeWebSocket.instances.push(this);
    }

    close() {}
  }

  replaceWebSocket(context, FakeWebSocket);
  const client = new PadWebSocketClient(
    {
      id: "small-opt",
      selfId: "wxid_small",
      wsUrl: "ws://127.0.0.1:18102/ws/wxid_small",
      accessToken: "test-token",
      websocketConnectTimeoutMs: 1_000,
    },
    "wxid_small",
    async () => {},
    { info() {}, warn() {}, error() {} },
  );

  client.start();
  assert.equal(FakeWebSocket.instances.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1_050));

  assert.equal(client.socket, null);
  assert.equal(client.status().connectionState, "reconnecting");
  assert.match(client.status().lastError, /timed out after 1000ms/);
  assert.ok(client.timer);
  client.stop();
});

test("Pad WebSocket closes an open socket during a clean stop", (context) => {
  class FakeWebSocket extends EventTarget {
    static instances = [];

    constructor() {
      super();
      this.readyState = 0;
      this.closeCalls = 0;
      FakeWebSocket.instances.push(this);
    }

    close() {
      this.closeCalls += 1;
      this.readyState = 3;
    }
  }

  replaceWebSocket(context, FakeWebSocket);
  const client = new PadWebSocketClient(
    {
      id: "small-opt",
      selfId: "wxid_small",
      wsUrl: "ws://127.0.0.1:18102/ws/wxid_small",
      accessToken: "test-token",
    },
    "wxid_small",
    async () => {},
    { info() {}, warn() {}, error() {} },
  );

  client.start();
  const socket = FakeWebSocket.instances[0];
  socket.readyState = 1;
  socket.dispatchEvent(new Event("open"));
  client.stop();

  assert.equal(socket.closeCalls, 1);
  assert.equal(client.status().connectionState, "stopped");
});

function healthClient(context) {
  class Socket extends EventTarget {
    static instances = [];
    constructor() { super(); this.readyState = 1; this.closeCalls = 0; this.sent = []; Socket.instances.push(this); }
    close() { this.closeCalls++; this.dispatchEvent(new Event("close")); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
  }
  replaceWebSocket(context, Socket);
  const client = new PadWebSocketClient(
    { id: "fixture", selfId: "wxid_test", wsUrl: "ws://localhost/ws/wxid_test" },
    "wxid_test", async () => {}, { info() {}, warn() {}, error() {} },
    { healthIntervalMs: 60_000, healthTimeoutMs: 20 },
  );
  context.after(() => client.stop());
  client.start();
  const socket = Socket.instances[0]; socket.dispatchEvent(new Event("open"));
  const receive = (data) => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  return { client, socket, receive };
}

test("Pad health uses a nonce and preserves a healthy subscription", (context) => {
  const { client, socket, receive } = healthClient(context);
  receive({ type: "connected", capabilities: ["health-v1"] });
  client.checkHealth(socket);
  const nonce = socket.sent[0].nonce;
  receive({ type: "health-pong", nonce: "wrong" });
  assert.equal(client.healthNonce, nonce);
  receive({ type: "health-pong", nonce });
  assert.equal(client.healthNonce, "");
  assert.ok(client.status().lastHealthCheckAt);
  assert.equal(client.status().lastMessageAt, "");
  assert.equal(client.socket, socket);
  assert.equal(socket.closeCalls, 0);
});

test("Pad missing health response closes the failed socket and backs off", async (context) => {
  const { client, socket, receive } = healthClient(context);
  receive({ type: "connected", capabilities: ["health-v1"] });
  client.checkHealth(socket);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(socket.closeCalls, 1);
  assert.equal(client.socket, null);
  assert.ok(client.timer);
  assert.match(client.status().lastError, /health response timed out/);
});

test("Pad legacy gateway is not periodically disconnected without health capability", (context) => {
  const { client, socket, receive } = healthClient(context);
  receive({ type: "connected" });
  client.checkHealth(socket);
  assert.equal(client.healthTimer, null);
  assert.equal(socket.sent.length, 0);
  assert.equal(socket.closeCalls, 0);
});
