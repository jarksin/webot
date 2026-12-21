import { randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { MAX_MODEL_IMAGES } from "./inbound-images.js";
import { markHydratedFile, MAX_MODEL_FILES } from "./inbound-files.js";
import { effectiveRuntime } from "./control-commands.js";
import { assistantConfigForMessage } from "./assistant-routing.js";
import { CaseManager } from "./case-manager.js";
import { ChatWorkspace, chatError } from "./chat.js";
import { CaseStore } from "./case-store.js";
import {
  directoryContactCursor,
  directoryContactIds,
  directoryEntriesFromContacts,
  isDirectoryContactId,
} from "./contact-directory.js";
import { loadConfig } from "./config.js";
import { configuredPadMentionDisplayName } from "./ingress-sources.js";
import { KnowledgeBaseCloud } from "./kb-cloud.js";
import { probeOptSource } from "./opt-status.js";
import { syncQwDirectory } from "./qw-directory.js";
import { PadSenderClassifier } from "./pad-sender-classifier.js";
import { handlePadAutoAction } from "./pad-auto-actions.js";
import { createProvider } from "./providers.js";
import { codexRuntimeStatus } from "./codex-provider.js";
import { channelEnabled, WebotRuntime } from "./runtime.js";
import { SessionStore } from "./session-store.js";
import { serializeConfig } from "./settings-store.js";
import { publicTrialSettings, testTrialBackend, trialProviderConfig, trialSettingsPatch } from "./portal-trial.js";
import { requesterAccess } from "./security.js";
import { createSourceActivator } from "./source-activation.js";
import { telegramGroupIngressDecision } from "./telegram-sources.js";
import { TelegramLogin } from "./telegram-login.js";
import { WorkspacePolicy } from "./workspace-policy.js";
import { groupPolicyForMessage } from "./group-policy.js";
import { HookTransport } from "./transports/hook.js";
import {
  PadTransport,
  PadWebSocketClient,
} from "./transports/pad.js";
import {
  TelegramBridgeClient,
  TelegramTransport,
} from "./transports/telegram.js";
import { WEBOT_VERSION } from "./version.js";
import { XianyuTransport } from "./transports/xianyu.js";

const DIRECTORY_DETAIL_BATCH_SIZE = 20;
// A cold gateway contact page also resolves names and can take tens of seconds.
const DIRECTORY_REQUEST_TIMEOUT_MS = 180_000;
const PAD_BUSINESS_REQUEST_GAP_MS = 10_000;
const PAD_DIRECTORY_REQUEST_GAP_MS = 1_500;
const DIRECTORY_MAX_LIST_PAGES = 20;

function validChatToken(expected, provided) {
  if (typeof expected !== "string" || expected.length < 32 || typeof provided !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function canonicalValue(value) {
  if (value instanceof Set) {
    return [...value].map(canonicalValue).sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function telegramPrefixes(config, source) {
  return [
    ...(source.triggerKeywords.size ? source.triggerKeywords : config.policy.groupTriggers),
    ...(source.botNames.size ? source.botNames : config.identity.botNames),
  ];
}

function connectorSignature(config) {
  return JSON.stringify(canonicalValue({
    channels: config.channels,
    dataDir: config.dataDir,
    stateDir: config.stateDir,
    assistantWorkingDirectory: config.assistant.workingDirectory,
    pad: {
      requireWriteConfirmation: config.pad?.requireWriteConfirmation,
      sources: (config.pad?.sources || []).map((source) => ({
        id: source.id,
        selfId: source.selfId,
        enabled: source.enabled,
        wsUrl: source.wsUrl,
        apiUrl: source.apiUrl,
        accessToken: source.accessToken,
        accessTokenEnv: source.accessTokenEnv,
        accessTokenFile: source.accessTokenFile,
      })),
    },
    telegram: config.telegram.sources.map((source) => ({
      id: source.id, enabled: source.enabled, verifiedId: source.verifiedId,
      pythonBin: source.pythonBin, bridgeScript: source.bridgeScript,
      apiId: source.apiId, apiHash: source.apiHash, sessionPath: source.sessionPath,
      listenSelf: source.listenSelf, prefixes: telegramPrefixes(config, source),
    })),
    xianyu: config.xianyu,
  }));
}

export class WebotApplication {
  constructor({
    env = process.env,
    settingsStore,
    logger = console,
    fetchImpl = globalThis.fetch,
    launchdReload,
  }) {
    this.env = env;
    this.settingsStore = settingsStore;
    this.logger = logger;
    this.config = null;
    this.runtime = null;
    this.knowledgeBase = null;
    this.padClients = [];
    this.telegramClients = [];
    this.padStatuses = new Map();
    this.padIngressCounts = new Map();
    this.telegramIngressCounts = new Map();
    this.xianyuIngress = new Map();
    this.padSenderClassifier = null;
    this.transports = null;
    this.padMediaRequestTails = new Map();
    this.padMediaLastRequestAt = new Map();
    this.padAutomaticReplies = 0;
    this.caseStore = null;
    this.caseManager = null;
    this.workspacePolicy = null;
    this.connectorsStarted = false;
    this.pendingSettings = null;
    this.settingsApplying = false;
    this.settingsApplyTimer = null;
    this.startedAt = Date.now();
    this.restartResult = null;
    this.restartOperation = null;
    this.sourceActivator = createSourceActivator({
      env,
      fetchImpl,
      launchdReload,
      ready: () => !this.pendingSettings && !this.settingsApplying,
      idle: () => !this.padAutomaticReplies && this.caseManager?.idle() === true,
      reserveIdle: () => !this.padAutomaticReplies && this.caseManager?.reserveIdle(),
      onDeferredResult: (context, result, error) => {
        if (context.console) {
          this.restartResult = error
            ? {
                requested: false,
                failed: !error.activationUncertain,
                uncertain: Boolean(error.activationUncertain),
                message: `重载未完成：${error.message}`,
              }
            : { ...result, message: "已提交空闲重载请求，等待版本验证。" };
          return;
        }
        const detail = this.caseStore.detail(context.caseId);
        const message = error
          ? `Webot 延后激活失败：${error.message}`
          : result?.requested
            ? `已提交 Webot v${result.version} 延后受控激活请求`
            : "Webot 运行版本已更新，无需再次激活";
        this.caseStore.addProgress(
          context.caseId,
          detail?.run_count || 0,
          message,
          error ? "warn" : "info",
        );
      },
    });
    this.fetch = fetchImpl;
    this.chats = new ChatWorkspace(this);
    this.telegramLogin = new TelegramLogin(this);
  }

  connectedRestartSource() {
    return this.status().padSources.find(
      (source) => source.enabled && source.websocket?.connected === true,
    );
  }

  async requestRestart({ stopRunning = false } = {}) {
    if (this.restartOperation) return this.restartOperation;
    if (this.restartResult?.failed) this.restartResult = null;
    if (stopRunning && this.restartResult?.stopRunning === false &&
        (this.restartResult.requested || this.restartResult.pending)) {
      this.restartResult = null;
    }
    if (this.restartResult) return this.restartResult;
    if (this.env.WEBOT_RUNTIME_MODE !== "source") {
      throw new Error("当前运行模式不支持源码重载");
    }
    const source = this.connectedRestartSource() ||
      this.config.pad.sources.find((item) => item.enabled);
    this.restartOperation = (async () => {
      try {
        const result = await this.sourceActivator.restartFromConsole({
          sourceId: source?.id, stopRunning,
        });
        this.restartResult = {
          ...result,
          stopRunning,
          message: stopRunning
            ? "手动重启已受理，正在停止运行任务，随后重启；排队消息会保留。"
            : result.pending ? "正在等待任务空闲，随后加载本地提交。" : "已提交重启请求，等待验证本地版本。",
        };
        return this.restartResult;
      } catch (error) {
        this.restartResult = {
          requested: false,
          failed: !error.activationUncertain,
          uncertain: Boolean(error.activationUncertain),
          stopRunning,
          message: error.activationUncertain
            ? "重启结果未确认，请检查外部重载服务，勿重复提交。"
            : `重启未提交：${error.message}`,
        };
        this.logger.warn("Webot restart submission failed", { error: this.restartResult.message });
        if (!error.activationUncertain) throw error;
        // A lost acknowledgement must not trigger a duplicate restart.
        return this.restartResult;
      } finally {
        this.restartOperation = null;
      }
    })();
    return this.restartOperation;
  }

  async initialize() {
    const settings = await this.settingsStore.load();
    await this.applySettings(settings);
  }

  padSourceFor(config, sourceId) {
    if (!sourceId) return null;
    return config?.pad?.sources?.find((source) => source.id === sourceId) || null;
  }

  knowledgeConfigFor(config, message) {
    const base = config.knowledgeBase;
    const transport = message?.transport || "pad";
    const override = config[transport]?.sources?.find((source) => source.id === message?.sourceId)?.knowledgeBase;
    if (!override || !Object.keys(override).length) return base;
    const enabled = override.enabled === undefined || override.enabled === null
      ? base.enabled
      : Boolean(override.enabled);
    const localDir = override.localDir ? path.resolve(override.localDir) : base.localDir;
    return {
      ...base,
      enabled,
      localDir,
      maxNotes: override.maxNotes ?? base.maxNotes,
      maxCharsPerNote: override.maxCharsPerNote ?? base.maxCharsPerNote,
      requireApproved: override.requireApproved === undefined || override.requireApproved === null
        ? base.requireApproved
        : Boolean(override.requireApproved),
    };
  }

  async searchKnowledgeForMessage(config, query, context = {}) {
    const effective = this.knowledgeConfigFor(config, context.message);
    if (!effective.enabled) return [];
    const sameDir = path.resolve(effective.localDir) === path.resolve(this.knowledgeBase.config.localDir);
    if (
      sameDir &&
      this.knowledgeBase.config.enabled &&
      this.knowledgeBase.state.ready &&
      effective.maxNotes === this.knowledgeBase.config.maxNotes &&
      effective.maxCharsPerNote === this.knowledgeBase.config.maxCharsPerNote &&
      effective.requireApproved === this.knowledgeBase.config.requireApproved
    ) {
      return this.knowledgeBase.search(query, context);
    }
    const scoped = new KnowledgeBaseCloud(effective, this.logger, this.fetch);
    await scoped.refreshLocalState().catch(() => {});
    if (sameDir && this.knowledgeBase.state.productVersion) {
      scoped.state.productVersion = this.knowledgeBase.state.productVersion;
    }
    return scoped.search(query, context);
  }

  providerFor(config, { publicOnly = false } = {}) {
    const accessForMessage = (message) =>
      publicOnly || this.portalBindingForAccount({ transport: message?.transport, id: message?.sourceId })
        ? "public" : requesterAccess(
        message,
        config.policy.ownerSenderIds,
        config,
      );
    return {
      accessForMessage,
      provider: this.chatProvider(config, {
        requesterAccess: accessForMessage,
        supportInstructionsForMessage: (message) =>
          groupPolicyForMessage(config, message)?.supportInstructions || "",
        knowledgeEnabled: (message) => this.knowledgeConfigFor(config, message).enabled,
        searchKnowledge: (query, context) =>
          this.searchKnowledgeForMessage(config, query, context),
        readAgentPolicy: (message) => this.workspacePolicy.readEffective(message?.sourceId, message?.transport),
      }),
    };
  }

  dynamicPortalBindings() {
    if (!this.caseStore) return [];
    try {
      const parsed = JSON.parse(this.caseStore.runtimeSetting("portal_dynamic_bindings", "[]"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  portalBindings() {
    let staticList = [];
    try {
      const parsed = JSON.parse(this.env.WEBOT_PORTAL_BINDINGS || "[]");
      staticList = Array.isArray(parsed) ? parsed : [];
    } catch {
      staticList = [];
    }
    const merged = new Map();
    for (const item of staticList) {
      if (item?.instanceId) merged.set(item.instanceId, item);
    }
    for (const item of this.dynamicPortalBindings()) {
      if (item?.instanceId) merged.set(item.instanceId, item);
    }
    return [...merged.values()];
  }

  accountKnowledgeDir(sourceId, transport = "pad") {
    const id = String(sourceId || "").trim();
    if (id === "." || id === ".." || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(`invalid source id for knowledge base: ${id || "<empty>"}`);
    }
    return path.join(this.config.dataDir, "kb", transport === "telegram" ? "telegram-accounts" : "accounts", id);
  }

  accountKnowledgeBase(sourceId, transport = "pad") {
    const source = this.config[transport].sources.find((item) => item.id === sourceId);
    const localDir = source?.knowledgeBase?.localDir
      ? path.resolve(source.knowledgeBase.localDir)
      : this.accountKnowledgeDir(sourceId, transport);
    return new KnowledgeBaseCloud(
      {
        ...this.config.knowledgeBase,
        enabled: true,
        localDir,
        requireApproved: false,
      },
      this.logger,
      this.fetch,
    );
  }

  async upsertPortalBinding(input = {}) {
    const instanceId = String(input.instanceId || "").trim();
    const selfId = String(input.selfId || "").trim();
    const product = String(input.product || "").trim();
    const displayName = String(input.displayName || "").trim() || selfId;
    const apiUrl = String(input.apiUrl || "").trim().replace(/\/+$/, "");
    const wsUrl = String(input.wsUrl || "").trim();
    const accessToken = String(input.accessToken || "").trim();
    const token = String(input.token || "").trim();
    if (
      !instanceId ||
      !selfId ||
      !["personal", "wecom"].includes(product) ||
      !apiUrl ||
      !wsUrl ||
      !accessToken ||
      token.length < 32
    ) {
      throw new Error("Portal 绑定参数无效");
    }
    const bindings = this.portalBindings();
    const existingBinding = bindings.find((item) => item.instanceId === instanceId);
    const current = this.settingsStore.current();
    const existingSources = Array.isArray(current.pad?.sources) ? [...current.pad.sources] : [];
    // An active legacy binding is authoritative. Disabled instances retain their
    // owner on the source itself. A matching WeChat ID alone never proves ownership.
    const prior = existingBinding
      ? existingSources.find((item) => item.id === existingBinding.sourceId)
      : existingSources.find((item) => item.portalInstanceId === instanceId);
    const sourceId = prior?.id || existingBinding?.sourceId || `portal-${randomUUID()}`;
    if ((prior?.portalInstanceId && prior.portalInstanceId !== instanceId) ||
        bindings.some((item) => item.sourceId === sourceId && item.instanceId !== instanceId)) {
      throw new Error("Portal 消息源已绑定其他实例");
    }
    const defaultKbDir = this.accountKnowledgeDir(sourceId);
    const baseSource = prior || {
      id: sourceId,
      displayName,
      selfId,
      enabled: true,
      apiUrl,
      wsUrl,
      accessToken,
      ignoreAllowlist: true,
      groupMentionAnywhere: true,
      keywordOnly: false,
      allowlistOnly: false,
      allowSelf: false,
      allowedSenderIds: [],
      allowedChatIds: [],
      blockedSenderIds: [],
      blockedChatIds: [],
      triggerKeywords: ["webot"],
      botNames: [displayName, "Webot"],
      knowledgeBase: {
        enabled: true,
        localDir: defaultKbDir,
        requireApproved: false,
      },
    };
    const nextSource = {
      ...baseSource,
      id: sourceId,
      portalInstanceId: instanceId,
      protocol: product === "wecom" ? "qw_pad" : "gw",
      displayName,
      selfId,
      enabled: true,
      apiUrl,
      wsUrl,
      accessToken,
      accessTokenFile: "",
      knowledgeBase: {
        enabled: true,
        localDir: defaultKbDir,
        requireApproved: false,
        ...(baseSource.knowledgeBase || {}),
      },
    };
    const nextSources = prior
      ? existingSources.map((item) => (item.id === sourceId ? nextSource : item))
      : [...existingSources, nextSource];
    const channels = [...new Set([...(current.channels || [...this.config.channels]), "pad"])];
    const nextDynamic = this.dynamicPortalBindings().filter((item) => item.instanceId !== instanceId);
    nextDynamic.push({
      instanceId,
      sourceId,
      selfId,
      product,
      token,
      ...(input.trialLimit != null ? { trialLimit: Number(input.trialLimit) } : {}),
    });
    await this.savePortalSources(nextDynamic, { channels, pad: { ...current.pad, sources: nextSources } });
    if (input.userId) this.chats.savePortalProfile({ instanceId, selfId, product }, input.userId, input.nickname);
    return { instanceId, sourceId, selfId, product, enabled: true };
  }

  async savePortalSources(bindings, settings) {
    const previous = this.caseStore.runtimeSetting("portal_dynamic_bindings", "[]");
    this.caseStore.setRuntimeSetting("portal_dynamic_bindings", JSON.stringify(bindings));
    try {
      await this.updateSettings(settings);
    } catch (error) {
      this.caseStore.setRuntimeSetting("portal_dynamic_bindings", previous);
      throw error;
    }
  }

  async removePortalBinding(instanceId) {
    const id = String(instanceId || "").trim();
    if (!id) throw new Error("missing instanceId");
    const bindings = this.portalBindings();
    const existing = bindings.find((item) => item.instanceId === id);
    const nextDynamic = this.dynamicPortalBindings().filter((item) => item.instanceId !== id);
    const current = this.settingsStore.current();
    const sources = current.pad?.sources || [];
    const target = sources.find((source) => source.id === existing?.sourceId);
    if (target && (!target.portalInstanceId || target.portalInstanceId === id) &&
        !bindings.some((item) => item.instanceId !== id && item.sourceId === target.id)) {
      await this.savePortalSources(nextDynamic, {
        pad: {
          ...current.pad,
          sources: sources.map((source) =>
            source === target ? { ...source, portalInstanceId: id, enabled: false } : source,
          ),
        },
      });
    } else {
      this.caseStore.setRuntimeSetting("portal_dynamic_bindings", JSON.stringify(nextDynamic));
    }
    return { instanceId: id, removed: true };
  }

  portalBindingForAccount(account) {
    if (!account || account.transport !== "pad") return null;
    return this.portalBindings().find((item) =>
      item.sourceId === account.id &&
      (!account.selfId || String(item.selfId || "").toLowerCase() === account.selfId.toLowerCase()),
    ) || null;
  }

  chatProvider(config, options) {
    const settings = config.assistant;
    const defaultProvider = createProvider(settings, options);
    const codex = settings.mode === "codex" ? defaultProvider :
      createProvider({ ...settings, mode: "codex" }, options);
    return {
      ...codex,
      reply: async (request) => {
        const account = this.chats.account(request.message.transport, request.message.sourceId);
        const binding = account ? this.portalBindingForAccount(account) : null;
        const chat = this.chats.forMessage(request.message);
        const mode = chat.mode || settings.mode;
        if (binding && !["antigravity", "openai-compatible"].includes(mode)) {
          throw new Error("Portal 客服仅支持平台试用后端或用户自有 API Key");
        }
        const isPortalTrial = Boolean(binding && mode === "antigravity");
        if (isPortalTrial) {
          const trial = this.chats.trialStatus(account, binding);
          if (trial.exhausted) {
            throw new Error(trial.rechargeHint);
          }
        }
        const lastMode = this.caseStore.runtimeSetting(`chat_provider:${request.caseId}`, "codex");
        const workingDirectory = chat.workingDirectory
          ? path.resolve(chat.workingDirectory)
          : settings.workingDirectory;
        const variant = {
          ...settings,
          mode,
          workingDirectory,
          systemPrompt: chat.systemPrompt ?? settings.systemPrompt,
          ...(binding ? { platformSystemPrompt: config.portal.systemPrompt } : {}),
        };
        let providerOptions = options;
        if (binding) {
          const { nickname } = this.chats.portalProfile(binding);
          const variables = {
            "「账号昵称」": `「${nickname || account.name}」`,
            "{{firstReply}}": String(!this.caseStore.hasSentReply(request.caseId)),
          };
          const render = (text) => text.replace(/「账号昵称」|\{\{firstReply\}\}/g, (key) => variables[key]);
          variant.systemPrompt = render(variant.systemPrompt || "");
          providerOptions = {
            ...options,
            requesterAccess: () => "public",
            readAgentPolicy: async () => render((await this.workspacePolicy.readEffective(account.id)).content),
          };
        }
        if (mode === "openai-compatible") {
          if (binding) variant.llmApiKey = "";
          if (chat.model) variant.llmModel = chat.model;
          if (chat.llmBaseUrl) variant.llmBaseUrl = chat.llmBaseUrl;
          if (chat.llmApiKey) variant.llmApiKey = chat.llmApiKey;
        }
        if (mode === "antigravity") {
          variant.agyModel = chat.model || (isPortalTrial ? config.portal?.trialModel || settings.agyModel : settings.agyModel);
        }
        if (isPortalTrial) Object.assign(variant, trialProviderConfig(config));
        const hasOverrides = Boolean(
          chat.model || chat.llmBaseUrl || chat.llmApiKey || chat.systemPrompt !== undefined ||
          workingDirectory !== settings.workingDirectory || isPortalTrial,
        );
        const provider = mode === "codex" ? codex :
          !binding && mode === settings.mode && !hasOverrides
            ? defaultProvider : createProvider(variant, providerOptions);
        const result = await provider.reply(mode === "codex" ? {
          ...request,
          codexSessionId: lastMode === "codex" ? request.codexSessionId : "",
          chatModel: chat.model,
          chatSystemPrompt: chat.systemPrompt,
          runtimeOverrides: {
            ...(workingDirectory !== settings.workingDirectory ? { workingDirectory } : {}),
            ...Object.fromEntries(
              Object.entries(request.runtimeOverrides || {}).filter(([, value]) => value),
            ),
          },
        } : request);
        if (!request.signal?.aborted) {
          if (request.caseId) {
            this.caseStore.setRuntimeSetting(`chat_provider:${request.caseId}`, mode);
          }
          if (isPortalTrial && account) {
            this.caseStore.incrementChatTrialUsed(account);
          }
        }
        return variant.mode === "openai-compatible" && typeof result === "string"
          ? { text: result, model: variant.llmModel } : result;
      },
    };
  }

  async portalTrialBackend(operation, input = {}) {
    if (operation === "read") return { settings: publicTrialSettings(this.config) };
    if (!["save", "test"].includes(operation)) throw chatError(400, "未知试用后端操作");
    const portal = trialSettingsPatch(input, this.config.portal);
    if (operation === "test") {
      try {
        return { test: await testTrialBackend({ ...this.config, portal }) };
      } catch (error) {
        throw chatError(error.statusCode === 429 ? 429 : 502, error.message || "试用后端测试失败");
      }
    }
    const result = await this.updateSettings({ portal });
    return { settings: publicTrialSettings(this.config), apply: result.apply };
  }

  portalChatAccount(instanceId, token, selfId, product) {
    const bindings = this.portalBindings();
    const binding = bindings.find((item) => item.instanceId === instanceId);
    if (!binding || !validChatToken(binding.token, token)) throw chatError(403, "Webot 绑定无效");
    const account = this.chats.account("pad", binding.sourceId);
    const source = this.config.pad.sources.find((item) => item.id === binding.sourceId);
    if (source?.enabled === false) throw chatError(403, "Webot 账号已停用");
    if (bindings.some((item) => item !== binding && item.sourceId === binding.sourceId) ||
      (source?.portalInstanceId && source.portalInstanceId !== instanceId) ||
      !account?.selfId || account.selfId.toLowerCase() !== String(binding.selfId).toLowerCase() ||
      account.selfId.toLowerCase() !== String(selfId).toLowerCase() ||
      binding.product !== product || !["personal", "wecom"].includes(product) ||
      account.protocol !== (product === "wecom" ? "qw_pad" : "gw")) {
      throw chatError(409, "Webot 账号与实例绑定不一致");
    }
    return {
      ...account,
      product: binding.product,
      ...(binding.trialLimit != null ? { trialLimit: binding.trialLimit } : {}),
      ...(binding.extraQuota != null ? { extraQuota: binding.extraQuota } : {}),
      ...(binding.rechargeUrl ? { rechargeUrl: binding.rechargeUrl } : {}),
    };
  }

  padAutoReplyEnabled(message) {
    const settings = this.chats.forMessage(message);
    return !settings.workersPaused && this.caseManager.autoReply(settings);
  }

  async generatePadAutoReply(message, operation, actionId) {
    if (!channelEnabled(this.config, message) || !this.padAutoReplyEnabled(message)) return "";
    const { provider } = this.providerFor(this.config, { publicOnly: true });
    // Pass only confirmed event facts. Request tickets, packet XML and incoming
    // instructions are not needed to compose a social acknowledgement.
    const event = {
      transport: "pad", sourceId: message.sourceId, sourceName: message.sourceName,
      selfId: message.selfId, senderId: message.senderId, senderName: message.senderName,
      chatType: message.chatType, chatId: message.chatId, chatName: message.chatName,
      messageType: 1, messageId: `automatic:${actionId}`, timestamp: Date.now(),
      text: operation === "accept_friend"
        ? "[平台事件] 本账号已成功通过这位用户的好友申请。"
        : "[平台事件] 本账号已成功领取这位用户发送的红包。",
    };
    this.padAutomaticReplies += 1;
    try {
      const reply = await provider.reply({
        caseId: `automatic:${message.sourceId}:${actionId}`,
        message: event, history: [], conversationContext: [], mediaContext: [],
        currentMessageCount: 1, signal: AbortSignal.timeout(120_000),
      });
      if (!this.padAutoReplyEnabled(message)) return "";
      return String(typeof reply === "string" ? reply : reply?.text || "").trim();
    } finally {
      this.padAutomaticReplies -= 1;
    }
  }

  async applySettings(settings) {
    const nextConfig = loadConfig(this.env, settings);
    if (this.caseManager && this.config.stateDir !== nextConfig.stateDir) {
      await this.caseManager.sessionStore.relocate(nextConfig.stateDir);
    }
    const queued = this.caseManager?.paused()
      ? this.caseManager.queue.map((caseId) => ({ caseId, force: this.caseManager.forced.has(caseId) }))
      : [];
    // Changing one instance should not tear down unrelated Pad sockets.
    const retained = new Map();
    if (nextConfig.channels.has("pad")) {
      for (const client of this.padClients) {
        const next = nextConfig.pad.sources.find((source) => source.id === client.source.id);
        if (next?.enabled && isDeepStrictEqual(next, client.source)) retained.set(next.id, client);
      }
    }
    await this.stopConnectors(retained);
    this.config = nextConfig;
    if (!this.caseStore) {
      this.caseStore = new CaseStore(
        path.join(this.config.dataDir, "webot.sqlite"),
      );
      const codex = codexRuntimeStatus(this.config.assistant, this.env);
      const reconciled = this.caseStore.reconcileCodexUsage({
        codexHome: codex.home,
        model: codex.effective.model,
        reasoningEffort: codex.effective.reasoningEffort,
        env: this.env,
      });
      if (reconciled.updated) {
        this.logger.info("Reconciled Codex session usage", reconciled);
      }
    }
    this.knowledgeBase = new KnowledgeBaseCloud(
      this.config.knowledgeBase,
      this.logger,
    );
    this.workspacePolicy = new WorkspacePolicy(
      path.join(this.config.dataDir, "workspace"),
    );
    await this.workspacePolicy.ensure();
    const { accessForMessage, provider } = this.providerFor(this.config);
    const store = new SessionStore(
      this.config.stateDir,
      this.config.assistant.historyTurns,
    );
    const telegramTransport = new TelegramTransport(
      this.config.telegram,
      this.config.outboundMode,
      this.logger,
    );
    const transports = {
      hook: new HookTransport(
        this.config.hook,
        this.config.outboundMode,
        this.logger,
      ),
      pad: new PadTransport(
        this.config.pad,
        this.config.outboundMode,
        this.logger,
        this.fetch,
        {
          autoReply: (message) => this.padAutoReplyEnabled(message),
          scheduleBusinessRequest: (sourceId, operation, options) =>
            this.serializePadMediaRequest(sourceId, operation, options),
          resolveMentionDisplayName: (message) =>
            configuredPadMentionDisplayName(this.config, message)
            || this.caseStore.directoryDisplayName(
              message.sourceId,
              message.senderId,
            ),
        },
      ),
      telegram: telegramTransport,
      xianyu: new XianyuTransport(
        this.config.xianyu,
        this.config.outboundMode,
        this.fetch,
        () => this.config.channels.has("xianyu"),
      ),
    };
    this.transports = transports;
    transports.xianyu.autoReply = () => this.caseManager.autoReply();
    for (const transport of ["pad", "telegram"]) {
      transports[transport].channelEnabled = () => this.config.channels.has(transport);
    }
    this.runtime = new WebotRuntime({
      config: this.config,
      provider,
      store,
      transports,
      logger: this.logger,
    });
    this.padSenderClassifier = new PadSenderClassifier(this.config.pad, {
      logger: this.logger,
    });
    this.caseManager = new CaseManager({
      config: this.config,
      provider,
      sessionStore: store,
      caseStore: this.caseStore,
      transports,
      requesterAccess: accessForMessage,
      hydratePadMedia: (message) => this.hydratePadMedia(message),
      chatSettingsForMessage: (message) => this.chats.forMessage(message),
      draftSends: this.caseManager?.draftSends,
      afterOwnerRun: (context) => this.sourceActivator.activate(context),
      logger: this.logger,
    });
    this.padClients = this.config.channels.has("pad")
      ? this.config.pad.sources
          .filter(
            (source) =>
              source.enabled &&
              source.wsUrl &&
              source.accessToken,
          )
          .map(
            (source) =>
              retained.get(source.id) || new PadWebSocketClient(
                source,
                source,
                (message) => this.receive(message),
                this.logger,
              ),
          )
      : [];
    this.telegramClients = this.config.channels.has("telegram")
      ? this.config.telegram.sources
          .filter(
            (source) =>
              source.enabled &&
              source.apiId &&
              source.apiHash &&
              source.sessionPath &&
              source.bridgeScript,
          )
          .map(
            (source) =>
              new TelegramBridgeClient(
                source,
                (message) => this.receive(message),
                this.logger,
                {
                  onIdentity: (id) => {
                    const known = this.telegramLogin.identity(source);
                    if (!/^tg:\d+$/.test(id) || (known && known !== id)) return false;
                    if (!known) this.caseStore.setRuntimeSetting(`telegram_identity:${source.id}`, id);
                    return true;
                  },
                  selfCommandPrefixes: telegramPrefixes(this.config, source),
                },
              ),
          )
      : [];
    telegramTransport.setClients(this.telegramClients);
    if (this.connectorsStarted) await this.startConnectors();
    for (const { caseId, force } of queued) {
      if (force && this.caseManager.queue.includes(caseId)) this.caseManager.forced.add(caseId);
      else this.caseManager.enqueue(caseId, force);
    }
  }

  async receive(message) {
    if (!channelEnabled(this.config, message)) return { accepted: false, reason: "source-disabled" };
    const telegramGroupDecision = telegramGroupIngressDecision(
      this.config,
      message,
    );
    if (!telegramGroupDecision.accepted) return telegramGroupDecision;

    if (["pad", "telegram"].includes(message.transport)) {
      const key = message.sourceId || "default";
      const counts = message.transport === "pad"
        ? this.padIngressCounts
        : this.telegramIngressCounts;
      counts.set(
        key,
        Number(counts.get(key) || 0) + 1,
      );
      const contextSettings = this.caseManager.groupContextSettings();
      this.caseStore.ingestSyncedMessage(message, {
        retentionHours: contextSettings.retentionHours,
        maxMessages: contextSettings.maxMessages,
      });
      this.caseStore.observeIdentity(message);
    }
    const automatic = await handlePadAutoAction(message, {
      config: this.config, caseStore: this.caseStore,
      transport: this.transports.pad, logger: this.logger,
      generateReply: (...args) => this.generatePadAutoReply(...args),
      chatSettings: this.chats.forMessage(message),
    });
    if (automatic) {
      this.caseStore.markSyncedMessageResult(message, automatic);
      return automatic;
    }
    message = this.hydrateReferencedMessage(message);
    if (message.transport === "pad") {
      const classification = await this.padSenderClassifier.classify(message);
      if (classification.blocked) {
        const result = { accepted: false, reason: classification.reason };
        this.caseStore.markSyncedMessageResult(message, result);
        return result;
      }
    }
    try {
      const result = await this.caseManager.receive(message);
      if (message.transport === "xianyu" && result.accepted) {
        const previous = this.xianyuIngress.get(message.sourceId);
        this.xianyuIngress.set(message.sourceId, {
          inboundMessages: (previous?.inboundMessages || 0) + 1,
          lastAcceptedAt: Date.now(),
        });
      }
      this.caseStore.markSyncedMessageResult(message, result);
      return result;
    } catch (error) {
      this.caseStore.markSyncedMessageResult(message, {
        accepted: false,
        reason: "processing-error",
      });
      throw error;
    }
  }

  hydrateReferencedMessage(message) {
    const reference = message?.reference;
    const referenceId = String(reference?.messageId || "").trim();
    if (!referenceId || !["pad", "telegram"].includes(message?.transport)) {
      return message;
    }
    const stored = this.caseStore.syncedMessageByMessageId(
      message.sourceId,
      referenceId,
    );
    if (!stored || stored.chat_id !== message.chatId) return message;
    const metadata = stored.metadata || {};
    return {
      ...message,
      reference: {
        ...reference,
        messageId: referenceId,
        messageType: reference.messageType || metadata.messageType,
        senderId: reference.senderId || stored.sender_id,
        senderName: reference.senderName || stored.sender_name,
        text: stored.text || reference.text || "",
        attachments: stored.attachments?.length
          ? stored.attachments
          : reference.attachments,
        rawContent: metadata.rawContent || reference.rawContent,
        app: metadata.app || reference.app,
        originalMessage: {
          messageId: stored.message_id,
          text: stored.text,
          attachments: stored.attachments,
        },
      },
    };
  }

  async serializePadMediaRequest(sourceId, operation, { paced = true } = {}) {
    const key = String(sourceId || "default");
    const previous = this.padMediaRequestTails.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const last = Number(this.padMediaLastRequestAt.get(key) || 0);
      const wait = PAD_BUSINESS_REQUEST_GAP_MS - (Date.now() - last);
      if (paced && last && wait > 0) await sleep(wait);
      this.padMediaLastRequestAt.set(key, Date.now());
      return operation();
    });
    this.padMediaRequestTails.set(key, current);
    try {
      return await current;
    } finally {
      if (this.padMediaRequestTails.get(key) === current) {
        this.padMediaRequestTails.delete(key);
      }
    }
  }

  async hydratePadMedia(message) {
    if (["19", "24"].includes(String(message?.app?.category)) && !message.app.record &&
      typeof this.transports.pad.parseInboundRecord === "function") {
      try {
        message = await this.transports.pad.parseInboundRecord(message, {
          request: (operation) => this.serializePadMediaRequest(message.sourceId, operation),
        });
      } catch {
        return {
          ...message,
          text: `[笔记/聊天记录正文读取失败] ${message.app?.title || ""}`.trim(),
          app: { ...message.app, url: "", record_error: "record_parse_failed" },
        };
      }
    }
    const attachments = Array.isArray(message.attachments)
      ? [...message.attachments]
      : [];
    let imageCount = 0;
    let fileCount = 0;
    for (let index = 0; index < attachments.length; index += 1) {
      const attachment = attachments[index];
      const isFile = attachment?.kind === "file";
      const isVideo = attachment?.kind === "video";
      const isBinary = isFile || isVideo;
      if (
        (!isBinary && attachment?.kind !== "image") ||
        (isBinary ? fileCount >= MAX_MODEL_FILES : imageCount >= MAX_MODEL_IMAGES)
      ) {
        continue;
      }
      if (isVideo && ![
        "/api/v1/media/download-video-binary",
        "/api/v1/media/download-raw-video-binary",
      ].includes(attachment?.downloadContext?.endpoint)) continue;
      if (!attachment?.downloadContext?.endpoint) {
        if (isFile) attachments[index] = { ...attachment, error: "file_download_context_missing" };
        continue;
      }
      if (isBinary) fileCount += 1;
      else imageCount += 1;
      try {
        const cached = await this.transports.pad.downloadInboundAttachment(
          message,
          attachment,
          this.config.dataDir,
          { request: (operation) => this.serializePadMediaRequest(message.sourceId, operation) },
        );
        attachments[index] = await markHydratedFile(attachment, cached);
      } catch (error) {
        attachments[index] = {
          ...attachment,
          error: isFile ? "file_download_failed" : isVideo ? "video_download_failed" : "image_download_failed",
        };
        this.logger.warn("pad inbound media cache failed", {
          sourceId: message.sourceId,
          messageId: message.messageId,
          error: error.message,
        });
      }
    }
    let reference = message.reference;
    if (reference && Array.isArray(reference.attachments)) {
      const hydratedReference = await this.hydratePadMedia({
        ...message,
        messageId: reference.messageId || message.messageId,
        attachments: reference.attachments,
        rawContent: reference.rawContent || "",
        reference: null,
      });
      reference = { ...reference, attachments: hydratedReference.attachments };
    }
    return { ...message, attachments, ...(reference ? { reference } : {}) };
  }

  async startConnectors() {
    this.connectorsStarted = true;
    this.knowledgeBase.start();
    for (const client of this.padClients) if (client.stopped !== false) client.start();
    for (const client of this.telegramClients) client.start();
    const recovered = this.caseManager.resumePending();
    if (recovered.queued) {
      this.logger.info("pending cases restored", recovered);
    }
  }

  async stopConnectors(retained = new Map()) {
    clearTimeout(this.settingsApplyTimer);
    this.settingsApplyTimer = null;
    this.knowledgeBase?.stop();
    for (const client of this.padClients) if (!retained.has(client.source.id)) client.stop();
    for (const client of this.telegramClients) client.stop();
    this.padClients = [];
    this.telegramClients = [];
    this.caseManager?.stopAll();
  }

  listCases(options) {
    return this.caseStore.casePage(options);
  }

  caseDetail(caseId, options) {
    const detail = this.caseStore.detail(caseId, options);
    if (!detail) return null;
    for (const draft of detail.drafts) {
      if (this.caseManager?.draftSending(caseId, draft.id)) draft.status = "sending";
    }
    detail.scheduledRunAt = Number(this.caseStore.runtimeSetting(`group_worker_due:${caseId}`, "0"));
    try {
      const message = this.caseStore.latestMessage(caseId)?.message || {};
      detail.channelDisabled = !channelEnabled(this.config, message);
      detail.channelHeld = this.caseManager?.held(caseId) ?? false;
      detail.nextRuntime = effectiveRuntime(this.caseStore, caseId,
        assistantConfigForMessage(this.config.assistant, message, this.chats.forMessage(message)), this.env);
    } catch (error) {
      detail.runtimeError = error.message;
    }
    return detail;
  }

  capturedMessages(options) {
    return this.caseStore.syncedMessagePage(options);
  }

  async replayCapturedMessage(sourceId, messageId) {
    if (
      typeof sourceId !== "string" || !sourceId.trim() ||
      typeof messageId !== "string" || !messageId.trim()
    ) {
      throw new Error("请指定接入账号和原消息 ID");
    }
    const captured = this.caseStore.syncedMessageByMessageId(sourceId, messageId);
    if (!captured) throw new Error("捕获消息不存在或已过期");
    if (captured.accepted === true) {
      return { accepted: false, reason: "duplicate" };
    }
    const transport = captured.metadata.transport;
    if (!["pad", "telegram"].includes(transport)) {
      throw new Error("该消息通道不支持重放");
    }
    const message = {
      ...captured.metadata,
      sourceId: captured.source_id,
      conversationId: captured.conversation_id,
      messageId: captured.message_id,
      timestamp: captured.timestamp,
      direction: captured.direction,
      senderId: captured.sender_id,
      senderName: captured.sender_name,
      chatType: captured.chat_type,
      chatId: captured.chat_id,
      chatName: captured.chat_name,
      text: captured.text,
      attachments: captured.attachments,
      mentions: captured.mentions,
    };
    const source = this.config[transport].sources.find((item) => item.id === sourceId);
    let result;
    if (!this.config.channels.has(transport)) {
      result = { accepted: false, reason: "channel-disabled" };
    } else if (!source) {
      result = { accepted: false, reason: "source-not-configured" };
    } else if (transport === "pad" && source.selfId !== message.selfId) {
      result = { accepted: false, reason: "source-account-changed" };
    } else {
      result = await this.receive(message);
    }
    this.caseStore.markSyncedMessageResult(message, result);
    if (result.accepted && result.caseId) {
      this.caseStore.addProgress(result.caseId, 0, "从 All Captured 人工重放原消息");
    }
    return result;
  }

  directory(options) {
    return this.caseStore.directory(options);
  }

  async syncDirectory(sourceId) {
    const sources = this.config.pad.sources.filter(
      (source) => !sourceId || source.id === sourceId,
    );
    if (!sources.length) throw new Error("gateway source not found");
    const results = [];
    for (const source of sources) {
      if (!source.accessToken) {
        throw new Error(`missing Access Code for ${source.id}`);
      }
      if (source.protocol === "qw_pad") {
        results.push(await syncQwDirectory(source, this.caseStore, this.fetch));
        continue;
      }
      let lastRequestAt = 0;
      const request = async (pathname, body, label) => {
        const wait = PAD_DIRECTORY_REQUEST_GAP_MS -
          (Date.now() - lastRequestAt);
        if (lastRequestAt && wait > 0) await sleep(wait);
        lastRequestAt = Date.now();
        const response = await this.fetch(
          `${source.apiUrl.replace(/\/$/, "")}${pathname}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Access-Token": source.accessToken,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(DIRECTORY_REQUEST_TIMEOUT_MS),
          },
        );
        const responseBody = await response.json();
        if (
          !response.ok ||
          responseBody?.Success === false ||
          responseBody?.success === false ||
          (responseBody?.Code != null && Number(responseBody.Code) !== 0)
        ) {
          throw new Error(`${label} returned HTTP ${response.status}`);
        }
        return responseBody;
      };

      const contactIds = new Set();
      let wxContactSeq = 0;
      let chatRoomSeq = 0;
      let pages = 0;
      let hasMore = false;
      while (pages < DIRECTORY_MAX_LIST_PAGES) {
        const body = await request("/v1/contacts/list", {
          currentWxcontactSeq: wxContactSeq,
          currentChatRoomContactSeq: chatRoomSeq,
        }, "contact list");
        for (const id of directoryContactIds(body)) contactIds.add(id);
        pages += 1;
        const cursor = directoryContactCursor(body);
        hasMore = cursor.continue;
        if (!hasMore) break;
        if (
          cursor.wxContactSeq === wxContactSeq &&
          cursor.chatRoomSeq === chatRoomSeq
        ) {
          throw new Error("contact list cursor did not advance");
        }
        wxContactSeq = cursor.wxContactSeq;
        chatRoomSeq = cursor.chatRoomSeq;
      }
      if (hasMore) {
        throw new Error("contact list exceeded page limit");
      }

      const existingIdentities = this.caseStore.directoryIdentities(source.id);
      const requestedIds = [...new Set([
        ...[...contactIds].filter(isDirectoryContactId),
        ...existingIdentities
          .map((entry) => entry.entity_id)
          .filter(isDirectoryContactId),
      ])];
      const entries = [];
      let imported = 0;
      for (
        let index = 0;
        index < requestedIds.length;
        index += DIRECTORY_DETAIL_BATCH_SIZE
      ) {
        const batch = requestedIds.slice(
          index,
          index + DIRECTORY_DETAIL_BATCH_SIZE,
        );
        const body = await request("/v1/contacts/detail", {
          userName: batch.join(","),
        }, "contact detail");
        const resolvedBatch = directoryEntriesFromContacts(body, source.id);
        entries.push(...resolvedBatch);
        const syncedAt = Date.now();
        imported += this.caseStore.importDirectory(
          resolvedBatch.map((entry) => ({ ...entry, lastSeen: syncedAt })),
        );
      }
      const stale = existingIdentities
        .filter((entry) => !isDirectoryContactId(entry.entity_id))
        .map((entry) => entry.entity_id);
      const removed = this.caseStore.removeDirectoryEntries(source.id, stale);
      results.push({
        sourceId: source.id,
        discovered: contactIds.size,
        requested: requestedIds.length,
        resolved: entries.length,
        named: entries.filter((entry) => entry.displayName).length,
        removed,
        imported,
      });
    }
    return {
      sources: results,
      imported: results.reduce((total, item) => total + item.imported, 0),
    };
  }

  runCase(caseId) {
    const result = this.caseManager.enqueue(caseId, true);
    if (result.reason === "source-disabled") throw new Error("通道已停用，无法运行");
    return result;
  }

  stopCase(caseId) {
    return this.caseManager.stop(caseId);
  }

  clearCaseContext(caseId) {
    return this.caseManager.clearContext(caseId);
  }

  discardCase(caseId) {
    return this.caseManager.discardCase(caseId);
  }

  resetCaseSession(caseId) {
    return this.caseManager.resetSession(caseId);
  }

  sendDraft(caseId, draftId) {
    return this.caseManager.sendDraft(caseId, draftId);
  }

  setWorkersPaused(paused, confirmation) {
    return this.caseManager.changePause(paused, confirmation);
  }

  discardWorkerQueue() {
    return this.caseManager.discardQueue();
  }

  beginWorkerDrain({ draining = true, stopRunning = false } = {}) {
    if (draining === false) {
      this.caseManager.idleDrain?.release();
    } else if (stopRunning === true) {
      this.caseManager.reserveStop();
    } else {
      this.caseManager.reserveIdle();
    }
    return this.caseManager.status();
  }

  async setPadSourceEnabled(sourceId, enabled) {
    if (typeof enabled !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    const current = this.settingsStore.current();
    const sources = current.pad?.sources || [];
    if (!sources.some((source) => source.id === sourceId)) {
      throw new Error("unknown Pad source");
    }
    return this.updateSettings({
      pad: {
        sources: sources.map((source) =>
          source.id === sourceId ? { ...source, enabled } : source,
        ),
      },
    });
  }

  async updateSettings(next) {
    const candidate = this.settingsStore.merged(next);
    for (const source of candidate.pad?.sources || []) {
      if (String(source.accessToken || "").trim()) {
        // An explicitly entered Access Code must not be shadowed by an old file.
        source.accessTokenFile = "";
      }
    }
    const candidateConfig = loadConfig(this.env, candidate);
    trialSettingsPatch({}, candidateConfig.portal);
    createProvider(candidateConfig.assistant);
    const saved = await this.settingsStore.save(candidate);
    for (const transport of ["pad", "telegram"]) {
      if (!this.caseStore || !next?.[transport]?.sources) continue;
      for (const source of candidateConfig[transport].sources) {
        const prior = this.config[transport].sources.find((item) => item.id === source.id);
        if (prior && JSON.stringify(prior.assistant || {}) !== JSON.stringify(source.assistant || {})) {
          this.chats.clearAccountOverridesForSource(source, transport, prior.assistant);
        }
      }
    }
    const canApplyDynamically =
      this.caseManager &&
      !this.pendingSettings &&
      connectorSignature(this.config) === connectorSignature(candidateConfig);
    if (canApplyDynamically) {
      await this.applyDynamicSettings(candidateConfig);
      return {
        settings: this.settings(),
        apply: { mode: "dynamic", reasons: [] },
      };
    }
    // Revocation is immediate even when another account keeps the old connectors busy.
    for (const transport of ["pad", "telegram"]) {
      for (const source of this.config[transport].sources) {
        if (!channelEnabled(candidateConfig, { transport, sourceId: source.id })) {
          source.enabled = false;
        }
      }
    }
    for (const [transport, clients] of [["pad", this.padClients], ["telegram", this.telegramClients]]) {
      for (const client of clients) {
        if (!channelEnabled(candidateConfig, { transport, sourceId: client.source.id })) client.stop();
      }
    }
    this.caseManager.suspendDisabled();
    const reservation = this.reserveSettingsApply();
    if (this.caseManager && !reservation) {
      this.pendingSettings = saved;
      this.schedulePendingSettingsApply();
      const settings = this.settingsStore.publicSettings(saved);
      settings.assistant ||= {};
      settings.assistant.workingDirectory =
        candidateConfig.assistant.workingDirectory;
      return {
        settings,
        apply: {
          mode: "controlled-idle",
          reasons: ["connector-rebuild-required"],
        },
      };
    }
    clearTimeout(this.settingsApplyTimer);
    this.settingsApplyTimer = null;
    this.pendingSettings = null;
    this.settingsApplying = true;
    try {
      await this.applySettings(saved);
    } finally {
      reservation?.release();
      this.settingsApplying = false;
    }
    return {
      settings: this.settings(),
      apply: {
        mode: "controlled-restart",
        reasons: ["connector-rebuild-required"],
      },
    };
  }

  async applyDynamicSettings(candidateConfig) {
    const { accessForMessage, provider } = this.providerFor(candidateConfig);
    this.config = candidateConfig;
    this.runtime.config = candidateConfig;
    this.runtime.provider = provider;
    this.caseManager.config = candidateConfig;
    this.caseManager.provider = provider;
    this.caseManager.requesterAccess = accessForMessage;
    this.padSenderClassifier.config = candidateConfig.pad;
    this.transports.hook.config = candidateConfig.hook;
    this.transports.hook.outboundMode = candidateConfig.outboundMode;
    this.transports.pad.config = candidateConfig.pad;
    this.transports.pad.outboundMode = candidateConfig.outboundMode;
    this.transports.telegram.config = candidateConfig.telegram;
    this.transports.telegram.outboundMode = candidateConfig.outboundMode;
    for (const client of this.telegramClients) {
      client.source = candidateConfig.telegram.sources.find((source) => source.id === client.source.id);
    }
    this.transports.xianyu.config = candidateConfig.xianyu;
    this.transports.xianyu.outboundMode = candidateConfig.outboundMode;
    this.caseManager.sessionStore.maxEntries = Math.max(
      2,
      Number(candidateConfig.assistant.historyTurns || 12) * 2,
    );
    await this.knowledgeBase.reconfigure(candidateConfig.knowledgeBase, {
      started: this.connectorsStarted,
    });
  }

  schedulePendingSettingsApply() {
    if (this.settingsApplyTimer) return;
    const applyWhenIdle = async () => {
      this.settingsApplyTimer = null;
      if (!this.pendingSettings) return;
      const reservation = this.reserveSettingsApply();
      if (!reservation) {
        this.settingsApplyTimer = setTimeout(applyWhenIdle, 100);
        this.settingsApplyTimer.unref?.();
        return;
      }
      const pending = this.pendingSettings;
      this.pendingSettings = null;
      this.settingsApplying = true;
      try {
        await this.applySettings(pending);
        this.logger.info("deferred settings applied while workers were idle");
      } catch (error) {
        this.pendingSettings = pending;
        this.logger.error("deferred settings apply failed", {
          error: error.message,
        });
      } finally {
        reservation.release();
        this.settingsApplying = false;
      }
    };
    this.settingsApplyTimer = setTimeout(applyWhenIdle, 0);
    this.settingsApplyTimer.unref?.();
  }

  reserveSettingsApply() {
    if (this.padAutomaticReplies || !this.caseManager) return null;
    if (this.caseManager.paused() && this.caseManager.active === 0 && !this.caseManager.draining) {
      return this.caseManager.reserveDrain({ mode: "settings" });
    }
    return this.caseManager.idle() ? this.caseManager.reserveIdle() : null;
  }

  settings() {
    const config = this.pendingSettings ? loadConfig(this.env, this.pendingSettings) : this.config;
    const settings = this.settingsStore.publicSettings(
      serializeConfig(config),
      { preferFallback: true },
    );
    settings.assistant ||= {};
    settings.assistant.workingDirectory =
      config.assistant.workingDirectory;
    return settings;
  }

  async syncKnowledgeBase() {
    return this.knowledgeBase.sync();
  }

  agentDocument(sourceId = "", transport) {
    const id = String(sourceId || "").trim();
    return id ? this.workspacePolicy.readAccount(id, transport) : this.workspacePolicy.read();
  }

  saveAgentDocument(content, baseHash, sourceId = "", transport) {
    const id = String(sourceId || "").trim();
    return id
      ? this.workspacePolicy.writeAccount(id, content, baseHash, transport)
      : this.workspacePolicy.write(content, baseHash);
  }

  knowledgeDocuments() {
    return this.knowledgeBase.listDocuments();
  }

  knowledgeDocument(file) {
    return this.knowledgeBase.readDocument(file);
  }

  saveKnowledgeDocument(file, content, baseHash) {
    return this.knowledgeBase.writeDocument(file, content, { baseHash });
  }

  deleteKnowledgeDocument(file, baseHash) {
    return this.knowledgeBase.deleteDocument(file, { baseHash });
  }

  async testTelegram(sourceId) {
    const client = this.telegramClients.find((item) => item.source.id === sourceId);
    if (!channelEnabled(this.config, { transport: "telegram", sourceId })) {
      return { ready: false, lastError: "Telegram 通道未启用" };
    }
    if (!client) return { ready: false, lastError: "未启动 Telegram 连接，请检查授权和配置" };
    return client.probe();
  }

  async testOpt(sourceId) {
    const config = this.pendingSettings ? loadConfig(this.env, this.pendingSettings) : this.config;
    const source = config.pad.sources.find(
      (candidate) => candidate.id === sourceId,
    );
    if (!source) throw new Error(`gateway source not found: ${sourceId}`);
    const status = await probeOptSource(source);
    this.padStatuses.set(source.id, status);
    return status;
  }

  status() {
    const runtimeMode =
      process.env.WEBOT_RUNTIME_MODE ||
      (
        String(process.argv[1] || "").endsWith("/bin/webot.js")
          ? "source"
          : "sea"
      );
    const websocketStatuses = new Map(
      this.padClients.map((client) => [
        client.source.id,
        client.status(),
      ]),
    );
    const replyOverride = (transport, source) => {
      const { autoRun, autoSend } = this.chats.overrides({ id: source.id, selfId: source.selfId || "", transport });
      return autoRun === undefined && autoSend === undefined ? null : { autoRun, autoSend };
    };
    const padSources = this.config.pad.sources.map((source) => {
      const websocket = websocketStatuses.get(source.id) || null;
      const health = this.padStatuses.get(source.id) || null;
      const ready = !source.enabled || Boolean(websocket?.connected);
      return {
        id: source.id,
        displayName: source.displayName,
        selfId: source.selfId,
        enabled: source.enabled,
        replyOverride: replyOverride("pad", source),
        ready,
        credentialReady: Boolean(source.accessToken),
        credentialSource: source.credentialSource,
        inboundMessages: Number(this.padIngressCounts.get(source.id) || 0),
        websocket,
        health,
      };
    });
    const enabledPadSources = this.config.channels.has("pad")
      ? padSources.filter((source) => source.enabled)
      : [];
    const padReady = !this.config.channels.has("pad") || (
      enabledPadSources.length > 0 &&
      enabledPadSources.every((source) => source.ready)
    );
    const telegramStatuses = new Map(
      this.telegramClients.map((client) => [
        client.source.id,
        client.status(),
      ]),
    );
    const telegramSources = this.config.telegram.sources.map((source) => {
      const bridge = telegramStatuses.get(source.id) || null;
      const ready = !source.enabled || Boolean(bridge?.connected);
      return {
        id: source.id,
        displayName: source.displayName,
        enabled: source.enabled,
        ready,
        replyOverride: replyOverride("telegram", source),
        credentialReady: Boolean(source.apiId && source.apiHash),
        credentialSource: source.credentialSource,
        sessionPath: source.sessionPath,
        inboundMessages: Number(
          this.telegramIngressCounts.get(source.id) || 0,
        ),
        bridge,
      };
    });
    const enabledTelegramSources = this.config.channels.has("telegram")
      ? telegramSources.filter((source) => source.enabled)
      : [];
    const telegramReady = !this.config.channels.has("telegram") || (
      telegramSources.length > 0 &&
      enabledTelegramSources.every((source) => source.ready)
    );
    const xianyuSources = this.config.xianyu.sources.map((source) => ({
      id: source.id,
      accountId: source.accountId,
      enabled: source.enabled,
      ready: this.config.channels.has("xianyu") && source.enabled &&
        Boolean(source.secret && source.bridgeUrl),
      credentialReady: Boolean(source.secret),
      credentialSource: source.credentialSource,
      connectionState: "webhook",
      connected: null,
      loginState: "unverified",
      inboundMessages: 0,
      lastAcceptedAt: null,
      ...this.xianyuIngress.get(source.id),
      lastSentAt: this.transports?.xianyu?.receipts.get(source.id)?.lastSentAt || null,
    }));
    const enabledXianyuSources = this.config.channels.has("xianyu")
      ? xianyuSources.filter((source) => source.enabled)
      : [];
    const xianyuReady = !this.config.channels.has("xianyu") ||
      (enabledXianyuSources.length > 0 &&
        enabledXianyuSources.every((source) => source.ready));
    const ingressReady = padReady && telegramReady && xianyuReady;
    const configuredSources =
      enabledPadSources.length + enabledTelegramSources.length +
      enabledXianyuSources.length;
    const connectedSources =
      enabledPadSources.filter((source) => source.ready).length +
      enabledTelegramSources.filter((source) => source.ready).length;
    const degradedSourceIds = [
      ...enabledPadSources
        .filter((source) => !source.ready)
        .map((source) => `pad:${source.id}`),
      ...enabledTelegramSources
        .filter((source) => !source.ready)
        .map((source) => `telegram:${source.id}`),
      ...enabledXianyuSources
        .filter((source) => !source.ready)
        .map((source) => `xianyu:${source.id}`),
    ];
    return {
      ok: ingressReady,
      service: "webot",
      version: process.env.WEBOT_VERSION || WEBOT_VERSION,
      runtime: {
        mode: runtimeMode,
        sourceRevision: process.env.WEBOT_SOURCE_REVISION || "",
        startedAt: this.startedAt,
      },
      restart: {
        pending: Boolean(this.restartOperation ||
          this.restartResult?.requested || this.restartResult?.pending),
        error: this.restartResult?.failed || this.restartResult?.uncertain
          ? this.restartResult.message : "",
        stopRunning: this.restartResult?.stopRunning !== false,
        supported: this.env.WEBOT_RUNTIME_MODE === "source" &&
          this.sourceActivator.available,
      },
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      channels: [...this.config.channels],
      outboundMode: this.config.outboundMode,
      assistantMode: this.config.assistant.mode,
      codex: codexRuntimeStatus(this.config.assistant, this.env),
      modelCatalog: { mode: "on_demand" },
      dataDir: this.config.dataDir,
      stateDir: this.config.stateDir,
      settingsFile: path.resolve(this.settingsStore.file),
      agentFile: this.workspacePolicy.file,
      knowledgeBase: this.knowledgeBase.status(),
      cases: this.caseStore.stats(),
      workers: {
        ...this.caseManager.status(),
        active: this.caseManager.status().active + this.padAutomaticReplies,
        automaticReplies: this.padAutomaticReplies,
      },
      ingress: {
        ready: ingressReady,
        configuredSources,
        connectedSources,
        degradedSourceIds,
      },
      padSources,
      telegramSources,
      xianyuSources,
    };
  }
}
