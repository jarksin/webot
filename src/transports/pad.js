import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { sourceForMessage } from "../ingress-sources.js";
import { normalizePadEnvelope, padFileCDNDownloadContext, padImageCDNDownloadContext, padRecordMessage } from "../normalize.js";
import { QW_FILE_ENDPOINT, qwFileDownload } from "../qw-content.js";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_VOICE_BYTES = 5 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);
const AUDIO_FORMATS = new Map([
  [".amr", 0],
  [".spx", 1],
  [".speex", 1],
  [".mp3", 2],
  [".wav", 3],
  [".wave", 3],
  [".silk", 4],
]);
const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_WEBSOCKET_HEALTH_INTERVAL_MS = 30_000;
// QW send-text may spend time in the native message pipeline before the
// gateway can return its business response. The generic 30s Pad timeout can
// abort that request after the server has admitted it, leaving the outcome
// unknown and Webot with a retryable draft. Keep the QW request open long
// enough to receive the one-shot response; this does not add retries.
const QW_SEND_TIMEOUT_MS = 180_000;
const WEBSOCKET_OPEN = 1;
const MAX_INBOUND_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_INBOUND_VIDEO_BYTES = 100 * 1024 * 1024;
const WECHAT_MENTION_SEPARATOR = "\u2005";
const execFileAsync = promisify(execFile);

function tokenHeaders(token) {
  return {
    "Content-Type": "application/json",
    ...(token ? { "X-Access-Token": token } : {}),
  };
}

function parsePadJSON(raw) {
  return JSON.parse(raw, (key, value, context) => {
    if (["new_message_id", "NewMsgId", "new_msg_id", "newMsgId"].includes(key) &&
        typeof value === "number" && !Number.isSafeInteger(value) && /^\d+$/.test(context.source)) {
      return context.source;
    }
    return value;
  });
}

function padSucceeded(response, body) {
  if (!response.ok) return false;
  if (body.Success === false || body.success === false) return false;
  const code = body.Code ?? body.code;
  if (code != null && Number(code) !== 0) return false;
  const baseRet =
    body.BaseResponse?.Ret ??
    body.base_response?.ret ??
    body.Data?.BaseResponse?.Ret;
  if (baseRet != null && Number(baseRet) !== 0) return false;
  return true;
}

function padFailureDetail(body) {
  return String(
    body?.error ||
    body?.message ||
    body?.Message ||
    body?.msg ||
    "",
  ).trim();
}

function padEndpointURL(source, endpoint) {
  const base = String(source.apiUrl || "").replace(/\/$/, "");
  let pathname = String(endpoint || "").trim();
  if (base.endsWith("/api") && pathname.startsWith("/api/")) {
    pathname = pathname.slice(4);
  }
  return `${base}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

function imageDownloadContextPayload(context = {}) {
  const section = context.section && typeof context.section === "object"
    ? {
        start_pos: Number(context.section.startPos || 0),
        data_len: Number(context.section.dataLen || 0),
      }
    : undefined;
  return Object.fromEntries(
    Object.entries({
      msg_id: Number(context.msgId || 0),
      new_msg_id: String(context.newMsgId || ""),
      to_wxid: String(context.toWxid || ""),
      data_len: Number(context.dataLen || 0),
      compress_type: Number(context.compressType || 0),
      cdn_image_file_no: context.cdnImageFileNo,
      aes_key: context.cdnImageFileNo || context.imageType ? context.aesKey : undefined,
      image_type: context.imageType,
      chat_type: context.chatType,
      md5: context.imageType === 1 ? context.md5 : undefined,
      section,
    }).filter(([, value]) => {
      if (value == null || value === "" || value === 0) return false;
      if (typeof value !== "object") return true;
      return Object.values(value).some((item) => item !== 0 && item !== "");
    }),
  );
}

function fileDownloadContextPayload(context = {}) {
  const dataLen = Number(context.dataLen);
  if (
    !context.attachId || !context.userName ||
    !Number.isSafeInteger(dataLen) || dataLen <= 0 || dataLen > MAX_FILE_BYTES ||
    (context.section?.startPos && Number(context.section.startPos) !== 0) ||
    (context.section && (
      !Number.isSafeInteger(Number(context.section.dataLen)) ||
      Number(context.section.dataLen) <= 0 ||
      Number(context.section.dataLen) > 1024 * 1024
    )) ||
    (context.newMsgId && !/^[1-9]\d{0,19}$/.test(String(context.newMsgId)))
  ) {
    throw new Error("file download context is missing or invalid (maximum 64 MiB)");
  }
  const cdn = context.cdnAttachFileNo || context.aesKey;
  if (cdn && (
    !context.cdnAttachFileNo || !/^[a-f0-9]{32}$/i.test(String(context.aesKey)) ||
    !/^[a-f0-9]{32}$/i.test(String(context.md5))
  )) {
    throw new Error("file CDN download context is missing or invalid");
  }
  return {
    attach_id: String(context.attachId),
    user_name: String(context.userName),
    data_len: dataLen,
    ...(context.appId ? { app_id: String(context.appId) } : {}),
    ...(context.newMsgId ? { new_msg_id: String(context.newMsgId) } : {}),
    ...(cdn ? {
      cdn_attach_file_no: String(context.cdnAttachFileNo),
      aes_key: String(context.aesKey),
      md5: String(context.md5),
    } : {}),
    ...(context.section ? { section: {
      start_pos: 0,
      data_len: Number(context.section.dataLen),
    } } : {}),
  };
}

function recordDownloadContextPayload(context = {}, limit) {
  const size = Number(context.dataLen);
  const type = Number(context.fileType);
  if (!context.cdnFileNo || ![1, 5, 7].includes(type) ||
    !/^[a-f0-9]{32}$/i.test(String(context.aesKey)) ||
    !/^[a-f0-9]{32}$/i.test(String(context.md5)) ||
    !Number.isSafeInteger(size) || size <= 0 || size > limit) {
    throw new Error("record media download context is missing or invalid");
  }
  return {
    cdn_file_no: String(context.cdnFileNo), file_type: type,
    aes_key: String(context.aesKey), md5: String(context.md5), data_len: size,
  };
}

function verifyInboundFile(data, attachment, context) {
  if (data.length !== Number(context.dataLen)) {
    throw new Error("Pad file download did not match its declared size");
  }
  if (
    attachment.md5 &&
    (!/^[a-f0-9]{32}$/i.test(String(attachment.md5)) ||
      crypto.createHash("md5").update(data).digest("hex") !== String(attachment.md5).toLowerCase())
  ) {
    throw new Error("Pad file download did not match its declared digest");
  }
}

function videoDownloadContextPayload(context) {
  if (context.endpoint === "/api/v1/media/download-raw-video-binary") {
    const length = Number(context.rawDataLen);
    if (!context.cdnRawVideoFileNo || !/^[a-f0-9]{32}$/i.test(String(context.rawAESKey)) ||
      !/^[a-f0-9]{32}$/i.test(String(context.rawMD5)) || !Number.isSafeInteger(length) ||
      length <= 0 || length > MAX_INBOUND_VIDEO_BYTES) {
      throw new Error("raw video download context is missing or invalid");
    }
    return {
      cdn_raw_video_file_no: String(context.cdnRawVideoFileNo),
      raw_aes_key: String(context.rawAESKey), raw_md5: String(context.rawMD5),
      raw_data_len: length,
    };
  }
  const length = Number(context.dataLen);
  const msgId = Number(context.msgId || 0);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_INBOUND_VIDEO_BYTES ||
    !Number.isSafeInteger(msgId) || msgId < 0 || msgId > 0xffffffff ||
    (!msgId && !context.newMsgId) ||
    (context.newMsgId && !/^[1-9]\d{0,19}$/.test(String(context.newMsgId))) ||
    (context.section?.startPos && Number(context.section.startPos) !== 0)) {
    throw new Error("video download context is missing or invalid");
  }
  return {
    msg_id: msgId, data_len: length,
    ...(context.newMsgId ? { new_msg_id: String(context.newMsgId) } : {}),
    section: { start_pos: 0, data_len: 65536 },
  };
}

function inboundVideoType(data, context) {
  if (context.endpoint === "/api/v1/media/download-raw-video-binary") {
    if (data.length !== Number(context.rawDataLen) ||
      crypto.createHash("md5").update(data).digest("hex") !== String(context.rawMD5).toLowerCase()) {
      throw new Error("raw video size or digest mismatch");
    }
  }
  if (data.length < 12) throw new Error("video container is truncated");
  const size = data.readUInt32BE(0);
  const type = data.subarray(4, 8).toString("ascii");
  if (size < 8 || size > data.length || !["ftyp", "wide", "mdat", "moov"].includes(type)) {
    throw new Error("unsupported video container");
  }
  return type === "ftyp" && data.subarray(8, 12).toString("ascii") !== "qt  "
    ? { extension: ".mp4", mime: "video/mp4" }
    : { extension: ".mov", mime: "video/quicktime" };
}

async function inboundResponseBytes(response, limit) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) {
    await response.body?.cancel();
    throw new Error("Pad media download exceeds its size limit");
  }
  const chunks = [];
  let size = 0;
  if (!response.body) throw new Error("Pad media download returned no body");
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error("Pad media download exceeds its size limit");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new Error("Pad media download returned an invalid size");
  return Buffer.concat(chunks, size);
}

function inboundImageType(data) {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { extension: ".jpg", mime: "image/jpeg" };
  }
  if (data.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "binary"))) {
    return { extension: ".png", mime: "image/png" };
  }
  if (data.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/)) {
    return { extension: ".gif", mime: "image/gif" };
  }
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { extension: ".webp", mime: "image/webp" };
  }
  throw new Error("Pad image download is not a supported image");
}

function safeFileSegment(value, fallback) {
  const segment = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 120);
  return segment || fallback;
}

async function probeAudioDurationMs(filePath, artifact = {}) {
  const supplied = Number(artifact.durationMs || artifact.duration_ms || 0);
  if (supplied > 0 && supplied <= 600_000) return Math.ceil(supplied);

  const candidates = [
    process.env.WEBOT_FFPROBE_BIN,
    "/opt/homebrew/bin/ffprobe",
    "/usr/local/bin/ffprobe",
    "ffprobe",
  ].filter((candidate, index, values) =>
    candidate && values.indexOf(candidate) === index
  );
  let lastError;
  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync(candidate, [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      });
      const durationMs = Math.ceil(Number.parseFloat(stdout) * 1000);
      if (durationMs > 0 && durationMs <= 600_000) return durationMs;
      lastError = new Error("audio duration is outside the WeChat voice limit");
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `cannot determine audio duration for WeChat voice delivery: ${
      lastError?.message || "ffprobe unavailable"
    }`,
  );
}

function stripAiReplyPrefix(text) {
  return String(text || "").replace(
    /^\s*【AI(?:\s+\d+\/\d+)?】\s*/i,
    "",
  );
}

export function isSameAccountPrivateReply(message = {}, source = {}) {
  if (message.chatType === "group") return false;
  const replyTarget = String(
    message.replyTarget || message.chatId || "",
  ).trim().toLowerCase();
  const selfId = String(source.selfId || message.selfId || "")
    .trim()
    .toLowerCase();
  return Boolean(replyTarget && selfId && replyTarget === selfId);
}

export function formatPadReplyText(text, message = {}, source = {}) {
  if (message.manual) return String(text || "");
  const selfGroupReply =
    message.chatType === "group" &&
    message.direction === "outgoing" &&
    Boolean(source.selfId) &&
    String(message.senderId || "").trim().toLowerCase() ===
      String(source.selfId).trim().toLowerCase();
  if (!source.strictPolicy && !selfGroupReply) return String(text || "");
  const clean = stripAiReplyPrefix(text);
  return selfGroupReply || isSameAccountPrivateReply(message, source)
    ? `【AI】${clean}`
    : clean;
}

function replyMention(message = {}, source = {}) {
  if (message.chatType !== "group") return "";
  const senderId = String(message.senderId || "").trim();
  if (
    !senderId ||
    /@chatroom$/i.test(senderId) ||
    senderId.toLowerCase() === String(source.selfId || "").trim().toLowerCase()
  ) {
    return "";
  }
  return senderId;
}

export function cleanPadMentionDisplayName(value, atTarget = "") {
  const name = String(value || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[\s\u2005]+$/g, "");
  const target = String(atTarget || "").trim().toLowerCase();
  if (!name || name.length > 80 || /[\r\n]/.test(name)) return "";
  const lower = name.toLowerCase();
  if (
    lower === target ||
    lower.endsWith("@chatroom") ||
    /^(?:wxid_|gh_|v1_|v2_)/i.test(name)
  ) {
    return "";
  }
  return name;
}

export function formatPadMentionText(text, displayName, atTarget = "") {
  const content = String(text || "");
  const name =
    cleanPadMentionDisplayName(displayName, atTarget) || "微信用户";
  const prefix = `@${name}${WECHAT_MENTION_SEPARATOR}`;
  if (content.startsWith(prefix) || content.startsWith(`@${name} `)) {
    return content;
  }
  return `${prefix}${content ? ` ${content}` : ""}`;
}

export class PadTransport {
  constructor(
    config,
    outboundMode,
    logger = console,
    fetchImpl = globalThis.fetch,
    options = {},
  ) {
    this.config = config;
    this.outboundMode = outboundMode;
    this.logger = logger;
    this.fetch = fetchImpl;
    this.scheduleBusinessRequest = options.scheduleBusinessRequest;
    this.autoReply = options.autoReply;
    this.resolveMentionDisplayName =
      typeof options.resolveMentionDisplayName === "function"
        ? options.resolveMentionDisplayName
        : () => "";
  }

  source(message = {}) {
    const source = this.config.sources?.length
      ? sourceForMessage({ pad: this.config }, message)
      : this.config;
    if (!source) {
      throw new Error(
        `Pad source is not configured: ${message.sourceId || "<empty>"}`,
      );
    }
    if (source.enabled === false || this.channelEnabled?.() === false) throw new Error("Pad channel is disabled");
    return source;
  }

  async request(path, body, message = {}, options = {}) {
    const source = this.source(message);
    const isQw = message.protocol === "qw_pad";
    const useRuntimeInterval = !isQw && source.protocol !== "qw_pad" && path === "/v1/messages/send-text";
    if (this.outboundMode === "live" && this.scheduleBusinessRequest && !options.scheduled) {
      return this.scheduleBusinessRequest(source.id, () =>
        this.request(path, body, message, { ...options, scheduled: true }),
        { paced: !useRuntimeInterval });
    }
    if (this.outboundMode !== "live") {
      this.logger.info("pad outbound dry-run", {
        path,
        chatId: body.to || body.ToWxid,
        sourceId: source.id,
        bytes: body.content
          ? Buffer.byteLength(body.content)
          : body.Content
            ? Buffer.byteLength(body.Content)
            : undefined,
      });
      return { ok: true, dryRun: true };
    }

    const payload = { ...body };
    if (!isQw && this.config.requireWriteConfirmation) {
      payload.confirm = true;
    }
    if (isQw || this.config.requireWriteConfirmation || path === "/v1/messages/send-text") {
      payload.request_id = crypto.randomUUID();
    }
    const timeoutMs = options.timeoutMs || 30_000;
    const request = {
      method: "POST",
      headers: tokenHeaders(source.accessToken),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    };
    const url = `${source.apiUrl.replace(/\/$/, "")}${path}`;
    let retryAllowed = useRuntimeInterval;
    for (;;) {
      this.source(message);
      if (options.automatic && this.autoReply?.(message) === false) throw new Error("自动回复已关闭");
      const response = await this.fetch(url, request);
      const raw = await response.text();
      let result = {};
      try {
        result = parsePadJSON(raw);
      } catch {
        result = {};
      }
      if (padSucceeded(response, result)) return { ok: true, result };
      const retryAfterMs = result?.retry_after_ms;
      if (retryAllowed && response.status === 429 && result?.category === "text" &&
          Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 && retryAfterMs < timeoutMs) {
        // Runtime rejects over-limit text before claiming its request ID.
        retryAllowed = false;
        await delay(retryAfterMs + 1, undefined, { signal: request.signal });
        continue;
      }
      const detail = padFailureDetail(result);
      throw new Error(`Pad send failed for ${path} (${response.status})${detail ? `: ${detail}` : ""}`);
    }
  }

  async parseInboundRecord(message, options = {}) {
    if (!["19", "24"].includes(String(message?.app?.category)) ||
      message.app.record || !message.rawContent) return message;
    const source = this.source(message);
    const parse = async () => {
      const response = await this.fetch(padEndpointURL(source, "/api/v1/messages/parse-record"), {
        method: "POST", headers: tokenHeaders(source.accessToken),
        body: JSON.stringify({ content: message.rawContent }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json();
      const data = body?.Data ?? body?.data;
      if (!padSucceeded(response, body) || !data?.record ||
        !Array.isArray(data.record.items)) throw new Error("Pad note/chat-record parsing failed");
      return padRecordMessage(message, data.record, String(data.display_text || ""));
    };
    return options.request ? options.request(parse) : parse();
  }

  async downloadInboundAttachment(message, attachment, dataDir, options = {}) {
    if (message.protocol === "qw_pad") {
      return this.downloadQWFile(message, attachment, dataDir, options);
    }
    const source = this.source(message);
    const context = attachment?.kind === "file"
      ? padFileCDNDownloadContext(message.rawContent, attachment?.downloadContext)
      : attachment?.kind === "image"
        ? padImageCDNDownloadContext(message.rawContent, attachment?.downloadContext, message.chatType)
        : attachment?.downloadContext;
    const endpoint = String(context?.endpoint || "");
    const isFile = attachment?.kind === "file";
    const isVideo = attachment?.kind === "video";
    const isRecord = endpoint === "/api/v1/media/download-record-binary" &&
      ["image", "file"].includes(attachment?.kind);
    if (
      !(isRecord || (isVideo
        ? ["/api/v1/media/download-video-binary", "/api/v1/media/download-raw-video-binary"].includes(endpoint)
        : isFile
        ? endpoint === "/api/v1/media/download-file-binary"
        : attachment?.kind === "image" && endpoint === "/api/v1/media/download-img-binary"))
    ) {
      throw new Error(`attachment does not expose the complete ${isVideo ? "video" : isFile ? "file" : "image"} endpoint`);
    }
    const payload = isRecord ? recordDownloadContextPayload(context, isFile ? MAX_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES) :
      isVideo ? videoDownloadContextPayload(context) :
      isFile ? fileDownloadContextPayload(context) : imageDownloadContextPayload(context);
    if ((isFile || isRecord) && context.md5 && attachment.md5 &&
      String(context.md5).toLowerCase() !== String(attachment.md5).toLowerCase()) {
      throw new Error("file CDN context does not match the attachment digest");
    }
    const limit = isVideo ? MAX_INBOUND_VIDEO_BYTES : isFile ? Number(context.dataLen) : MAX_INBOUND_IMAGE_BYTES;
    const fileExtension = path.extname(String(attachment.filename || "")).toLowerCase();
    const extension = /^\.[a-z0-9]{1,12}$/.test(fileExtension) ? fileExtension : ".bin";
    const directory = path.join(
      path.resolve(dataDir),
      "inbound-media",
      safeFileSegment(source.id, "default"),
    );
    const base = crypto.createHash("sha256").update(JSON.stringify([
      source.id, message.chatId, message.messageId, context,
      ...(isFile || isVideo ? [attachment.md5 || ""] : []),
    ])).digest("hex");
    for (const suffix of isVideo ? [".mp4", ".mov"] : isFile ? [extension] : [".jpg", ".png", ".gif", ".webp"]) {
      const filePath = path.join(directory, `${base}${suffix}`);
      try {
        const info = fs.lstatSync(filePath);
        if (info.isFile() && info.size > 0 && info.size <= limit) {
          const data = fs.readFileSync(filePath);
          if (isFile || isRecord) verifyInboundFile(data, { ...attachment, md5: context.md5 || attachment.md5 }, context);
          const type = isVideo ? inboundVideoType(data, context) : isFile
            ? { extension, mime: "application/octet-stream" }
            : inboundImageType(data);
          return {
            localPath: filePath,
            filename: isFile || isVideo ? attachment.filename || `${base}${type.extension}` : `${base}${type.extension}`,
            mime: type.mime, size: info.size,
          };
        }
      } catch {}
    }
    const download = async () => {
      const response = await this.fetch(padEndpointURL(source, endpoint), {
        method: "POST",
        headers: tokenHeaders(source.accessToken),
        body: JSON.stringify(isRecord ? { record_item: { download_context: payload } } : isVideo ? {
          video: { download_context: payload },
        } : isFile ? {
          file: { name: attachment.filename, download_context: payload },
        } : {
          image: { download_context: payload },
        }),
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok) {
        throw new Error(`Pad ${isVideo ? "video" : isFile ? "file" : "image"} download failed (${response.status})`);
      }
      const data = await inboundResponseBytes(response, limit);
      if (isFile || isRecord) verifyInboundFile(data, { ...attachment, md5: context.md5 || attachment.md5 }, context);
      const type = isVideo ? inboundVideoType(data, context) : isFile
        ? { extension, mime: "application/octet-stream" }
        : inboundImageType(data);
      const filePath = path.join(directory, `${base}${type.extension}`);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, filePath);
      } finally {
        try { fs.unlinkSync(temporary); } catch {}
      }
      return {
        localPath: filePath,
        filename: isFile || isVideo ? attachment.filename || `${base}${type.extension}` : `${base}${type.extension}`,
        mime: type.mime,
        size: data.length,
      };
    };
    return options.request ? options.request(download) : download();
  }

  async downloadQWFile(message, attachment, dataDir, options = {}) {
    const source = this.source(message);
    const context = attachment?.downloadContext;
    const payload = qwFileDownload(attachment, context);
    if (attachment?.kind !== "file" || context?.endpoint !== QW_FILE_ENDPOINT || !payload ||
      !source?.accessToken || !source.selfId || source.selfId !== message.selfId ||
      source.id !== message.sourceId) {
      throw new Error("QW file download context or source is missing or invalid (maximum 64 MiB)");
    }
    const endpoint = new URL(padEndpointURL(source, QW_FILE_ENDPOINT));
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.pathname !== QW_FILE_ENDPOINT || endpoint.search || endpoint.hash) {
      throw new Error("QW file download source is invalid");
    }
    const fileExtension = path.extname(attachment.filename).toLowerCase();
    const extension = /^\.[a-z0-9]{1,12}$/.test(fileExtension) ? fileExtension : ".bin";
    const directory = path.join(path.resolve(dataDir), "inbound-media", safeFileSegment(source.id, "default"));
    const base = crypto.createHash("sha256").update(JSON.stringify([
      "qw_pad", source.id, source.selfId, message.chatId, message.messageId, payload,
    ])).digest("hex");
    const filePath = path.join(directory, `${base}${extension}`);
    const cached = () => ({ localPath: filePath, filename: attachment.filename,
      mime: "application/octet-stream", size: payload.size });
    try {
      const info = fs.lstatSync(filePath);
      if (info.isFile() && info.size === payload.size) return cached();
    } catch {}
    const request = options.request || ((operation) => operation());
    const locator = await request(async () => {
      const response = await this.fetch(endpoint.href, {
        method: "POST", headers: tokenHeaders(source.accessToken),
        body: JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(180_000),
      });
      if (response.redirected || (response.url && response.url !== endpoint.href) || !response.ok) {
        throw new Error(`QW file download preparation failed (${response.status})`);
      }
      const body = JSON.parse((await inboundResponseBytes(response, 64 * 1024)).toString("utf8"));
      if (!(body?.Code === 0 || body?.code === 0 || body?.errcode === 0) ||
        !padSucceeded(response, body) || (body.errcode != null && body.errcode !== 0)) {
        throw new Error("QW file download preparation was rejected");
      }
      const value = body.Data ?? body.data;
      if (typeof value !== "string" ||
        !/^\/api\/v1\/wxwork\/DownloadContent\?id=[A-Za-z0-9._~%!-]+$/.test(value)) {
        throw new Error("QW file download locator must be a strict relative content URL");
      }
      const url = new URL(value, endpoint.origin);
      const id = url.searchParams.get("id");
      try { decodeURIComponent(value); } catch { throw new Error("QW file download locator is invalid"); }
      if (url.origin !== endpoint.origin || !id || /[\x00-\x20\\]/.test(id) ||
        url.pathname !== "/api/v1/wxwork/DownloadContent" || url.hash) {
        throw new Error("QW file download locator is invalid");
      }
      return url;
    });
    const data = await request(async () => {
      const response = await this.fetch(locator.href, {
        method: "GET", headers: tokenHeaders(source.accessToken), redirect: "manual",
        signal: AbortSignal.timeout(180_000),
      });
      if (response.redirected || (response.url && response.url !== locator.href) || !response.ok) {
        throw new Error(`QW file content download failed (${response.status})`);
      }
      const bytes = await inboundResponseBytes(response, payload.size);
      if (bytes.length !== payload.size) throw new Error("QW file download did not match its declared size");
      return bytes;
    });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, filePath);
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
    return cached();
  }

  send(message, text, { automatic = false } = {}) {
    const source = this.source(message);
    if (message.protocol === "qw_pad") {
      return this.request("/v1/messages/send-text", {
        to: message.replyTarget || message.chatId,
        content: formatPadReplyText(text, message, source),
        is_room: message.chatType === "group",
      }, message, { automatic, timeoutMs: QW_SEND_TIMEOUT_MS });
    }
    const at = replyMention(message, source);
    const replyText = formatPadReplyText(text, message, source);
    let displayName = "";
    if (at) {
      try {
        displayName = cleanPadMentionDisplayName(
          this.resolveMentionDisplayName(message),
          at,
        );
      } catch (error) {
        this.logger.warn("pad mention display name lookup failed", {
          sourceId: message.sourceId,
          chatId: message.chatId,
          error: error.message,
        });
      }
    }
    if (!displayName) {
      displayName = cleanPadMentionDisplayName(message.senderName, at);
    }
    const quote = message.replyContext;
    if (this.config.requireWriteConfirmation && message.chatType === "group" &&
        quote && quote.to_wxid === message.chatId &&
        quote.chat_user_id === message.chatId &&
        quote.from_user_id === message.senderId &&
        (!message.replyTarget || message.replyTarget === message.chatId)) {
      return this.request("/v1/messages/quote", {
        content: replyText,
        display_name: displayName || "微信用户",
        reply_context: quote,
      }, message, { automatic }).then((outbound) => ({
        ...outbound, quotedMessageId: quote.new_msg_id, mentionedUserIds: [],
      }));
    }
    let content = at
      ? formatPadMentionText(replyText, displayName, at)
      : replyText;
    const mentionIds = new Set(at ? [at] : []);
    if (message.chatType === "group") {
      for (const [target, alias] of Object.entries(source.mentionDisplayNames || {})) {
        const name = cleanPadMentionDisplayName(alias, target);
        if (!name || target.toLowerCase() === String(source.selfId || "").toLowerCase()) continue;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(`@${escaped}(?=$|[\\s，。！？、；：,.!?;:()（）])\\u2005?`, "gu");
        content = content.replace(pattern, () => {
          mentionIds.add(target);
          return `@${name}${WECHAT_MENTION_SEPARATOR}`;
        });
      }
    }
    return this.request("/v1/messages/send-text", {
      to: message.replyTarget || message.chatId,
      content,
      type: 1,
      at: [...mentionIds].join(","),
    }, message, { automatic }).then((outbound) => ({
      ...outbound,
      mentionedUserIds: [...mentionIds],
    }));
  }

  sendImage(chatId, base64, message = {}) {
    return this.request("/v1/messages/send-image", {
      to: chatId,
      data_base64: base64,
    }, message);
  }

  async sendArtifact(message, artifact = {}, { automatic = false } = {}) {
    const filePath = path.resolve(String(artifact.path || ""));
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_FILE_BYTES) {
      const error = new Error(
        "WeChat attachment must be a nonempty regular file of at most 64 MiB",
      );
      if (stat.isFile() && stat.size > MAX_FILE_BYTES) {
        error.code = "WEBOT_ATTACHMENT_TOO_LARGE";
        error.filePath = filePath;
        error.fileSize = stat.size;
      }
      throw error;
    }
    const data = fs.readFileSync(filePath);
    if (data.length !== stat.size) {
      throw new Error("WeChat attachment changed size while reading");
    }
    const filename = path.basename(String(artifact.filename || filePath));
    if (
      !filename ||
      Buffer.byteLength(filename) > 255 ||
      /[\x00-\x1f\x7f]/.test(filename)
    ) {
      throw new Error("invalid WeChat attachment name");
    }
    const extension = path.extname(filename).toLowerCase();
    const kind = String(artifact.kind || "").toLowerCase();
    const isImage =
      kind === "image" ||
      String(artifact.mime || "").toLowerCase().startsWith("image/") ||
      IMAGE_EXTENSIONS.has(extension);
    const audioFormat = AUDIO_FORMATS.get(extension);
    const isAudio =
      audioFormat != null &&
      (kind === "audio" || kind === "voice");
    const to = message.replyTarget || message.chatId;
    if (isImage) {
      return this.request("/v1/messages/send-image", {
        to,
        data_base64: data.toString("base64"),
      }, message, { automatic });
    }
    if (isAudio) {
      if (stat.size > MAX_VOICE_BYTES) {
        throw new Error("WeChat voice attachment must be at most 5 MiB");
      }
      const durationMs = await probeAudioDurationMs(filePath, artifact);
      return this.request("/v1/messages/send-voice", {
        to,
        data_base64: data.toString("base64"),
        duration_ms: durationMs,
        format: audioFormat,
      }, message, { automatic, timeoutMs: 180_000 });
    }
    if (!this.config.requireWriteConfirmation) {
      throw new Error(
        "WeChat file cards require the confirmed-write Pad API",
      );
    }
    try {
      return await this.request("/v1/messages/send-file", {
        ToWxid: to,
        FileName: filename,
        Base64: data.toString("base64"),
      }, message, { automatic, timeoutMs: 180_000 });
    } catch (error) {
      if (/\(404\)/.test(String(error.message || error))) {
        throw new Error(
          "Pad gateway does not expose WeChat file-card delivery",
        );
      }
      throw error;
    }
  }
}

export class PadWebSocketClient {
  constructor(config, sourceValue, onMessage, logger = console, options = {}) {
    this.config = config;
    this.source =
      typeof sourceValue === "string"
        ? { id: "default", displayName: "default", selfId: sourceValue, ...config }
        : sourceValue;
    this.onMessage = onMessage;
    this.logger = logger;
    this.socket = null;
    this.stopped = true;
    this.attempt = 0;
    this.timer = null;
    this.connectTimer = null;
    this.healthTimer = null;
    this.healthTimeout = null;
    this.healthNonce = "";
    this.connectTimeoutMs = Math.max(
      1_000,
      Number(
        this.config.websocketConnectTimeoutMs ||
          DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
      ),
    );
    this.healthIntervalMs = Math.max(
      1,
      Number(
        options.healthIntervalMs || DEFAULT_WEBSOCKET_HEALTH_INTERVAL_MS,
      ),
    );
    this.healthTimeoutMs = Math.max(1, Number(options.healthTimeoutMs || 5_000));
    this.state = {
      connected: false,
      connectionState: "idle",
      lastConnectedAt: "",
      lastDisconnectedAt: "",
      lastMessageAt: "",
      lastError: "",
      reconnects: 0,
      healthSupported: false,
      lastHealthCheckAt: "",
    };
  }

  start() {
    if (!this.config.wsUrl) return;
    if (typeof WebSocket !== "function") {
      throw new Error("Pad WebSocket requires Node.js 22 or newer");
    }
    this.stopped = false;
    this.connect();
  }

  clearConnectTimer() {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  clearHealthTimer() {
    clearTimeout(this.healthTimer);
    clearTimeout(this.healthTimeout);
    this.healthTimer = null;
    this.healthTimeout = null;
    this.healthNonce = "";
  }

  scheduleHealthCheck(socket) {
    this.clearHealthTimer();
    if (this.stopped || this.socket !== socket || !this.state.connected) return;
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      this.checkHealth(socket);
    }, this.healthIntervalMs);
    this.healthTimer.unref?.();
  }

  checkHealth(socket) {
    if (this.stopped || this.socket !== socket) return;
    if (!this.state.healthSupported || this.healthNonce) return;
    this.healthNonce = crypto.randomUUID();
    this.healthTimeout = setTimeout(() => {
      if (this.socket === socket) {
        this.disconnect(socket, "websocket health response timed out");
      }
    }, this.healthTimeoutMs);
    this.healthTimeout.unref?.();
    try {
      socket.send(JSON.stringify({ type: "health-ping", nonce: this.healthNonce }));
    } catch (error) {
      this.disconnect(socket, `websocket health send failed: ${error.message}`);
    }
  }

  disconnect(socket, error = "") {
    if (this.socket !== socket) return;
    this.clearConnectTimer();
    this.clearHealthTimer();
    this.socket = null;
    this.state.healthSupported = false;
    this.state.connected = false;
    this.state.connectionState = this.stopped ? "stopped" : "disconnected";
    this.state.lastDisconnectedAt = new Date().toISOString();
    if (error) this.state.lastError = error;
    try { socket.close(); } catch { /* Detached; reconnect owns recovery. */ }
    if (!this.stopped) this.reconnect();
  }

  connect() {
    if (this.stopped || this.socket || this.timer) return;
    let socket;
    try {
      const url = new URL(this.config.wsUrl);
      if (this.config.accessToken && !url.searchParams.has("access_token")) {
        url.searchParams.set("access_token", this.config.accessToken);
      }
      socket = new WebSocket(url);
    } catch (error) {
      this.state.lastError = String(error.message || error);
      this.state.connectionState = "disconnected";
      this.reconnect();
      return;
    }
    this.socket = socket;
    this.state.connectionState = "connecting";
    this.connectTimer = setTimeout(() => {
      if (this.socket !== socket || this.state.connected) return;
      this.disconnect(
        socket,
        `websocket connection timed out after ${this.connectTimeoutMs}ms`,
      );
    }, this.connectTimeoutMs);
    this.connectTimer.unref?.();

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.clearConnectTimer();
      this.attempt = 0;
      this.state.connected = true;
      this.state.connectionState = "connected";
      this.state.lastConnectedAt = new Date().toISOString();
      this.state.lastError = "";
      this.logger.info("pad websocket connected", {
        sourceId: this.source.id,
        selfId: this.source.selfId,
      });
    });
    socket.addEventListener("message", async (event) => {
      if (this.socket !== socket) return;
      try {
        const raw =
          typeof event.data === "string"
            ? event.data
            : event.data instanceof Blob
              ? await event.data.text()
              : Buffer.from(event.data).toString("utf8");
        if (this.socket !== socket) return;
        const envelope = parsePadJSON(raw);
        if (envelope.type === "connected") {
          this.state.healthSupported = Array.isArray(envelope.capabilities) &&
            envelope.capabilities.includes("health-v1");
          if (this.state.healthSupported) this.scheduleHealthCheck(socket);
          return;
        }
        if (envelope.type === "health-pong") {
          if (this.healthNonce && envelope.nonce === this.healthNonce) {
            this.state.lastHealthCheckAt = new Date().toISOString();
            this.scheduleHealthCheck(socket);
          }
          return;
        }
        for (const message of normalizePadEnvelope(envelope, this.source)) {
          this.state.lastMessageAt = new Date().toISOString();
          await this.onMessage(message);
        }
      } catch (error) {
        this.state.lastError = error.message;
        this.logger.error("invalid pad websocket event", {
          sourceId: this.source.id,
          error: error.message,
        });
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket !== socket) return;
      this.disconnect(socket, "websocket error");
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      const reason = String(event?.reason || "").trim();
      this.disconnect(socket, reason || this.state.lastError);
    });
  }

  reconnect() {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.attempt++);
    this.logger.warn("pad websocket disconnected", {
      sourceId: this.source.id,
      retryMs: delay,
    });
    this.state.connectionState = "reconnecting";
    this.timer = setTimeout(() => {
      this.timer = null;
      this.state.reconnects += 1;
      this.connect();
    }, delay);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.clearConnectTimer();
    this.clearHealthTimer();
    const socket = this.socket;
    this.socket = null;
    this.state.connected = false;
    this.state.connectionState = "stopped";
    if (socket?.readyState === WEBSOCKET_OPEN) {
      try {
        socket.close();
      } catch {
        // The service is stopping; the socket is already detached.
      }
    }
  }

  status() {
    return {
      sourceId: this.source.id,
      ...this.state,
    };
  }
}
