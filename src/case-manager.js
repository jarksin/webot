import { caseIdFor } from "./case-store.js";
import { recordChatOutbound } from "./chat.js";
import path from "node:path";
import { isConversationConversion } from "./inbound-files.js";
import { markHydratedImage, MAX_MODEL_IMAGES } from "./inbound-images.js";
import { acceptedMessage, channelEnabled } from "./runtime.js";
import { randomUUID } from "node:crypto";
import { sourceForMessage } from "./ingress-sources.js";
import {
  applyControlCommand,
  parseControlCommand,
  runtimeOverrides,
} from "./control-commands.js";
import { assistantConfigForMessage } from "./assistant-routing.js";
import { parseAssistantResult } from "./codex-provider.js";
import { groupBatchWindowMs, groupPolicyForMessage } from "./group-policy.js";
import { MAIN_SESSION_NAME } from "./named-sessions.js";

function acceptsOwnerIntermediateItems(message) {
  return Boolean(
    message?.chatType === "private" &&
      message.selfConversation === true &&
      (
        (
          message.transport === "pad" &&
          (message.selfPeer === true || message.exactSelfChat === true)
        ) ||
        (
          message.transport === "telegram" &&
          message.exactSelfChat === true
        )
      ),
  );
}

function oversizedAttachmentFailure(error) {
  return Boolean(
    error?.code === "WEBOT_ATTACHMENT_TOO_LARGE" ||
      /(?:at most|exceeds?) 64 MiB/i.test(String(error?.message || error)),
  );
}

function commandNeedsIdleWorker(command) {
  return command?.type === "clear" || command?.type === "stop";
}

function completedDraftText(text) {
  const value = String(text || "").trim();
  return /^\[done\](?:\s|$)/i.test(value) ? value : `[done] ${value}`;
}

function normalizedProviderResult(value) {
  const result = typeof value === "string"
    ? { text: value }
    : value && typeof value === "object"
      ? value
      : {};
  const parsed = parseAssistantResult(result.text);
  return {
    ...result,
    text: parsed.text,
    artifacts: Array.isArray(result.artifacts)
      ? result.artifacts
      : parsed.artifacts,
    noReply: result.noReply === true || parsed.noReply === true,
  };
}

export function transientProviderFailure(error) {
  if (error?.code === "WEBOT_CODEX_OUTCOME_UNKNOWN") return false;
  const text = String(error?.message || error || "");
  if (/\bcodex_config_changed\b|\b409\s+Conflict\b/i.test(text)) return false;
  if (/usage limit|rate limit|quota|insufficient_quota/i.test(text)) return false;
  return /stream disconnected|error decoding response body|transport error:\s*network error|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)\b|socket hang up|\b(?:502|503|504)\b|service unavailable|bad gateway|gateway timeout|auth_unavailable/i.test(text);
}

function waitForRetry(delayMs, signal) {
  if (signal?.aborted) return Promise.reject(new Error("worker stopped"));
  const delay = Math.max(0, Number(delayMs || 0));
  if (!delay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, delay);
    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      reject(new Error("worker stopped"));
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

export class CaseManager {
  constructor({
    config,
    provider,
    sessionStore,
    caseStore,
    transports,
    requesterAccess = () => "public",
    hydratePadMedia = async (message) => message,
    afterOwnerRun = null,
    chatSettingsForMessage = () => ({}),
    draftSends = new Map(),
    quotaQuery,
    logger = console,
  }) {
    this.config = config;
    this.provider = provider;
    this.sessionStore = sessionStore;
    this.caseStore = caseStore;
    this.transports = transports;
    this.requesterAccess = requesterAccess;
    this.quotaQuery = quotaQuery;
    this.hydratePadMedia = hydratePadMedia;
    this.afterOwnerRun =
      typeof afterOwnerRun === "function" ? afterOwnerRun : null;
    this.logger = logger;
    this.running = new Map();
    this.runPromises = new Map();
    this.draftSends = draftSends;
    this.queue = [];
    this.rerun = new Set();
    this.forced = new Set();
    this.chatSettingsForMessage = chatSettingsForMessage;
    this.active = 0;
    this.draining = false;
    this.idleDrain = null;
    this.batchTimers = new Map();
    this.desktopFollowups = new Map();
  }

  paused() {
    return this.caseStore.runtimeSetting("workers_paused", "0") === "1";
  }

  autoReply(settings) {
    return settings?.autoReply !== false && this.caseStore.runtimeSetting("auto_reply", "1") === "1";
  }

  setAutoReply(enabled) {
    this.caseStore.setRuntimeSetting("auto_reply", enabled ? "1" : "0");
    if (!enabled) {
      for (const run of this.running.values()) run.draftOnly = true;
    }
    return this.status();
  }

  canAutoSend(message, settings = this.chatSettingsForMessage(message)) {
    return this.autoReply(settings) && !settings.workersPaused &&
      (!message.explicitSummon || (settings.autoRun ?? this.caseSettings().autoRun !== false)) &&
      (settings.autoSend ?? this.caseSettings().autoSend !== false);
  }

  setPaused(value) {
    this.resumeChallenge = null;
    this.caseStore.setRuntimeSetting("workers_paused", value ? "1" : "0");
    if (!value) this.drain();
    return this.paused();
  }

  changePause(paused, confirmation) {
    if (typeof paused !== "boolean") throw new Error("paused must be a boolean");
    if (!paused && this.paused()) {
      const pending = this.queuedCaseIds().sort().map((id) => {
        const entry = this.caseStore.latestMessage(id);
        return {
          id, last: this.caseStore.caseRow(id)?.last_message_id, latest: entry?.id,
          blocked: !channelEnabled(this.config, entry?.message) || (!this.forced.has(id) && this.held(id)),
          forced: this.forced.has(id), queued: this.queue.includes(id), batched: this.batchTimers.has(id),
        };
      });
      const snapshot = JSON.stringify(pending);
      if (pending.length && (this.resumeChallenge?.snapshot !== snapshot ||
          confirmation !== this.resumeChallenge.token)) {
        this.resumeChallenge = { snapshot, token: randomUUID() };
        return { paused: true, confirmationRequired: true, confirmation: this.resumeChallenge.token,
          pending: pending.length, blocked: pending.filter((item) => item.blocked).length, workers: this.status() };
      }
    }
    return { paused: this.setPaused(paused), workers: this.status() };
  }

  held(caseId) {
    return this.caseStore.runtimeSetting(`channel_hold:${caseId}`, "0") === "1";
  }

  suspendDisabled() {
    for (const id of [...this.queuedCaseIds(), ...this.running.keys()]) {
      if (channelEnabled(this.config, this.caseStore.latestMessage(id)?.message)) continue;
      this.stop(id);
      if (!this.held(id)) this.caseStore.setRuntimeSetting(`channel_hold:${id}`, "1");
    }
  }

  beginDrain() {
    if (this.idleDrain) this.idleDrain.release(false);
    this.draining = true;
    return this.status();
  }

  hasReloadBlockers() {
    if (this.active || this.draftSends.size || this.rerun.size || this.batchTimers.size) return true;
    if (!this.queue.length) return false;
    // resumePending restores persisted automatic work while the pause remains in effect.
    // Manual reruns depend on in-memory state and must finish before an idle reload.
    if (!this.paused() || this.forced.size) return true;
    const pending = new Set(this.caseStore.pendingCaseIds());
    return this.queue.some((id) => !pending.has(id));
  }

  idle() {
    return !this.draining && !this.hasReloadBlockers();
  }

  reserveIdle({ leaseMs = 60_000, schedule = setTimeout, cancel = clearTimeout } = {}) {
    if (this.idleDrain) {
      if (this.idleDrain.mode !== "idle") return null;
      if (this.hasReloadBlockers()) {
        this.idleDrain.release();
        return null;
      }
      this.idleDrain.renew();
      return this.idleDrain;
    }
    if (!this.idle()) return null;
    return this.reserveDrain({ leaseMs, schedule, cancel, mode: "idle" });
  }

  reserveStop(options = {}) {
    if (this.idleDrain?.mode === "stop_running") {
      this.idleDrain.renew();
      return this.idleDrain;
    }
    this.idleDrain?.release(false);
    const reservation = this.reserveDrain({ ...options, mode: "stop_running" });
    for (const [caseId, run] of this.running) {
      const cutoff = run.inputCutoffMessageId();
      run.stopCutoffMessageId = cutoff;
      // Persist cancellation before aborting; a reload must not replay this input.
      this.caseStore.finishRun(caseId, "stopped", "manual restart", cutoff);
      this.caseStore.addProgress(caseId, 0, "手动重启：停止当前 worker", "warn");
      run.controller.abort();
    }
    return reservation;
  }

  reserveDrain({ leaseMs = 60_000, schedule = setTimeout, cancel = clearTimeout, mode }) {
    let timer;
    const reservation = {
      mode,
      renew: () => {
        cancel(timer);
        timer = schedule(reservation.release, leaseMs);
        timer.unref?.();
      },
      release: (resume = true) => {
        if (this.idleDrain !== reservation) return;
        cancel(timer);
        this.idleDrain = null;
        this.draining = false;
        if (resume) this.drain();
      },
    };
    this.idleDrain = reservation;
    this.draining = true;
    reservation.renew();
    return reservation;
  }

  caseSettings() {
    return this.config.caseManagement || {};
  }

  outputSessionName(caseId) {
    const run = this.running.get(caseId);
    const session = this.caseStore.sessionForTarget(caseId);
    const scopeCaseId = run?.sessionScopeCaseId || session?.scope_case_id;
    if (scopeCaseId && this.caseStore.listSessions(scopeCaseId).length > 1) {
      if (run) run.labelOutputs = true;
      return run?.sessionName || session.name;
    }
    return run?.labelOutputs ? run.sessionName : "";
  }

  sessionOutputText(caseId, text, name = this.outputSessionName(caseId)) {
    return name && name !== MAIN_SESSION_NAME ? `[${name}] ${text}` : text;
  }

  groupContextSettings() {
    const settings = this.caseSettings();
    return {
      limit: Number(settings.groupContextLimit ?? 50),
      retentionHours: Number(settings.groupContextRetentionHours ?? 168),
      maxMessages: Number(settings.groupContextMaxMessages ?? 2000),
    };
  }

  async hydrateTelegramMedia(message) {
    message = { ...message, senderName: message.senderName || this.caseStore.directoryDisplayName(message.sourceId, message.senderId) };
    if (message?.transport === "pad") return this.hydratePadMedia(message);
    if (message?.transport !== "telegram") return message;
    const attachments = Array.isArray(message?.attachments)
      ? [...message.attachments]
      : [];
    const transport = this.transports.telegram;
    if (!transport || typeof transport.downloadInboundAttachment !== "function") {
      return message;
    }
    for (let index = 0; index < attachments.length; index += 1) {
      const attachment = attachments[index];
      if (
        attachment?.kind !== "image" ||
        !attachment?.downloadContext?.type
      ) continue;
      try {
        const cached = await transport.downloadInboundAttachment(
          message,
          attachment,
          this.config.dataDir,
        );
        attachments[index] = markHydratedImage(attachment, cached);
      } catch (error) {
        attachments[index] = {
          ...attachment,
          error: String(error.message || error),
        };
        this.logger.warn("telegram inbound image cache failed", {
          sourceId: message.sourceId,
          messageId: message.messageId,
          error: error.message,
        });
      }
    }
    let reference = message.reference;
    if (reference && Array.isArray(reference.attachments)) {
      const hydratedReference = await this.hydrateTelegramMedia({
        ...message,
        messageId: reference.messageId || message.messageId,
        telegramMessageId: reference.telegramMessageId || message.telegramMessageId,
        attachments: reference.attachments,
        reference: null,
      });
      reference = { ...reference, attachments: hydratedReference.attachments };
    }
    return { ...message, attachments, ...(reference ? { reference } : {}) };
  }

  async hydrateTelegramMediaContext(entries) {
    const result = [];
    for (const entry of entries || []) {
      result.push({
        ...entry,
        message: await this.hydrateTelegramMedia(entry.message || {}),
      });
    }
    return result;
  }

  async hydrateConversationImages(entries, requester, hydrated = []) {
    const owner = this.requesterAccess(requester) === "owner";
    const selected = new Set(entries.filter(({ message }) =>
      (owner || message?.senderId === requester.senderId) &&
      [...(message?.attachments || []), ...(message?.reference?.attachments || [])]
        .some((attachment) => attachment.kind === "image")
    ).slice(-MAX_MODEL_IMAGES));
    const result = [];
    for (const entry of entries) result.push(selected.has(entry)
      ? { ...entry, message: hydrated.find((prior) => prior.message?.messageId === entry.message.messageId)?.message
          || await this.hydrateTelegramMedia(entry.message) } : entry);
    return result;
  }

  codexConfigForMessage(message) {
    return assistantConfigForMessage(this.config.assistant, message, this.chatSettingsForMessage(message));
  }

  async tryDesktopGroupFollowup(message, decision, policy) {
    if (message.transport !== "pad" || message.chatType !== "group" ||
        !String(message.text || "").trim() || message.attachments?.length || message.reference ||
        this.paused() || this.draining || typeof this.provider.steerDesktop !== "function") return null;
    const owner = this.requesterAccess(message) === "owner";
    if (!decision.accepted && !(owner && message.direction === "incoming" &&
        decision.reason === "group-mention-required")) return null;
    const clean = { ...message, text: decision.text || message.text };
    if (owner && parseControlCommand(clean.text)) return null;
    const settings = this.chatSettingsForMessage(clean);
    if (settings.workersPaused || (settings.autoRun ?? (this.caseSettings().autoRun !== false)) === false ||
        (decision.explicitSummon && !this.canAutoSend(clean, settings)) ||
        (settings.mode || this.config.assistant.mode) !== "codex") return null;
    const caseId = owner || policy?.supportInstructions
      ? this.caseStore.sessionCaseIdFor(clean) : caseIdFor(clean);
    if (this.running.has(caseId)) return null;
    const session = this.caseStore.workerSession(caseId);
    const sessionId = session?.codex_session_id;
    if (!sessionId) return null;
    const previous = this.caseStore.messageByRowId(caseId, session.last_processed_message_id);
    const conversationContext = await this.hydrateConversationImages(this.caseStore.groupContextBefore(clean, {
      ...this.groupContextSettings(), caseId, sessionId, afterMessageId: previous?.message_id,
    }), clean);
    try {
      if (!(await this.provider.steerDesktop({ caseId, sessionId, message: clean, conversationContext }))) return null;
      for (const entry of conversationContext) this.caseStore.markGroupContextSteered(entry.message, sessionId);
      this.caseStore.markGroupContextSteered(clean, sessionId);
      this.caseStore.addProgress(caseId, 0, "群消息已补充到当前 Codex 桌面轮次");
      return { accepted: true, caseId, queued: false, steered: true };
    } catch (error) {
      if (error.code !== "WEBOT_CODEX_OUTCOME_UNKNOWN") return null;
      for (const entry of conversationContext) this.caseStore.markGroupContextSteered(entry.message, sessionId);
      this.caseStore.markGroupContextSteered(clean, sessionId);
      this.caseStore.addProgress(caseId, 0, "Codex 桌面轮次补充结果未确认", "warn");
      return { accepted: false, caseId, reason: "desktop-followup-outcome-unknown" };
    }
  }

  async receive(message) {
    if (!channelEnabled(this.config, message)) return { accepted: false, reason: "source-disabled" };
    message = { ...message, senderName: message.senderName || this.caseStore.directoryDisplayName(message.sourceId, message.senderId) };
    const settings = this.chatSettingsForMessage(message);
    const decision = acceptedMessage(message, this.config, settings);
    if (decision.retainGroupContext || (
      decision.accepted && message.chatType === "group"
    )) {
      const context = this.caseStore.ingestGroupContext(
        message,
        this.groupContextSettings(),
      );
      const key = JSON.stringify([message.sourceId, message.messageId]);
      const inFlight = this.desktopFollowups.get(key);
      if (context.desktopSessionId || (inFlight && await inFlight)) {
        return { accepted: false, reason: "duplicate" };
      }
      const policy = groupPolicyForMessage(this.config, message);
      if (context.inserted && (!decision.accepted || groupBatchWindowMs(this.config, message) === 0)) {
        const operation = this.tryDesktopGroupFollowup(message, decision, policy);
        this.desktopFollowups.set(key, operation);
        try {
          const followup = await operation;
          if (followup) return followup;
        } finally {
          this.desktopFollowups.delete(key);
        }
      }
      if (!decision.accepted) {
        if (context.inserted && policy?.humanReplySenderIds?.includes(message.senderId)) {
          this.skipAnsweredGroup(this.caseStore.sessionCaseIdFor(message));
        }
        return {
          ...decision,
          contextStored: context.inserted,
        };
      }
    }
    if (!decision.accepted) return decision;
    if (!channelEnabled(this.config, message)) return { accepted: false, reason: "source-disabled" };
    const clean = { ...message, text: decision.text || message.text, explicitSummon: decision.explicitSummon === true };
    const automatic = settings.autoRun ?? this.caseSettings().autoRun !== false;
    // Persist the admission decision before stripping the trigger loses its meaning on restart.
    clean.workerRequested = automatic || clean.explicitSummon;
    clean.draftOnly = !this.autoReply(settings) || (clean.explicitSummon && !this.canAutoSend(clean, settings));
    const owner = this.requesterAccess(clean) === "owner";
    const command = owner ? parseControlCommand(clean.text) : null;
    const ingested = this.caseStore.ingest(clean, clean.text, {
      useActiveSession: owner || Boolean(groupPolicyForMessage(this.config, clean)?.supportInstructions),
    });
    if (!ingested.inserted) {
      return { accepted: false, reason: "duplicate", caseId: ingested.caseId };
    }
    if (command) {
      if (this.paused()) {
        // Consume paused commands without replaying them when workers resume.
        this.caseStore.markControlHandled(ingested.caseId, ingested.messageRow);
        return {
          accepted: true,
          caseId: ingested.caseId,
          queued: false,
          command: command.type,
          reason: "workers-paused",
        };
      }
      const config = this.codexConfigForMessage(clean);
      let stopped = false;
      if (command.type === "stop") stopped = this.stop(ingested.caseId);
      if (commandNeedsIdleWorker(command)) {
        const active = this.runPromises.get(ingested.caseId);
        if (active) await active.catch(() => {});
      }
      const result = await applyControlCommand({
        command,
        caseId: ingested.caseId,
        scopeCaseId: ingested.scopeCaseId,
        caseStore: this.caseStore,
        sessionStore: this.sessionStore,
        config,
        stopped,
        quotaQuery: this.quotaQuery,
      });
      if (result.continueText) {
        clean.text = result.continueText;
        this.caseStore.updateMessageText(
          ingested.caseId,
          ingested.messageRow,
          result.continueText,
        );
        clean.deferToNextRun = true;
      } else {
        const reply = String(result.text || "").trim();
        this.caseStore.markControlHandled(ingested.caseId, ingested.messageRow, {
          discardPending: command.type === "stop" || command.type === "clear",
        });
        const draftId = this.caseStore.addDraft(
          ingested.caseId,
          reply,
          result.model || runtimeOverrides(
            this.caseStore,
            ingested.caseId,
          ).model ||
            config.codexModel,
          {
            triggerMessageId: ingested.messageRow,
            inputCutoffMessageId: this.caseStore.workerSession(
              ingested.caseId,
            )?.last_processed_message_id || 0,
            outputSessionName: this.outputSessionName(
              result.outputCaseId || ingested.caseId,
            ),
          },
        );
        this.caseStore.addProgress(
          ingested.caseId,
          0,
          `控制命令已处理，draft #${draftId} 已生成`,
        );
        if (!clean.draftOnly && this.canAutoSend(clean)) {
          await this.sendDraft(ingested.caseId, draftId, { automatic: true });
        }
        return {
          accepted: true,
          caseId: ingested.caseId,
          queued: false,
          command: command.type,
        };
      }
    }
    await this.sessionStore.append(ingested.caseId, "user", clean.text, ingested.messageRow);
    const autoRun = clean.workerRequested && !settings.workersPaused &&
      channelEnabled(this.config, clean) && !this.held(ingested.caseId);
    if (autoRun) {
      const activeRun = this.running.get(ingested.caseId);
      if (groupBatchWindowMs(this.config, clean) > 0) {
        this.enqueue(ingested.caseId);
        return { accepted: true, caseId: ingested.caseId, queued: true, batched: true };
      }
      const steered = await this.steerFollowup(ingested, clean);
      if (!channelEnabled(this.config, clean)) return { accepted: true, caseId: ingested.caseId, queued: false };
      if (activeRun && !steered) {
        if (this.running.get(ingested.caseId) === activeRun) {
          this.rerun.add(ingested.caseId);
        } else {
          this.enqueue(ingested.caseId);
        }
        this.caseStore.addProgress(
          ingested.caseId,
          0,
          "收到新消息，当前 worker 完成后继续处理",
        );
      } else {
        if (!activeRun) this.enqueue(ingested.caseId);
      }
      if (steered) {
        return {
          accepted: true,
          caseId: ingested.caseId,
          queued: false,
          steered: true,
        };
      }
    }
    return {
      accepted: true,
      caseId: ingested.caseId,
      queued: autoRun,
    };
  }

  async steerFollowup(ingested, clean, { batched = false } = {}) {
    const activeRun = this.running.get(ingested.caseId);
    let steered = false;
    if (
      activeRun &&
      !this.paused() &&
      (!clean.draftOnly || activeRun.draftOnly) &&
      activeRun.acceptingFollowups &&
      !activeRun.controller.signal.aborted &&
      !this.rerun.has(ingested.caseId) &&
      !clean.deferToNextRun &&
      ((!clean.attachments?.length && !clean.reference) ||
        this.provider.supportsMediaSteering === true) &&
      typeof this.provider.steer === "function"
    ) {
      const operation = activeRun.followups.then(async () => {
        if (
          !activeRun.acceptingFollowups ||
          activeRun.controller.signal.aborted ||
          this.rerun.has(ingested.caseId)
        ) return { accepted: false };
        if (activeRun.inputCutoffMessageId() >= ingested.messageRow) return { accepted: true };
        try {
          const message = this.provider.supportsMediaSteering === true
            ? await this.hydrateTelegramMedia(clean)
            : clean;
          if (
            !activeRun.acceptingFollowups ||
            activeRun.controller.signal.aborted ||
            this.running.get(ingested.caseId) !== activeRun
          ) return { accepted: false, reason: "turn-ended" };
          const priorInput = this.caseStore.messageByRowId(ingested.caseId, activeRun.inputCutoffMessageId());
          const contextBefore = message.chatType === "group"
            ? this.caseStore.groupContextBefore.bind(this.caseStore)
            : this.caseStore.privateContextBefore.bind(this.caseStore);
          const conversationContext = await this.hydrateConversationImages(contextBefore(message, {
            ...this.groupContextSettings(), caseId: ingested.caseId,
            sessionId: this.caseStore.workerSession(ingested.caseId)?.codex_session_id,
            afterMessageId: priorInput?.message_id,
            excludeMessageIds: batched ? [] : [clean.messageId],
            includeLaterObserved: batched,
            observedThrough: batched ? Date.now() : undefined,
          }), message);
          const result = await this.provider.steer({
            caseId: ingested.caseId,
            text: clean.text,
            message,
            conversationContext,
            messageId: String(ingested.messageRow),
          });
          if (result?.accepted && !activeRun.controller.signal.aborted) {
            activeRun.includeMessage(ingested.messageRow);
            const sessionId = this.caseStore.workerSession(ingested.caseId)?.codex_session_id;
            if (sessionId) {
              for (const entry of conversationContext) this.caseStore.markGroupContextSteered(entry.message, sessionId);
              if (message.chatType === "group") this.caseStore.markGroupContextSteered(message, sessionId);
            }
            if (this.requesterAccess(message) === "owner") {
              activeRun.ownerMessage = {
                ...message,
                text: [activeRun.ownerMessage?.text,
                  ...conversationContext.filter((entry) => entry.message_id !== message.messageId && this.requesterAccess(entry.message) === "owner").map((entry) => entry.text),
                  message.text].filter(Boolean).join("\n"),
              };
            }
          } else {
            this.rerun.add(ingested.caseId);
          }
          return result;
        } catch (error) {
          this.rerun.add(ingested.caseId);
          return { accepted: false, error: error.message };
        }
      });
      activeRun.followups = operation;
      const result = await operation;
      if (result?.accepted && !activeRun.controller.signal.aborted) {
        steered = true;
        this.caseStore.addProgress(
          ingested.caseId,
          0,
          "新消息已补充到当前 Codex turn",
        );
      } else if (result?.error) {
        this.caseStore.addProgress(
          ingested.caseId,
          0,
          `当前 Codex turn 未接受补充，改为后续处理：${result.error}`,
          "warn",
        );
      }
    }
    return steered;
  }

  skipAnsweredGroup(caseId) {
    if (this.running.has(caseId) || this.forced.has(caseId)) return false;
    const policy = groupPolicyForMessage(this.config, this.caseStore.latestMessage?.(caseId)?.message);
    if (!policy?.humanReplySenderIds?.length) return false;
    const pending = this.caseStore.pendingMessages(caseId,
      this.caseStore.workerSession(caseId)?.last_processed_message_id || 0);
    const latest = pending.at(-1);
    if (!latest ||
        pending.some((entry) => this.requesterAccess(entry.message) === "owner")) return false;
    const answered = this.caseStore.groupContextBefore(latest.message, {
      ...this.groupContextSettings(), limit: 200, caseId,
      afterMessageId: latest.message.messageId, includeLaterObserved: true,
    }).some((entry) => policy.humanReplySenderIds.includes(entry.sender_id) &&
      acceptedMessage(entry.message, this.config, this.chatSettingsForMessage(entry.message)).retainGroupContext === true);
    if (!answered) return false;
    this.stop(caseId);
    this.caseStore.discardPending(caseId, latest.id, "replied");
    this.caseStore.addProgress(caseId, 0, "大号已回复，跳过本批 Worker");
    return true;
  }

  async steerGroupBatch(caseId) {
    const activeRun = this.running.get(caseId);
    while (this.running.get(caseId) === activeRun) {
      const pending = this.automaticTasks(caseId, activeRun.inputCutoffMessageId());
      if (!pending.length) break;
      const access = this.requesterAccess(pending[0].message);
      const boundary = pending.findIndex((entry) => this.requesterAccess(entry.message) !== access);
      const batch = boundary > 0 ? pending.slice(0, boundary) : pending;
      const entry = batch.at(-1);
      const steered = (activeRun.draftOnly || !batch.some(({ message }) => message.draftOnly)) &&
        await this.steerFollowup({ caseId, messageRow: entry.id }, entry.message, { batched: boundary < 0 });
      if (activeRun.controller.signal.aborted || !channelEnabled(this.config, entry.message)) return;
      if (!steered) {
        if (this.running.has(caseId)) this.rerun.add(caseId);
        else this.enqueue(caseId);
        return;
      }
    }
    this.caseStore.setRuntimeSetting(`group_batch_due:${caseId}`, "0");
    this.caseStore.setRuntimeSetting(`group_worker_due:${caseId}`, "0");
  }

  enqueue(caseId, force = false) {
    if (!this.caseStore.caseRow(caseId)) throw new Error("case not found");
    const latest = this.caseStore.latestMessage?.(caseId);
    if (!channelEnabled(this.config, latest?.message)) return { queued: false, reason: "source-disabled" };
    if (!force && this.held(caseId)) return { queued: false, reason: "channel-hold" };
    if (!force && this.skipAnsweredGroup(caseId)) return { queued: false, reason: "human-replied" };
    const policy = groupPolicyForMessage(this.config, latest?.message);
    const windowMs = groupBatchWindowMs(this.config, latest?.message);
    const key = `group_batch_due:${caseId}`;
    if (!force && windowMs > 0) {
      let due = Number(this.caseStore.runtimeSetting(key, "0"));
      if (!due) {
        due = Date.now() + windowMs;
        this.caseStore.setRuntimeSetting(key, String(due));
      }
      const workerKey = `group_worker_due:${caseId}`;
      let workerDue = Number(this.caseStore.runtimeSetting(workerKey, "0"));
      if (!workerDue && policy?.workerDelayMs > 0) {
        workerDue = due - windowMs + Math.max(windowMs, policy.workerDelayMs);
        this.caseStore.setRuntimeSetting(workerKey, String(workerDue));
      }
      if (due > Date.now()) {
        if (!this.batchTimers.has(caseId)) {
          this.batchTimers.set(caseId, setTimeout(() => {
            this.batchTimers.delete(caseId);
            this.enqueue(caseId);
          }, due - Date.now()));
          this.caseStore.addProgress(caseId, 0, `等待 ${windowMs / 1000} 秒合并群消息`);
        }
        return { queued: true, batched: true };
      }
      if (this.running.has(caseId) && !this.paused() && !this.draining) {
        clearTimeout(this.batchTimers.get(caseId));
        this.batchTimers.delete(caseId);
        void this.steerGroupBatch(caseId);
        return { queued: true, batched: true };
      }
      if (workerDue > Date.now()) {
        this.caseStore.markWaiting(caseId);
        if (!this.batchTimers.has(caseId)) {
          this.batchTimers.set(caseId, setTimeout(() => {
            this.batchTimers.delete(caseId);
            this.enqueue(caseId);
          }, workerDue - Date.now()));
          this.caseStore.addProgress(caseId, 0, "合并完成，等待自动启动 Worker；可立即运行或丢弃");
        }
        return { queued: true, waiting: true };
      }
    }
    if (this.batchTimers.has(caseId)) {
      clearTimeout(this.batchTimers.get(caseId));
      this.batchTimers.delete(caseId);
    }
    if (this.running.has(caseId) && windowMs > 0 && !force) {
      this.rerun.add(caseId);
      return { queued: true, batched: true };
    }
    if (this.running.has(caseId) || this.queue.includes(caseId)) {
      return { queued: false, reason: "already-queued" };
    }
    if (force) this.forced.add(caseId);
    this.queue.push(caseId);
    this.caseStore.addProgress(caseId, 0, force ? "人工触发 worker" : "Case 已进入 worker 队列");
    this.drain();
    return { queued: true };
  }

  automaticTasks(caseId, cursor) {
    const pending = this.caseStore.pendingMessages(caseId, cursor);
    if (!pending.length) return [];
    const settings = this.chatSettingsForMessage(pending.at(-1).message);
    if (settings.workersPaused) return [];
    const automatic = settings.autoRun ?? this.caseSettings().autoRun !== false;
    return pending.filter(({ message }) => {
      // Legacy self commands without a recorded queue decision stay available for manual review.
      if (message.workerRequested == null && message.transport === "telegram" &&
          message.direction === "outgoing" && !message.exactSelfChat) return false;
      return message.workerRequested !== false && (automatic || message.explicitSummon === true);
    });
  }

  resumePending() {
    this.suspendDisabled();
    let queued = 0;
    for (const caseId of this.caseStore.pendingCaseIds()) {
      const cursor = this.caseStore.workerSession(caseId)?.last_processed_message_id || 0;
      if (!this.automaticTasks(caseId, cursor).length) continue;
      const result = this.enqueue(caseId);
      if (result.queued) queued += 1;
    }
    return { queued };
  }

  drain() {
    if (this.paused() || this.draining) return;
    const concurrency = Math.max(
      1,
      Math.min(Number(this.caseSettings().workerConcurrency || 2), 8),
    );
    while (this.active < concurrency && this.queue.length) {
      const caseId = this.queue.shift();
      this.active += 1;
      const operation = this.run(caseId, { scheduled: true })
        .catch((error) => {
          this.logger.error("case worker failed", {
            caseId,
            error: error.message,
          });
        })
        .finally(() => {
          if (this.runPromises.get(caseId) === operation) this.runPromises.delete(caseId);
          this.active -= 1;
          this.drain();
        });
      this.runPromises.set(caseId, operation);
    }
  }

  controlCommandForMessage(entry) {
    return this.requesterAccess(entry.message) === "owner"
      ? parseControlCommand(entry.text || entry.message?.text)
      : null;
  }

  latestTaskMessage(caseId) {
    let entry = this.caseStore.latestMessage(caseId);
    const clearedThrough = Number(this.caseStore.runtimeSetting(`context_clear_cursor:${caseId}`, "0"));
    while (entry) {
      if (entry.id <= clearedThrough) return null;
      const command = this.controlCommandForMessage(entry);
      if (!command) return entry;
      // A manual rerun must not restore a task from a cleared context.
      if (command.type === "clear") return null;
      entry = this.caseStore.latestMessage(caseId, { beforeMessageId: entry.id });
    }
    return null;
  }

  addressedGroupIntermediate(caseId, message, text) {
    if (message.transport !== "pad" || message.protocol === "qw_pad" ||
        message.chatType !== "group" || !text.startsWith("@")) return null;
    const source = sourceForMessage(this.config, message);
    const members = [
      message,
      ...this.caseStore.groupContextBefore(message, {
        ...this.groupContextSettings(), caseId, includeLaterObserved: true,
      }).map((entry) => entry.message),
    ];
    const matches = new Map();
    for (const member of members) {
      const id = member.senderId;
      if (!id || id === message.selfId || id === source?.selfId || /@chatroom$/i.test(id)) continue;
      const names = [
        member.senderName,
        this.caseStore.directoryDisplayName(message.sourceId, id),
        source?.mentionDisplayNames?.[id],
      ];
      for (const name of names) {
        if (!name || !text.startsWith(`@${name}`)) continue;
        const rest = text.slice(name.length + 1);
        if (rest && !/^[\s，。！？、；：,.!?;:()（）]/u.test(rest)) continue;
        matches.set(id, { name, text: rest.trimStart() });
      }
    }
    if (matches.size !== 1) return null;
    const [senderId, match] = [...matches][0];
    if (!match.text) return null;
    return {
      message: {
        ...message, senderId, senderName: match.name, replyContext: undefined,
        replyTarget: message.chatId,
      },
      text: match.text,
    };
  }

  async run(caseId, { scheduled = false } = {}) {
    if (this.running.has(caseId)) return;
    const previousSession = this.caseStore.workerSession(caseId);
    const force = this.forced.delete(caseId);
    if (!channelEnabled(this.config, this.caseStore.latestMessage?.(caseId)?.message) ||
        (!force && this.held(caseId))) return;
    if (!force && this.skipAnsweredGroup(caseId)) return;
    const cursor = previousSession?.last_processed_message_id || 0;
    let pending = (scheduled && !force ? this.automaticTasks(caseId, cursor)
      : this.caseStore.pendingMessages(caseId, cursor)).filter((entry) => !this.controlCommandForMessage(entry));
    if (!pending.length && force) {
      const latest = this.latestTaskMessage(caseId);
      if (latest) pending = [latest];
    }
    if (!pending.length) return;
    if (pending.some((entry) => !channelEnabled(this.config, entry.message))) return;
    this.caseStore.setRuntimeSetting?.(`group_batch_due:${caseId}`, "0");
    this.caseStore.setRuntimeSetting?.(`group_worker_due:${caseId}`, "0");
    // Never mix an owner's instructions with support/public requests under the
    // last sender's authority. Process contiguous access scopes in arrival order.
    const access = this.requesterAccess(pending[0].message);
    const boundary = pending.findIndex((entry) => this.requesterAccess(entry.message) !== access);
    if (boundary > 0) {
      pending = pending.slice(0, boundary);
      this.rerun.add(caseId);
    }
    const trigger = pending[pending.length - 1];
    const chatSettings = this.chatSettingsForMessage(trigger.message);
    if (chatSettings.workersPaused || (!force && chatSettings.autoRun === false && !trigger.message.explicitSummon)) return;
    const previousMessage = previousSession?.last_processed_message_id
      ? this.caseStore.messageByRowId(
          caseId,
          previousSession.last_processed_message_id,
        )
      : null;
    const cutoffMessageId = trigger.id;
    let completionCutoffMessageId = cutoffMessageId;
    let replyTargetMessageId = trigger.message.chatType === "group" ? pending[0].id : trigger.id;
    if (force && this.held(caseId)) this.caseStore.setRuntimeSetting(`channel_hold:${caseId}`, "0");
    const session = this.caseStore.startRun(caseId, cutoffMessageId);
    const controller = new AbortController();
    const namedSession = this.caseStore.sessionForTarget(caseId);
    this.running.set(caseId, {
      controller,
      trigger: trigger.message,
      draftOnly: !this.autoReply(chatSettings) || pending.some(({ message }) => message.draftOnly ||
        (message.explicitSummon && !this.canAutoSend(message, chatSettings))),
      sessionScopeCaseId: namedSession?.scope_case_id || caseId,
      sessionName: namedSession?.name || "main",
      labelOutputs: false,
      acceptingFollowups: true,
      followups: Promise.resolve(),
      inputCutoffMessageId: () => completionCutoffMessageId,
      includeMessage(messageRow) {
        const id = Number(messageRow || 0);
        if (!id) return;
        completionCutoffMessageId = Math.max(completionCutoffMessageId, id);
        if (trigger.message.chatType !== "group") {
          replyTargetMessageId = Math.max(replyTargetMessageId, id);
        }
      },
    });
    const currentRun = this.running.get(caseId);
    this.caseStore.addProgress(caseId, session.run_count, "worker 开始处理");
    const liveProgressSeen = new Set();
    const onItem = async (item) => {
      if (controller.signal.aborted) return;
      if (item?.type !== "agent_message") return;
      const text = String(item.text || "").trim();
      if (!text || liveProgressSeen.has(text)) return;
      liveProgressSeen.add(text);
      this.caseStore.addProgress(
        caseId,
        session.run_count,
        text,
        access === "public" ? "live_public" : "live",
      );
      if (item.displayOnly || !channelEnabled(this.config, trigger.message)) return;
      const liveSettings = this.chatSettingsForMessage(trigger.message);
      if (currentRun.draftOnly || liveSettings.workersPaused || !this.autoReply(liveSettings)) return;
      if ((trigger.message.explicitSummon || trigger.message.transport === "telegram") &&
          !this.canAutoSend(trigger.message)) return;
      const recipient = groupPolicyForMessage(this.config, trigger.message)?.intermediateRecipientId;
      let target = trigger.message;
      let output = this.sessionOutputText(caseId, text);
      if (recipient) {
        if (!this.config.policy.ownerSenderIds.has(recipient)) return;
        const autoSend = this.chatSettingsForMessage(trigger.message).autoSend
          ?? (this.caseSettings().autoSend !== false);
        const addressed = autoSend && this.addressedGroupIntermediate(caseId, trigger.message, text);
        if (addressed) {
          target = addressed.message;
          // The transport adds the native mention, including its resolved display name.
          output = this.sessionOutputText(caseId, addressed.text);
        } else {
          target = {
            transport: trigger.message.transport,
            sourceId: trigger.message.sourceId,
            protocol: trigger.message.protocol,
            selfId: trigger.message.selfId,
            chatType: "private",
            chatId: recipient,
            replyTarget: recipient,
          };
        }
      } else {
        if (this.caseSettings().ownerIntermediateItems !== true) return;
        if (this.requesterAccess(trigger.message) !== "owner") return;
        if (!acceptsOwnerIntermediateItems(trigger.message)) return;
      }
      const transport = this.transports[trigger.message.transport];
      if (!transport) return;
      try {
        const outbound = await transport.send(
          target,
          output,
          { automatic: true },
        );
        if (target.chatType === "group") {
          try {
            recordChatOutbound(this.caseStore, target, this.sessionOutputText(caseId, text),
              outbound, "ai", this.groupContextSettings());
          } catch (error) {
            this.logger.error("AI reply could not be added to chat history", { error: error.message });
          }
        }
        this.caseStore.addProgress(
          caseId,
          session.run_count,
          outbound.dryRun ? "中间回复演练发送完成" : "中间回复已发送",
        );
      } catch (error) {
        this.caseStore.addProgress(
          caseId,
          session.run_count,
          `中间回复发送失败：${error.message}`,
          "warn",
        );
        this.logger.warn("intermediate item send failed", {
          caseId,
          error: error.message,
        });
      }
    };
    try {
      const history = await this.sessionStore.history(caseId);
      const currentText = pending
        .map((item) => {
          const text = String(item.text || item.message?.text || "").trim();
          return groupPolicyForMessage(this.config, item.message)?.batchWindowMs > 0
            ? `[${item.message.senderId}] ${text}` : text;
        })
        .filter(Boolean)
        .join("\n");
      const includeLaterObserved =
        boundary < 0 && groupBatchWindowMs(this.config, trigger.message) > 0;
      // Freeze one cutoff before hydration so text and media see the same batch.
      const observedThrough = includeLaterObserved ? Date.now() : undefined;
      const mediaContext = await this.hydrateTelegramMediaContext(
        this.caseStore.mediaContextBefore(trigger.message, {
          caseId,
          observedThrough,
          includeSupportFile: access === "support" && trigger.message.chatType === "group",
          excludeMessageIds: pending.map((item) => item.message_id),
          afterMessageId: this.caseStore.messageByRowId(caseId, Number(
            this.caseStore.runtimeSetting(`context_clear_cursor:${caseId}`, "0"),
          ))?.message_id,
        }),
      );
      const hydratedPending = await this.hydrateTelegramMediaContext(pending);
      const pendingAttachments = hydratedPending.flatMap((item) =>
        Array.isArray(item.message?.attachments) ? item.message.attachments : []
      );
      const currentMessage = {
        ...hydratedPending.at(-1).message,
        text: currentText || trigger.message.text,
        attachments: pendingAttachments.length
          ? pendingAttachments
          : trigger.message.attachments,
      };
      if (access === "owner") currentRun.ownerMessage = currentMessage;
      const contextBefore = trigger.message.chatType === "private"
        ? this.caseStore.privateContextBefore.bind(this.caseStore)
        : this.caseStore.groupContextBefore.bind(this.caseStore);
      const conversationContext = await this.hydrateConversationImages(contextBefore(
        trigger.message,
        {
          ...this.groupContextSettings(),
          caseId,
          sessionId: session.codex_session_id,
          afterMessageId: previousMessage?.message_id || "",
          excludeMessageIds: pending.map((item) => item.message_id),
          includeLaterObserved,
          observedThrough,
        },
      ), currentMessage, mediaContext);
      this.caseStore.addProgress(caseId, session.run_count, "正在生成 draft");
      const providerRequest = {
        caseId,
        conversationTitle: this.caseStore.caseRow(caseId)?.title || "",
        codexSessionId: session.codex_session_id || "",
        message: currentMessage,
        history,
        conversationContext,
        mediaContext,
        supportHistory: access === "support" && trigger.message.chatType === "group"
          ? this.caseStore.supportHistoryBefore(caseId, trigger, pending[0].id,
              this.groupContextSettings().retentionHours)
          : [],
        currentMessageCount: pending.length,
        currentMessageRowIds: pending.map((item) => item.id),
        // The native follow-up keeps trigger and background messages in arrival order.
        followupMessages: includeLaterObserved ? this.caseStore.groupContextBefore(trigger.message, {
          ...this.groupContextSettings(), caseId, sessionId: session.codex_session_id,
          afterMessageId: previousMessage?.message_id || "", includeLaterObserved, observedThrough,
        }).map((entry) => ({ ...entry.message,
          text: pending.find((item) => item.message_id === entry.message_id)?.text || entry.text,
        })) : null,
        desktopSessionId: !force && !currentRun.draftOnly && pending.every(({ message, text }) =>
          message.transport === "pad" && message.chatType === "group" &&
          (String(text || message.text || "").trim() || message.attachments?.length)
        ) ? session.codex_session_id : "",
        ...(currentMessage.chatType === "group" ? {
          currentGroupMessages: pending.map(({ message, text }) => ({
            senderId: message.senderId,
            senderName: message.senderName || this.caseStore.directoryDisplayName(message.sourceId, message.senderId),
            text: text || message.text,
          })),
        } : {}),
        signal: controller.signal,
        onItem,
        onRuntime: (runtime) => {
          this.caseStore.recordProviderRuntime(caseId, session.run_count, runtime);
          if (runtime.sessionId && currentMessage.chatType === "group") {
            for (const entry of conversationContext) this.caseStore.markGroupContextSteered(entry.message, runtime.sessionId);
          }
          if (runtime.archivedSessionId) this.caseStore.addProgress(
            caseId, session.run_count, "原 Codex 会话已归档，已自动建立新会话并补入本地历史", "warn",
          );
        },
        runtimeOverrides: runtimeOverrides(this.caseStore, caseId),
      };
      const maxTransientRetries = Math.max(
        0,
        Number(this.caseSettings().providerTransientRetryMax ?? 1),
      );
      let transientRetryCount = 0;
      let providerResult;
      for (;;) {
        try {
          controller.signal.throwIfAborted();
          providerResult = await this.provider.reply(providerRequest);
          break;
        } catch (error) {
          if (
            controller.signal.aborted ||
            !transientProviderFailure(error) ||
            transientRetryCount >= maxTransientRetries
          ) {
            throw error;
          }
          transientRetryCount += 1;
          const delayMs = Math.max(
            0,
            Number(this.caseSettings().providerTransientRetryDelayMs ?? 1500),
          );
          this.caseStore.addProgress(
            caseId,
            session.run_count,
            `Codex 瞬态连接失败，自动重试 ${transientRetryCount}/${maxTransientRetries}：${error.message}`,
            "warn",
          );
          await waitForRetry(delayMs, controller.signal);
        }
      }
      currentRun.acceptingFollowups = false;
      await currentRun.followups;
      if (providerResult?.desktopFollowup) {
        for (const entry of [...providerRequest.conversationContext, ...pending]) {
          this.caseStore.markGroupContextSteered(entry.message, providerResult.sessionId);
        }
        this.caseStore.finishRun(caseId, "replied", "", cutoffMessageId);
        this.caseStore.addProgress(caseId, session.run_count, "群消息已补充到当前 Codex 桌面轮次");
        return;
      }
      const result = normalizedProviderResult(providerResult);
      const reply = String(result?.text || "").trim();
      const owner = Boolean(currentRun.ownerMessage);
      const artifacts = Array.isArray(result?.artifacts)
        ? result.artifacts.filter((artifact) => owner || access === "support" || isConversationConversion(artifact, trigger.message))
        : [];
      const explicitNoReply =
        result?.noReply === true &&
        !reply &&
        artifacts.length === 0;
      if (!reply && !explicitNoReply) {
        throw new Error("assistant returned no text");
      }
      if (!owner && result?.artifacts?.length > artifacts.length) {
        this.caseStore.addProgress(
          caseId,
          session.run_count,
          "已忽略非 owner 请求中的本地附件",
          "warn",
        );
      }
      if (controller.signal.aborted) throw new Error("worker stopped");
      this.caseStore.recordProviderResult(caseId, result);
      if (explicitNoReply) {
        this.caseStore.addProgress(
          caseId,
          session.run_count,
          "assistant 明确选择静默，本轮不生成或发送回复",
        );
        this.caseStore.finishRun(
          caseId,
          "replied",
          "",
          completionCutoffMessageId,
        );
      } else {
        const draftId = this.caseStore.addDraft(
          caseId,
          reply,
          result.model ||
            this.codexConfigForMessage(currentMessage).codexModel ||
            this.config.assistant.llmModel ||
            this.config.assistant.mode,
          {
            triggerMessageId: replyTargetMessageId,
            inputCutoffMessageId: completionCutoffMessageId,
            artifacts,
            outputSessionName: this.outputSessionName(caseId),
          },
        );
        await this.sessionStore.append(caseId, "assistant", reply);
        this.caseStore.addProgress(caseId, session.run_count, `draft #${draftId} 已生成`);
        this.caseStore.finishRun(
          caseId,
          "draft_ready",
          "",
          completionCutoffMessageId,
        );
        if (!currentRun.draftOnly && this.canAutoSend(trigger.message)) {
          try {
            await this.sendDraft(caseId, draftId, { automatic: true });
          } catch (error) {
            this.caseStore.finishRun(
              caseId,
              "draft_ready",
              error.message,
              completionCutoffMessageId,
            );
            this.caseStore.addProgress(
              caseId,
              session.run_count,
              `draft #${draftId} 自动发送失败，已保留待重试：${error.message}`,
              "warn",
            );
          }
        }
      }
      if (owner && this.afterOwnerRun) {
        try {
          const activation = await this.afterOwnerRun({
            caseId,
            message: currentRun.ownerMessage,
            sourceId: currentRun.ownerMessage.sourceId,
          });
          if (activation?.requested) {
            this.caseStore.addProgress(
              caseId,
              session.run_count,
              `已提交 Webot v${activation.version} 受控激活请求`,
            );
          } else if (activation?.reason === "broker-not-configured") {
            this.caseStore.addProgress(
              caseId,
              session.run_count,
              "Webot 未配置外部更新控制器，未提交自动激活请求",
            );
          } else if (activation?.reason === "waiting-for-idle" ||
                     activation?.reason === "waiting-for-settings") {
            this.caseStore.addProgress(
              caseId,
              session.run_count,
              activation.reason === "waiting-for-idle"
                ? "Webot 激活等待任务空闲，新任务继续正常调度"
                : "Webot 激活等待配置应用完成",
            );
          }
        } catch (error) {
          this.caseStore.addProgress(
            caseId,
            session.run_count,
            `Webot 受控激活请求失败：${error.message}`,
            "warn",
          );
          this.logger.warn("source activation request failed", {
            caseId,
            error: error.message,
          });
        }
      }
    } catch (error) {
      const stopped = controller.signal.aborted;
      const status = stopped ? "stopped" : "failed";
      this.caseStore.addProgress(
        caseId,
        session.run_count,
        stopped ? "worker 已停止" : `worker 失败：${error.message}`,
        stopped ? "warn" : "error",
      );
      this.caseStore.finishRun(
        caseId, status, error.message, currentRun.stopCutoffMessageId || 0,
      );
      if (stopped && this.held(caseId)) this.caseStore.markWaiting(caseId, "stopped");
      if (!stopped) throw error;
    } finally {
      currentRun.acceptingFollowups = false;
      this.running.delete(caseId);
      if (this.rerun.delete(caseId)) this.enqueue(caseId);
    }
  }

  draftSending(caseId, draftId) {
    return this.draftSends.has(`${caseId}:${draftId}`);
  }

  sendDraft(caseId, draftId, options = {}) {
    const key = `${caseId}:${draftId}`;
    const existing = this.draftSends.get(key);
    if (existing) return existing;
    const operation = this.deliverDraft(caseId, draftId, options)
      .catch((error) => {
        this.caseStore.markDraftError(caseId, draftId, error.message);
        throw error;
      })
      .finally(() => this.draftSends.delete(key));
    this.draftSends.set(key, operation);
    return operation;
  }

  async deliverDraft(caseId, draftId, options) {
    const draft = this.caseStore.draft(caseId, draftId);
    if (!draft) throw new Error("draft not found");
    if (draft.status === "sent") return { alreadySent: true };
    if (draft.status === "superseded") return { superseded: true };
    if (draft.status === "discarded") return { discarded: true };
    const target = draft.trigger_message_id
      ? this.caseStore.messageByRowId(caseId, draft.trigger_message_id)
      : this.caseStore.latestMessage(caseId);
    if (!target) throw new Error("case has no reply target");
    const checkChannel = () => {
      if (!channelEnabled(this.config, target.message)) throw new Error("channel is disabled");
      if (options.automatic && !this.canAutoSend(target.message)) throw new Error("自动回复已关闭");
    };
    checkChannel();
    const completedThrough = draft.input_cutoff_message_id
      ? this.caseStore.messageByRowId(caseId, draft.input_cutoff_message_id) || target
      : target;
    const handoffSenders = target.message.transport === "pad" &&
      target.message.chatType === "group" && this.config.pad
      ? sourceForMessage(this.config, target.message)?.groupHandoffSenderIds
      : null;
    if (target.message.chatType === "group" && handoffSenders?.size &&
        this.caseStore.groupHandoffAfter(completedThrough.message, handoffSenders)) {
      this.caseStore.supersedeDraft(caseId, draftId);
      this.caseStore.addProgress(caseId, 0, `draft #${draftId} 已取消：群内已接话`);
      return { superseded: true };
    }
    const transport = this.transports[target.message.transport];
    if (!transport) throw new Error("reply transport is unavailable");
    const artifactOutbounds = [];
    for (const artifact of draft.artifacts || []) {
      checkChannel();
      if (typeof transport.sendArtifact !== "function") {
        throw new Error("reply transport cannot send attachments");
      }
      try {
        artifactOutbounds.push(
          await transport.sendArtifact(target.message, artifact, options),
        );
      } catch (error) {
        error.artifact ||= artifact;
        if (
          options.allowOversizeFallback !== false &&
          oversizedAttachmentFailure(error) &&
          this.requesterAccess(completedThrough.message) === "owner"
        ) {
          try {
            const filename = path.basename(String(
              artifact.filename || artifact.path || "文件",
            ));
            const fallbackText = target.message.transport === "telegram"
              ? `文件 ${filename} 太大，当前 Telegram 发送失败，请手动发送。`
              : `文件 ${filename} 超过微信 64 MiB 限制，包太大无法发送，请手动发送。`;
            const fallbackDraftId = this.caseStore.addDraft(
              caseId,
              fallbackText,
              draft.model,
              {
                triggerMessageId: draft.trigger_message_id,
                inputCutoffMessageId: draft.input_cutoff_message_id,
                outputSessionName:
                  draft.output_session_name || this.outputSessionName(caseId),
              },
            );
            await this.sendDraft(caseId, fallbackDraftId, {
              automatic: options.automatic,
              allowOversizeFallback: false,
            });
            error.fallbackDraftId = fallbackDraftId;
            error.fallbackSent = true;
          } catch (fallbackError) {
            error.fallbackError = fallbackError;
          }
        }
        throw error;
      }
    }
    const markCompleted = (
      this.caseSettings().ownerIntermediateItems === true &&
      this.requesterAccess(target.message) === "owner" &&
      acceptsOwnerIntermediateItems(target.message) &&
      !parseControlCommand(target.message.text)
    );
    const outboundText = this.sessionOutputText(
        caseId,
        markCompleted ? completedDraftText(draft.text) : draft.text,
        draft.output_session_name || this.outputSessionName(caseId),
    );
    checkChannel();
    const textOutbound = await transport.send(target.message, outboundText, options);
    const outbound = {
      ok: true,
      dryRun:
        Boolean(textOutbound?.dryRun) &&
        artifactOutbounds.every((item) => item?.dryRun),
      text: textOutbound,
      artifacts: artifactOutbounds,
    };
    if (target.message.transport === "xianyu" && outbound.dryRun) {
      this.caseStore.addProgress(caseId, 0, `draft #${draftId} 演练完成，尚未真实发送`);
      return outbound;
    }
    this.caseStore.markSent(caseId, draftId, outbound);
    try {
      recordChatOutbound(this.caseStore, target.message, outboundText, textOutbound, "ai", this.groupContextSettings());
    } catch (error) {
      this.logger.error("AI reply could not be added to chat history", { error: error.message });
    }
    this.caseStore.addProgress(
      caseId,
      0,
      outbound.dryRun ? `draft #${draftId} 演练发送完成` : `draft #${draftId} 已发送`,
    );
    return outbound;
  }

  stop(caseId) {
    clearTimeout(this.batchTimers.get(caseId));
    this.batchTimers.delete(caseId);
    this.caseStore.setRuntimeSetting?.(`group_batch_due:${caseId}`, "0");
    this.caseStore.setRuntimeSetting?.(`group_worker_due:${caseId}`, "0");
    this.queue = this.queue.filter((queuedCaseId) => queuedCaseId !== caseId);
    this.rerun.delete(caseId);
    this.forced.delete(caseId);
    const controller = this.running.get(caseId);
    if (!controller) return false;
    controller.controller.abort();
    return true;
  }

  async clearContext(caseId) {
    if (!this.caseStore.caseRow(caseId)) throw new Error("case not found");
    if (this.running.has(caseId)) throw new Error("请先停止 Worker，再清除上下文。");
    this.stop(caseId);
    const result = await applyControlCommand({
      command: { type: "clear", action: "reset" },
      caseId, caseStore: this.caseStore, sessionStore: this.sessionStore,
      config: this.codexConfigForMessage(
        this.caseStore.latestMessage(caseId)?.message || {},
      ),
    });
    this.caseStore.addProgress(caseId, 0, "后台 Clear：上下文与模型/effort 覆盖已清除，已恢复默认模型");
    return result;
  }

  discardCase(caseId) {
    const row = this.caseStore.caseRow(caseId);
    if (!row) throw new Error("case not found");
    if (this.running.has(caseId)) throw new Error("Worker 已启动，请先刷新状态。");
    const latest = this.caseStore.latestMessage(caseId);
    if (!latest || (!["new", "waiting"].includes(row.status) &&
        !Number(this.caseStore.runtimeSetting(`group_worker_due:${caseId}`, "0")))) {
      throw new Error("当前 case 不在等待运行，请刷新状态。");
    }
    this.stop(caseId);
    this.caseStore.discardPending(caseId, row.last_message_id);
    this.caseStore.addProgress(caseId, 0, "已丢弃本批待处理消息；历史上下文保留，可手动重新运行");
    return { text: "已丢弃本批待处理消息" };
  }

  queuedCaseIds() {
    return [...new Set([...this.queue, ...this.rerun, ...this.batchTimers.keys(),
      ...this.caseStore.pendingCaseIds()])].filter((caseId) => !this.running.has(caseId));
  }

  discardQueue() {
    if (!this.paused()) throw new Error("请先关闭 Workers，再丢弃排队任务。");
    const discardedCaseIds = this.queuedCaseIds();
    for (const caseId of discardedCaseIds) {
      const latest = this.caseStore.latestMessage(caseId);
      this.stop(caseId);
      if (latest) this.caseStore.discardPending(caseId, latest.id);
      this.caseStore.addProgress(caseId, 0, "后台 Discard：已丢弃排队任务；历史上下文保留，可手动重新运行");
    }
    return { discardedCaseIds, workers: this.status() };
  }

  resetSession(caseId) {
    if (this.running.has(caseId)) {
      throw new Error("cannot reset a running case");
    }
    return this.caseStore.resetCodexSession(caseId);
  }

  stopAll() {
    for (const timer of this.batchTimers.values()) clearTimeout(timer);
    this.batchTimers.clear();
    // A discarded manager must not later resume from an old restart lease.
    this.queue = [];
    this.rerun.clear();
    this.forced.clear();
    this.idleDrain?.release();
    for (const run of this.running.values()) run.controller.abort();
  }

  status() {
    return {
      paused: this.paused(),
      autoReply: this.autoReply(),
      draining: this.draining,
      active: this.active,
      queued: new Set([...this.queue, ...this.rerun, ...this.batchTimers.keys()]).size,
      discardable: this.queuedCaseIds().length,
      runningCaseIds: [...this.running.keys()],
      stopRunningSupported: true,
    };
  }
}
