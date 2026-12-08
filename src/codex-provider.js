import fs from "node:fs";
import { assistantPrompts, MEDIA_SKILL_DESCRIPTION } from "./assistant-prompts.js";
import os from "node:os";
import path from "node:path";
import { assistantConfigForMessage } from "./assistant-routing.js";
import { followupDesktopTurn, runCodexAppServer } from "./codex-app-server.js";
import { sharedServerURL } from "./codex-shared-server.js";
import { modelImages } from "./inbound-images.js";
import {
  cachedFilePath,
  convertModelFiles,
  processModelFiles,
  MAX_FILE_CONTEXT_CHARACTERS,
  MAX_MODEL_FILES,
  modelFiles,
  readModelFiles,
  redactFilePaths,
} from "./inbound-files.js";

const MAX_KNOWLEDGE_SEARCHES = 3;

function nonEmpty(value) {
  return String(value || "").trim();
}

function artifactList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === "string") return { path: nonEmpty(item) };
      if (!item || typeof item !== "object") return null;
      return {
        path: nonEmpty(item.path || item.file_path || item.filePath),
        filename: nonEmpty(item.filename || item.name),
        kind: nonEmpty(item.kind || item.type).toLowerCase(),
        mime: nonEmpty(item.mime || item.mime_type || item.mimeType),
      };
    })
    .filter((item) => item?.path);
}

export function parseAssistantResult(value) {
  const raw = nonEmpty(value);
  if (!raw) return { text: "", artifacts: [] };
  const candidates = [raw];
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidates.unshift(fenced[1]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (Object.hasOwn(parsed, "search_knowledge")) {
        if (Object.keys(parsed).length !== 1 ||
            typeof parsed.search_knowledge !== "string" ||
            !parsed.search_knowledge.trim() || parsed.search_knowledge.length > 500) {
          throw new Error("invalid knowledge search response");
        }
        return { text: "", artifacts: [], knowledgeSearchRequest: parsed.search_knowledge.trim() };
      }
      if (Object.hasOwn(parsed, "process_files")) {
        if (Object.keys(parsed).length !== 1 || !Array.isArray(parsed.process_files) ||
            !parsed.process_files.length || parsed.process_files.length > MAX_MODEL_FILES ||
            parsed.process_files.some((item) => !item || typeof item.id !== "string" || typeof item.operation !== "string")) {
          throw new Error("invalid attachment processing response");
        }
        return { text: "", artifacts: [], fileProcessingRequests: parsed.process_files };
      }
      if (Object.hasOwn(parsed, "convert_audio")) {
        if (!Array.isArray(parsed.convert_audio) || !parsed.convert_audio.length ||
            parsed.convert_audio.length > MAX_MODEL_FILES ||
            parsed.convert_audio.some((id) => typeof id !== "string") ||
            Object.keys(parsed).some((key) => key !== "convert_audio")) {
          throw new Error("invalid audio conversion response");
        }
        return { text: "", artifacts: [], audioConversionRequests: parsed.convert_audio };
      }
      if (Object.hasOwn(parsed, "read_files")) {
        if (
          !Array.isArray(parsed.read_files) || !parsed.read_files.length ||
          parsed.read_files.length > MAX_MODEL_FILES ||
          parsed.read_files.some((id) => typeof id !== "string") ||
          Object.keys(parsed).some((key) => key !== "read_files")
        ) {
          throw new Error("invalid attachment read response");
        }
        return { text: "", artifacts: [], fileReadRequests: parsed.read_files };
      }
      const text = nonEmpty(
        parsed.reply_text ??
          parsed.reply_draft ??
          parsed.reply ??
          parsed.text,
      );
      const artifacts = artifactList(
        parsed.attachments ??
          parsed.evidence_artifacts ??
          parsed.artifacts,
      );
      if (text || artifacts.length) return { text, artifacts };
      if (
        [
          "reply_text",
          "reply_draft",
          "reply",
          "text",
          "attachments",
          "evidence_artifacts",
          "artifacts",
        ].some((key) => Object.hasOwn(parsed, key))
      ) {
        return { text: "", artifacts: [], noReply: true };
      }
    } catch (error) {
      if (["invalid attachment read response", "invalid audio conversion response", "invalid attachment processing response", "invalid knowledge search response"].includes(error.message)) throw error;
    }
  }
  return { text: raw, artifacts: [] };
}

function executableFromPath(name, env = process.env) {
  for (const directory of nonEmpty(env.PATH).split(path.delimiter).filter(Boolean)) {
    const candidate = path.resolve(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "";
}

export function resolveCodexBin(config = {}, env = process.env) {
  const explicit = nonEmpty(config.codexBin || env.WEBOT_CODEX_BIN);
  if (explicit) return explicit;
  return executableFromPath("codex", env)
    || ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"]
      .find((candidate) => fs.existsSync(candidate))
    || "codex";
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function parseTomlScalar(rawValue) {
  const value = nonEmpty(rawValue);
  if (!value) return "";
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function localConfigValues(configText) {
  const keys = new Set([
    "model",
    "model_catalog_json",
    "model_provider",
    "service_tier",
    "model_reasoning_effort",
    "approval_policy",
    "sandbox_mode",
    "developer_instructions",
  ]);
  const values = {};
  for (const rawLine of String(configText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*(?:#.*)?$/);
    if (!match || !keys.has(match[1])) continue;
    values[match[1]] = parseTomlScalar(match[2]);
  }
  return values;
}

function providerEnvKeys(configText) {
  const keys = new Set();
  for (const rawLine of String(configText || "").split(/\r?\n/)) {
    const match = rawLine.match(
      /^\s*env_key\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*(?:#.*)?$/,
    );
    if (match) keys.add(match[1]);
  }
  return [...keys];
}

function runtimeFiles(config = {}, env = process.env) {
  const home = path.resolve(
    nonEmpty(config.codexHome || env.WEBOT_CODEX_HOME || env.CODEX_HOME)
      || path.join(os.homedir(), ".codex"),
  );
  return {
    home,
    configFile: path.join(home, "config.toml"),
    authFile: path.join(home, "auth.json"),
  };
}

export function childEnvironment(config = {}, env = process.env) {
  const files = runtimeFiles(config, env);
  const configText = readText(files.configFile);
  const auth = readJson(files.authFile);
  const output = { ...env, CODEX_HOME: files.home };
  if (fs.existsSync(files.authFile)) {
    delete output.OPENAI_BASE_URL;
    for (const key of ["OPENAI_API_KEY", ...providerEnvKeys(configText)]) {
      delete output[key];
    }
  }
  for (const key of ["OPENAI_API_KEY", ...providerEnvKeys(configText)]) {
    if (!nonEmpty(output[key]) && nonEmpty(auth[key])) output[key] = auth[key];
  }
  return output;
}

export function codexRuntimeStatus(config = {}, env = process.env) {
  const files = runtimeFiles(config, env);
  const configText = readText(files.configFile);
  const values = localConfigValues(configText);
  const auth = readJson(files.authFile);
  const credentialKeys = ["OPENAI_API_KEY", ...providerEnvKeys(configText)]
    .filter((key, index, items) => items.indexOf(key) === index)
    .filter((key) => nonEmpty(env[key]) || nonEmpty(auth[key]));
  let configMtime = "";
  try {
    configMtime = fs.statSync(files.configFile).mtime.toISOString();
  } catch {}
  const binary = resolveCodexBin(config, env);
  let binaryReady = false;
  try {
    fs.accessSync(binary, fs.constants.X_OK);
    binaryReady = true;
  } catch {}
  return {
    binary,
    appServerUrl: sharedServerURL(config.codexAppServerUrl),
    binaryReady,
    home: files.home,
    configFile: files.configFile,
    authFile: files.authFile,
    configPresent: fs.existsSync(files.configFile),
    authPresent: fs.existsSync(files.authFile),
    configMtime,
    credentialKeys,
    localConfig: values,
    effective: {
      model: nonEmpty(config.codexModel) || nonEmpty(values.model),
      reasoningEffort:
        nonEmpty(config.reasoningEffort) || nonEmpty(values.model_reasoning_effort),
      serviceTier: nonEmpty(config.serviceTier) || nonEmpty(values.service_tier),
      workingDirectory: path.resolve(
        nonEmpty(config.workingDirectory) || os.homedir(),
      ),
      systemPromptSource: nonEmpty(config.systemPrompt)
        ? "webot"
        : (nonEmpty(values.developer_instructions) ? "local_config" : "unset"),
    },
  };
}

function turnContext(config, policy, scope, knowledgeEnabled, mediaSkill) {
  const prompts = assistantPrompts(config.prompts);
  return [
    nonEmpty(config.systemPrompt),
    nonEmpty(policy),
    requesterBlock(scope.access, scope.message, scope.supportInstructions),
    config.additionalWorkingDirectories?.length
      ? `Additional working directories: ${JSON.stringify(config.additionalWorkingDirectories)}.`
      : "",
    prompts.requester,
    mediaSkill ?? prompts.delivery,
    mediaSkill === undefined && scope.files?.length ? prompts.files : "",
    mediaSkill === undefined && scope.files?.some((file) => file.convertibleToMp3) ? prompts.audio : "",
    knowledgeEnabled ? prompts.knowledge : "",
    scope.message?.transport === "xianyu" ? prompts.xianyu : "",
  ].filter(Boolean).join("\n\n");
}

function knowledgeText(items) {
  if (!items?.length) return "";
  return items
    .map((item) => `### ${item.title}\nSource: ${item.path}\n${item.content}`)
    .join("\n\n");
}

function requesterBlock(access, message, supportInstructions = "") {
  const senderId = nonEmpty(message?.senderId);
  const exactSelfChat = message?.exactSelfChat === true && message.chatType === "private" &&
    senderId && senderId === nonEmpty(message.selfId);
  return [
    "Trusted requester metadata (Webot):",
    `Access level: ${access}`,
    exactSelfChat ? "" : `Sender ID: ${senderId || "unknown"}`,
    `Source account: ${nonEmpty(message?.sourceId) || "unknown"}`,
    access === "support" && supportInstructions
      ? `Configured support instructions for this source and group:\n${supportInstructions}`
      : "",
  ].filter(Boolean).join("\n");
}

function requesterMediaBlock(message, includePrivateContent = false) {
  const attachments = Array.isArray(message?.attachments)
    ? message.attachments.map((attachment) => ({
        kind: nonEmpty(attachment?.kind) || "file",
        filename: nonEmpty(attachment?.filename),
        size: message?.protocol === "qw_pad" && typeof attachment?.size === "string"
          ? attachment.size : Number(attachment?.size || 0) || undefined,
        width: Number(attachment?.width || 0) || undefined,
        height: Number(attachment?.height || 0) || undefined,
        durationMs: Number(attachment?.durationMs || 0) || undefined,
        durationSeconds:
          Number(attachment?.durationSeconds || 0) || undefined,
        transcript: nonEmpty(attachment?.transcript),
        mime: nonEmpty(attachment?.mime),
        ...(includePrivateContent ? {
          localPath: nonEmpty(attachment?.localPath),
          error: nonEmpty(attachment?.error),
        } : {
          ...(attachment?.kind === "file" && cachedFilePath(attachment) ? {
            localPath: cachedFilePath(attachment),
          } : {}),
          ...(attachment?.error ? {
            error: attachment.kind === "file"
              ? ["file_download_failed", "file_download_context_missing"].includes(attachment.error)
                ? attachment.error : "file_unavailable"
              : "image_unavailable",
          } : {}),
        }),
      }))
    : [];
  attachments.forEach((metadata, index) => {
    if (metadata.kind !== "file") return;
    const verifiedPath = cachedFilePath(message.attachments[index]);
    if (verifiedPath) metadata.localPath = verifiedPath;
    else delete metadata.localPath;
    delete metadata.downloadContext;
  });
  const quoted = message?.reference;
  const reference = quoted && typeof quoted === "object" ? {
    messageId: quoted.messageId,
    senderId: quoted.senderId,
    senderName: quoted.senderName,
    ...(message.chatType === "group" ? { quotedBy: message.senderId } : {}),
    text: quoted.text,
    ...JSON.parse(requesterMediaBlock({ attachments: quoted.attachments }, includePrivateContent) || "{}"),
    ...(includePrivateContent ? {
      messageType: quoted.messageType,
      kind: quoted.kind,
    } : {}),
  } : null;
  const quoteEnvelope = reference && String(message.app?.category) === "57";
  const app = !quoteEnvelope && message?.app && typeof message.app === "object"
    ? Object.fromEntries(["category", "title", "description", "url"]
      .filter((key) => message.app[key] != null && message.app[key] !== "")
      .map((key) => [key, message.app[key]]))
    : {};
  if (!attachments.length && !reference && !Object.keys(app).length) return "";
  return JSON.stringify({
    ...(attachments.length ? { attachments } : {}),
    ...(reference ? { referencedMessage: reference } : {}),
    ...(Object.keys(app).length ? { appMessage: app } : {}),
  }, null, 2);
}

function mediaContextLine(entry, includeMedia) {
  const sender =
    nonEmpty(entry.sender_name) ||
    nonEmpty(entry.message?.senderName) ||
    nonEmpty(entry.sender_id) ||
    "unknown";
  const messageId =
    nonEmpty(entry.message_id) ||
    nonEmpty(entry.message?.messageId);
  const line = [
    `[${new Date(Number(entry.timestamp || 0)).toISOString()}]`,
    messageId ? `[message_id=${messageId}]` : "",
    `${sender}:`,
  ].filter(Boolean).join(" ") + ` ${nonEmpty(entry.text)}`;
  const media = requesterMediaBlock(entry.message, includeMedia);
  return media ? `${line}\nStructured media for this prior conversation message:\n${media}` : line;
}

function fileMetadata(files) {
  return files.length ? ["Available files (metadata only):", JSON.stringify(files)] : [];
}

function groupMessageText(message, text = message.text) {
  const senderId = nonEmpty(message.senderId) || "unknown";
  const senderName = nonEmpty(message.senderName);
  const sender = senderName && senderName !== senderId
    ? `${JSON.stringify(senderName)} (${senderId})` : senderId;
  return `[${sender}] ${nonEmpty(text)}`;
}

function requesterMessageText(message, text, access) {
  if (message?.chatType === "group") return groupMessageText(message, text);
  if (access === "owner") {
    if (message?.exactSelfChat || message?.selfConversation) return nonEmpty(text);
    return message?.senderId ? `[owner] ${nonEmpty(text)}` : nonEmpty(text);
  }
  return message?.senderId ? groupMessageText(message, text) : nonEmpty(text);
}

function promptFor({
  message,
  history,
  conversationContext = [],
  mediaContext = [],
  supportHistory = [],
  currentMessageCount = 1,
  currentMessageRowIds = [],
  currentGroupMessages = [],
  sessionId,
  knowledge,
  access,
  images = [],
  files = [],
}) {
  const group = message?.chatType === "group";
  let current = group
    ? (currentGroupMessages.length ? currentGroupMessages : [message]).map((entry) => groupMessageText(entry)).join("\n")
    : requesterMessageText(message, message?.text, access);
  const media = requesterMediaBlock(message, access === "owner");
  const reference = message?.reference;
  const quotedId = nonEmpty(reference?.messageId);
  const isQuoted = (entry) => quotedId && quotedId === nonEmpty(entry.message_id || entry.message?.messageId);
  const includeQuote = nonEmpty(reference?.text) || reference?.attachments?.length;
  const quoteSuffix = reference?.text ? `\n引用：${reference.text}` : "";
  if (currentMessageCount === 1 && quoteSuffix && current.endsWith(quoteSuffix)) {
    current = current.slice(0, -quoteSuffix.length);
  }
  const background = conversationContext.filter((entry) =>
    (!sessionId || entry.message?.desktopFollowupSessionId !== sessionId) &&
    (!includeQuote || !isQuoted(entry))
  );
  const backgroundIds = new Set(background.map((entry) => entry.message_id || entry.message?.messageId));
  const priorMedia = mediaContext.filter((entry) =>
    !backgroundIds.has(entry.message_id || entry.message?.messageId) &&
    !(reference?.attachments?.length && isQuoted(entry))
  );
  const blocks = [];
  if (!sessionId) {
    let currentUsers = Math.max(1, Number(currentMessageCount || 1));
    const currentIds = new Set(currentMessageRowIds);
    const firstCurrentId = currentMessageRowIds.length ? Math.min(...currentMessageRowIds) : Infinity;
    for (const entry of history || []) {
      if (entry.role === "user" && currentIds.has(entry.messageRowId)) currentUsers -= 1;
    }
    // Queued user messages can precede the previous turn's completed answer.
    // Exclude current/later queued inputs by ID, retaining interleaved replies.
    // Legacy history has no IDs; remove its remaining current user entries only.
    const previous = (history || []).toReversed().filter((entry) => {
      if (entry.role === "user" && entry.messageRowId) return entry.messageRowId < firstCurrentId;
      if (entry.role === "user" && currentUsers > 0) {
        currentUsers -= 1;
        return false;
      }
      return true;
    }).reverse();
    if (previous.length) {
      blocks.push(
        "Conversation history:",
        previous
          .map((entry) => `${entry.role === "assistant" ? "Assistant" : "User"}: ${entry.content}`)
          .join("\n"),
      );
    }
  }
  if (knowledge) {
    blocks.push(
      "Knowledge:",
      knowledge,
    );
  }
  if (background.length) {
    blocks.push(
      background.map((entry) => {
        const line = groupMessageText({
          senderId: entry.sender_id || entry.message?.senderId,
          senderName: entry.sender_name || entry.message?.senderName,
        }, entry.text);
        const metadata = requesterMediaBlock(entry.message, access === "owner");
        const id = nonEmpty(entry.message_id || entry.message?.messageId);
        return metadata ? `${id ? `[message_id=${id}] ` : ""}${line}\n${metadata}` : line;
      }).join("\n"),
    );
  }
  if (priorMedia.length) {
    blocks.push(
      "Earlier media:",
      priorMedia
        .map((entry) => mediaContextLine(entry, access === "owner"))
        .join("\n"),
    );
  }
  if (!sessionId && supportHistory.length) {
    blocks.push(
      "Support history:",
      JSON.stringify(supportHistory),
    );
  }
  blocks.push(current);
  blocks.push(...fileMetadata(files));
  if (images.length) {
    blocks.push(
      "Images:",
      JSON.stringify(images.map((image, index) => ({
        image: index + 1,
        messageId: image.messageId,
      }))),
    );
  }
  if (media) {
    blocks.push(
      "Message metadata:",
      media,
    );
  }
  return blocks.join("\n\n");
}

export function createCodexProvider(config, options = {}) {
  const knowledgeEnabledFor = typeof options.knowledgeEnabled === "function"
    ? (message) => options.knowledgeEnabled(message) !== false
    : () => options.knowledgeEnabled !== false;
  const searchKnowledge =
    typeof options.searchKnowledge === "function"
      ? (query, context) => (knowledgeEnabledFor(context?.message) ? options.searchKnowledge(query, context) : Promise.resolve([]))
      : async () => [];
  const runner =
    typeof options.runCodex === "function"
      ? options.runCodex
      : runCodexAppServer;
  const accessForMessage =
    typeof options.requesterAccess === "function"
      ? options.requesterAccess
      : () => "public";
  const readAgentPolicy =
    typeof options.readAgentPolicy === "function"
      ? options.readAgentPolicy
      : async () => "";
  const activeRuns = new Map();
  const supportInstructionsForMessage = options.supportInstructionsForMessage || (() => "");
  const messageAccess = (message) => {
    const access = accessForMessage(message);
    if (access === "support" && supportInstructionsForMessage(message)) return "support";
    return access === "owner" ? "owner" : "public";
  };
  return {
    supportsMediaSteering: true,
    async reply({
      caseId,
      conversationTitle = "",
      codexSessionId,
      message,
      history,
      conversationContext = [],
      mediaContext = [],
      supportHistory = [],
      currentMessageCount,
      currentMessageRowIds,
      currentGroupMessages,
      followupMessages,
      desktopSessionId = "",
      signal,
      onItem,
      onRuntime,
      runtimeOverrides = {},
      chatModel,
      chatSystemPrompt,
    }) {
      const routedConfig = assistantConfigForMessage(config, message, { mode: "codex", model: chatModel });
      const effectiveConfig = {
        ...routedConfig,
        workingDirectory:
          nonEmpty(runtimeOverrides.workingDirectory) || routedConfig.workingDirectory,
        systemPrompt: chatSystemPrompt ?? routedConfig.systemPrompt,
        codexModel:
          nonEmpty(runtimeOverrides.model) || routedConfig.codexModel,
        reasoningEffort:
          nonEmpty(runtimeOverrides.reasoningEffort) ||
          routedConfig.reasoningEffort,
      };
      const runtime = codexRuntimeStatus(effectiveConfig);
      if (!runtime.binaryReady) {
        throw new Error(`Codex executable is unavailable: ${runtime.binary}`);
      }
      const access = messageAccess(message);
      const supportInstructions = access === "support" ? supportInstructionsForMessage(message) : "";
      const images = modelImages(message, [...mediaContext, ...conversationContext]);
      const files = modelFiles(message, mediaContext);
      const retainedSupportHistory = access === "support" ? supportHistory : [];
      const currentSearchText = nonEmpty(message.text);
      // Short follow-ups and attachment placeholders rarely name the API again.
      const query = retainedSupportHistory.length && currentSearchText.length < 120
        ? [currentSearchText, ...retainedSupportHistory.slice(-3).reverse()
            .map(({ text, reply }) => [text.slice(0, 120), reply?.slice(0, 180)].filter(Boolean).join("\n"))]
            .join("\n").slice(0, 500)
        : message.text;
      const knowledge = knowledgeText(await searchKnowledge(query, { access, message }));
      const policyDocument = await readAgentPolicy(message);
      let mediaSkill;
      if (policyDocument?.path) {
        const prompts = assistantPrompts(effectiveConfig.prompts);
        const sections = [prompts.delivery, prompts.files, prompts.audio].filter(Boolean);
        const file = path.join(path.dirname(policyDocument.path), "skills", "webot-media", "SKILL.md");
        const content = `---\nname: webot-media\ndescription: ${MEDIA_SKILL_DESCRIPTION}\n---\n\n# Webot media\n\n${sections.join("\n\n")}\n`;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) {
          fs.writeFileSync(file, content, { mode: 0o600 });
        }
        mediaSkill = sections.length
          ? `Available skill: [webot-media](${file}) — ${MEDIA_SKILL_DESCRIPTION}` : "";
      }
      const knowledgeOn = knowledgeEnabledFor(message);
      const policyFor = (scope) => turnContext(
        effectiveConfig,
        typeof policyDocument === "string" ? policyDocument : policyDocument?.content,
        scope,
        knowledgeOn,
        mediaSkill,
      );
      let resolveReady;
      const token = {};
      const ready = new Promise((resolve) => {
        resolveReady = resolve;
      });
      const active = {
        token, ready, handle: null,
        access, files, supportInstructions,
        message, policyFor,
      };
      activeRuns.set(caseId, active);
      let result;
      const readIds = new Set();
      const convertedIds = new Set();
      const conversionArtifacts = [];
      const fileReads = [];
      const knowledgeQueries = new Set();
      const knowledgeReads = [];
      const readUsage = {};
      let readRequestCount = 0;
      let readCost = 0;
      let readCostKnown = true;
      let remainingCharacters = MAX_FILE_CONTEXT_CHARACTERS;
      let sessionId = nonEmpty(codexSessionId);
      let continuation = "";
      const promptOptions = {
        message, history, conversationContext, mediaContext,
        supportHistory: retainedSupportHistory,
        currentMessageCount, currentMessageRowIds, currentGroupMessages, sessionId, knowledge, access, images, files,
      };
      let initialPrompt = promptFor(promptOptions);
      let archivedSessionId = "";
      try {
        for (;;) {
          if (signal?.aborted) throw new Error("Codex worker stopped");
          try {
            result = await runner(effectiveConfig, {
              sessionId,
              desktopFollowup: sessionId && !continuation && desktopSessionId
                ? {
                    sessionId: desktopSessionId,
                    text: (followupMessages || [
                      ...conversationContext.map((entry) => ({ ...entry.message, text: entry.text })),
                      ...currentGroupMessages,
                    ]).map((entry) => groupMessageText(entry)).join("\n"),
                    images,
                    clientMessageId: String(currentMessageRowIds?.at(-1) || ""),
                  }
                : undefined,
              title: nonEmpty(conversationTitle) || nonEmpty(message.chatName) ||
                (message.chatType === "private" ? nonEmpty(message.senderName) : "") ||
                nonEmpty(message.chatId),
              images: fileReads.length ? [] : images,
              instancePolicy: policyFor(active),
              prompt: continuation || initialPrompt,
              signal,
              onItem: onItem ? (item) => {
                const parsedItem = parseAssistantResult(item?.text);
                if (!parsedItem.fileReadRequests && !parsedItem.audioConversionRequests && !parsedItem.fileProcessingRequests && !parsedItem.knowledgeSearchRequest) {
                  return onItem({ ...item, text: redactFilePaths(item?.text, files) });
                }
              } : undefined,
              onActiveTurn(handle) {
                active.handle = handle;
                resolveReady(handle);
                onRuntime?.({ ...runtime.effective, sessionId: handle.threadId, archivedSessionId });
                archivedSessionId = "";
              },
            });
          } catch (error) {
            if (continuation || !sessionId || error.code !== "WEBOT_CODEX_SESSION_ARCHIVED") throw error;
            archivedSessionId = sessionId;
            sessionId = "";
            initialPrompt = promptFor({ ...promptOptions, sessionId: "" });
            continue;
          }
          active.handle = null;
          // A completed turn can arrive before an in-flight steering RPC's ack.
          await active.pendingSteer?.catch(() => {});
          if (result?.desktopFollowup) return result;
          const parsed = typeof result === "string"
            ? parseAssistantResult(result)
            : result?.fileReadRequests || result?.audioConversionRequests || result?.fileProcessingRequests || result?.knowledgeSearchRequest
              ? result : parseAssistantResult(result?.text);
          const processing = parsed.fileProcessingRequests;
          const converting = Boolean(parsed.audioConversionRequests || processing);
          const requestedIds = processing ? processing.map((item) => item.id) : parsed.audioConversionRequests || parsed.fileReadRequests;
          if (!requestedIds && !parsed.knowledgeSearchRequest) break;
          if (parsed.knowledgeSearchRequest) {
            const query = parsed.knowledgeSearchRequest;
            if (knowledgeQueries.size >= MAX_KNOWLEDGE_SEARCHES || knowledgeQueries.has(query)) {
              throw new Error("knowledge search request exceeds this turn's budget");
            }
            knowledgeQueries.add(query);
            const notes = await searchKnowledge(query, { access: active.access, message: active.message });
            const excerpt = [
              `Query: ${JSON.stringify(query)}`,
              knowledgeText(notes) || "No matching approved knowledge was found.",
            ].join("\n\n");
            knowledgeReads.push(excerpt);
            sessionId = nonEmpty(result?.sessionId) || sessionId;
            continuation = [
              sessionId ? "" : initialPrompt,
              "Knowledge search results:",
              sessionId ? excerpt : knowledgeReads.join("\n\n"),
              !sessionId && fileReads.length ? JSON.stringify(fileReads) : "",
            ].filter(Boolean).join("\n\n");
          } else {
            const usedIds = converting ? convertedIds : readIds;
            if (
              !files.length || usedIds.size + requestedIds.length > MAX_MODEL_FILES ||
              requestedIds.some((id) => usedIds.has(id))
            ) {
              throw new Error("attachment read request exceeds this turn's scope or budget");
            }
            if (signal?.aborted) throw new Error("Codex worker stopped");
            let previews;
            if (converting) {
              const converted = processing
                ? await (options.processModelFiles || processModelFiles)(files, processing, { message: active.message, signal })
                : await (options.convertModelFiles || convertModelFiles)(files, requestedIds, { message: active.message, signal });
              previews = converted.results;
              conversionArtifacts.push(...converted.artifacts);
            } else {
              previews = await readModelFiles(files, requestedIds, { remainingCharacters });
            }
            for (const preview of previews) {
              usedIds.add(preview.id);
              remainingCharacters -= preview.text?.length || 0;
              fileReads.push(preview);
            }
            sessionId = nonEmpty(result?.sessionId) || sessionId;
            continuation = [
              sessionId ? "" : initialPrompt,
              "File results:",
              JSON.stringify(sessionId ? previews : fileReads),
              !sessionId ? knowledgeReads.join("\n\n") : "",
              "Remaining file references (metadata only):",
              JSON.stringify(files.filter((file) => !readIds.has(file.id))),
            ].filter(Boolean).join("\n\n");
          }
          for (const [key, value] of Object.entries(result?.usage || {})) {
            if (Number.isFinite(value)) readUsage[key] = (readUsage[key] || 0) + value;
          }
          readRequestCount += Number(result?.requestCount || 0);
          if (Number.isFinite(result?.estimatedCostUsd)) readCost += result.estimatedCostUsd;
          else readCostKnown = false;
        }
      } finally {
        resolveReady(null);
        if (activeRuns.get(caseId)?.token === token) activeRuns.delete(caseId);
      }
      const assistant = parseAssistantResult(typeof result === "string" ? result : result?.text);
      assistant.text = redactFilePaths(assistant.text, files);
      if (typeof result === "string") return {
        ...assistant, artifacts: [...assistant.artifacts, ...conversionArtifacts],
      };
      if ((fileReads.length || knowledgeQueries.size) && typeof result === "object") {
        const usage = { ...result.usage };
        for (const [key, value] of Object.entries(readUsage)) {
          usage[key] = (usage[key] || 0) + value;
        }
        result = {
          ...result,
          usage,
          requestCount: Number(result.requestCount || 0) + readRequestCount,
          estimatedCostUsd: readCostKnown && Number.isFinite(result.estimatedCostUsd)
            ? result.estimatedCostUsd + readCost : null,
        };
      }
      return {
        ...result,
        ...assistant,
        model: nonEmpty(result?.model) || runtime.effective.model,
        effort: nonEmpty(result?.effort) || runtime.effective.reasoningEffort,
        artifacts: [...(result?.artifacts?.length
          ? artifactList(result.artifacts)
          : assistant.artifacts), ...conversionArtifacts],
      };
    },
    async steerDesktop({ caseId, sessionId, message, conversationContext = [] }) {
      const shouldSubmit = () => !activeRuns.get(caseId)?.handle;
      if (!shouldSubmit()) return null;
      return followupDesktopTurn(config, {
        sessionId,
        text: [...conversationContext.map((entry) => groupMessageText(entry.message, entry.text)),
          groupMessageText(message)].join("\n"),
        images: modelImages(message, conversationContext),
        clientMessageId: `wechat:${message.sourceId}:${message.messageId}`,
      }, shouldSubmit);
    },
    async steer({ caseId, text, message, messageId = "", conversationContext = [] }) {
      const active = activeRuns.get(caseId);
      if (!active) return { accepted: false, reason: "not-active" };
      const access = message ? messageAccess(message) : active.access;
      const upgrading = access === "owner" && active.access !== "owner";
      const supportInstructions = access === "support" ? active.supportInstructions : "";
      if (message && (
        (access !== active.access && !upgrading) ||
        (access === "support" && supportInstructionsForMessage(message) !== active.supportInstructions) ||
        message.transport !== active.message.transport ||
        message.sourceId !== active.message.sourceId ||
        message.chatId !== active.message.chatId
      )) return { accepted: false, reason: "requester-scope-changed" };
      const handle = active.handle || await active.ready;
      if (!handle || activeRuns.get(caseId)?.token !== active.token) {
        return { accepted: false, reason: "turn-ended" };
      }
      const images = modelImages(message, conversationContext);
      const files = modelFiles(message, [], active.files);
      if (modelFiles(message).some((file) =>
        !files.some((existing) => existing.localPath === file.localPath)
      )) return { accepted: false, reason: "attachment-limit" };
      const additions = files.slice(active.files.length);
      active.files.push(...additions);
      try {
        let current = nonEmpty(text);
        const quoteSuffix = message?.reference?.text ? `\n引用：${message.reference.text}` : "";
        if (quoteSuffix && current.endsWith(quoteSuffix)) current = current.slice(0, -quoteSuffix.length);
        const media = requesterMediaBlock(message, access === "owner");
        const currentInContext = message?.chatType === "group" && conversationContext.some((entry) => entry.message_id === message.messageId);
        const input = currentInContext ? [] : [requesterMessageText(message, current, access)];
        if (conversationContext.length) {
          input.unshift(...conversationContext
            .filter((entry) => !message?.reference?.messageId || entry.message_id !== message.reference.messageId)
            .map((entry) => groupMessageText(entry.message, entry.message_id === message?.messageId ? current : entry.text)));
        }
        if (media) input.push("Message metadata:", media);
        input.push(...fileMetadata(additions));
        const senderChanged = message && message.senderId !== active.message.senderId;
        active.pendingSteer = handle.steer(
          input.join("\n\n"), messageId, images,
          (upgrading || senderChanged || additions.length)
            ? active.policyFor({ access, message: message || active.message, supportInstructions, files: active.files }) : undefined,
        ).then((result) => {
          if (result?.accepted && message) {
            active.access = access;
            active.message = message;
            active.supportInstructions = supportInstructions;
          }
          return result;
        });
        const result = await active.pendingSteer;
        if (!result?.accepted) active.files.splice(files.length - additions.length);
        return result;
      } catch (error) {
        active.files.splice(files.length - additions.length);
        return {
          accepted: false,
          reason: "steer-rejected",
          error: error.message,
        };
      }
    },
  };
}
