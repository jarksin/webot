import { ASSISTANT_PROMPTS, assistantPrompts } from "../src/assistant-prompts.js";
import { copyText } from "./chat/utils.js";
import {
  Activity,
  BookOpen,
  Cloud,
  ContactRound,
  Copy,
  Eye,
  Eraser,
  FileText,
  Inbox,
  MessageSquare,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Save,
  Send,
  Settings,
  Sparkles,
  SquarePen,
  Trash2,
  UserRound,
  Users,
  createIcons,
} from "lucide";

const iconSet = {
  Activity,
  BookOpen,
  Cloud,
  ContactRound,
  Copy,
  Eye,
  Eraser,
  FileText,
  Inbox,
  MessageSquare,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Save,
  Send,
  Settings,
  Sparkles,
  SquarePen,
  Trash2,
  UserRound,
  Users,
};

const views = {
  chat: ["CHAT", "聊天"],
  "chat-settings": ["CHAT", "全局聊天设置"],
  cases: ["CASES", "消息 Case"],
  captured: ["MONITOR", "All Captured"],
  directory: ["DIRECTORY", "微信 ID 目录"],
  knowledge: ["KNOWLEDGE", "知识库"],
  settings: ["CONFIG", "账号设置"],
};

let chatAccounts = [];
let activeChatAccountKey = "";

let activeView = views[location.hash.slice(1)]
  ? location.hash.slice(1)
  : "chat";
let settings = null;
let status = null;
let selectedSource = 0;
let selectedSourceInitialized = false;
let dirty = false;
let cases = [];
let workers = {};
let selectedCase = null;
let casePage = 0;
let caseTotal = 0;
let caseHasMore = false;
const casePageSize = 50;
const caseListWidthStorageKey = "webot-case-list-width";
const caseListDefaultWidth = 300;
const caseListMinWidth = 240;
const caseListMaxWidth = 520;
const caseDetailMinWidth = 420;
const caseResizerWidth = 8;
const caseSessionSelectionStorageKey = "webot-case-session-selections";
const pageRuntimeRevision =
  document.querySelector('meta[name="webot-runtime-revision"]')?.content || "";
let runtimeUpdateNoticeRevision = "";
let restartStartedAt = null;
let restartExpectedRevision = "";
const caseHistoryExpanded = new Map();
const caseViewStates = new Map();
const caseSessionSelections = new Map();
let caseSelectionLoading = 0;
let caseSelectionRequest = 0;
let caseListResizing = false;
let casePointerSelecting = false;
let caseWorkspaceResizeObserver = null;
let agentDocument = null;
let agentDirty = false;
let settingsScope = "account";
let accountSettingsTab = "ingress";
const accountAgentDocs = new Map();
let accountAgentDirty = false;
let accountBackendTesting = false;
let accountBackendTestResult = null;
const settingsFoldOpen = new Set(["assistant"]);
let knowledgeDocuments = [];
let selectedKnowledge = null;
let knowledgeDirty = false;
let knowledgeMode = "source";
let directoryEntries = [];
let directoryQuery = "";
let directoryType = "";
let directorySource = "";
let directorySyncing = false;
let directorySyncMessage = "";
let directorySyncTone = "";
let capturedMessages = [];
let capturedPage = 0;
let capturedTotal = 0;
let capturedHasMore = false;
const capturedPageSize = 100;
let capturedSource = "";
let capturedChatType = "";
let capturedResult = "";
let capturedQuery = "";
const capturedReplaying = new Set();

const content = document.querySelector("#content");
const notice = document.querySelector("#notice");
const saveState = document.querySelector("#save-state");

try {
  const storedSelections = JSON.parse(
    window.localStorage.getItem(caseSessionSelectionStorageKey) || "{}",
  );
  if (storedSelections && typeof storedSelections === "object") {
    for (const [rootCaseId, targetCaseId] of Object.entries(storedSelections)) {
      if (rootCaseId && targetCaseId) {
        caseSessionSelections.set(rootCaseId, String(targetCaseId));
      }
    }
  }
} catch {
  // A blocked or malformed localStorage value should not prevent the console from loading.
}

function persistCaseSessionSelections() {
  try {
    window.localStorage.setItem(
      caseSessionSelectionStorageKey,
      JSON.stringify(Object.fromEntries(caseSessionSelections)),
    );
  } catch {
    // Session selection remains available for this page even when storage is unavailable.
  }
}

function rememberCaseSessionSelection(item) {
  const namedSession = item?.namedSession;
  const rootCaseId = namedSession?.scopeCaseId || item?.case_id || "";
  const targetCaseId = item?.case_id || "";
  if (!rootCaseId || !targetCaseId) return;
  caseSessionSelections.set(rootCaseId, targetCaseId);
  persistCaseSessionSelections();
}

function icons() {
  createIcons({ icons: iconSet, attrs: { "stroke-width": 1.8 } });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function listText(value) {
  return (Array.isArray(value) ? value : []).join("\n");
}

function parseList(value) {
  return [
    ...new Set(
      String(value || "")
        .split(/[,;\n]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function time(value) {
  if (!value) return "尚无";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(value));
}

function countText(value) {
  return new Intl.NumberFormat("zh-CN").format(Number(value || 0));
}

function costText(value, hasUsage = false) {
  if (value == null || !Number.isFinite(Number(value))) {
    return hasUsage ? "无法估算" : "$0.0000";
  }
  const amount = Number(value);
  return `$${amount.toFixed(amount >= 100 ? 2 : 4)}`;
}

function badge(label, tone = "") {
  return `<span class="badge ${tone}"><span class="status-dot ${tone === "good" ? "ok" : ""}"></span>${escapeHtml(label)}</span>`;
}

function showNotice(message, isError = false) {
  notice.textContent = message;
  notice.classList.toggle("error", isError);
  notice.classList.remove("hidden");
  window.clearTimeout(showNotice.timer);
  showNotice.timer = window.setTimeout(() => notice.classList.add("hidden"), 4200);
}

function renderMarkdown(value) {
  const lines = String(value || "").split(/\r?\n/);
  const output = [];
  let inCode = false;
  let code = [];
  for (const line of lines) {
    if (/^```/.test(line)) {
      if (inCode) {
        output.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = [];
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      output.push(`<h${level}>${escapeHtml(heading[2])}</h${level}>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      output.push(`<p class="preview-list">• ${escapeHtml(line.replace(/^\s*[-*]\s+/, ""))}</p>`);
    } else if (line.trim()) {
      output.push(`<p>${escapeHtml(line)}</p>`);
    }
  }
  if (code.length) {
    output.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  }
  return output.join("") || `<div class="empty compact"><div>暂无内容</div></div>`;
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const body = await response.json();
  // Status reports channel health in ok; an offline channel is still a valid snapshot.
  const degradedStatus = url === "/api/admin/status" && body.ok === false;
  if (!response.ok || (body.ok === false && !degradedStatus)) {
    throw new Error(body.error || `HTTP ${response.status}`);
  }
  return body;
}

function sourceStatus(source) {
  if (isTelegram(source)) return status?.telegramSources?.find((item) => item.id === source.id);
  return status?.padSources?.find((item) => item.id === source.id);
}

function accountSources() {
  return [...settings.pad.sources, ...(settings.telegram?.sources || [])];
}

function isTelegram(source) {
  return settings.telegram?.sources?.includes(source);
}

function accountDocKey(source) {
  return isTelegram(source) ? `telegram:${source.id}` : source.id;
}

function accountIdentity(source) {
  return isTelegram(source)
    ? `Telegram · ${sourceStatus(source)?.bridge?.selfId || source.verifiedId || source.id}`
    : source.selfId || "未填写 wxid";
}

function caseTone(value) {
  if (value === "replied") return "good";
  if (value === "failed" || value === "stopped") return "bad";
  if (value === "running" || value === "draft_ready") return "warn";
  return "";
}

function caseStatusLabel(value) {
  return {
    new: "待处理",
    waiting: "等待运行",
    discarded: "已丢弃",
    running: "处理中",
    draft_ready: "待发送",
    replied: "已回复",
    failed: "失败",
    stopped: "已停止",
    draft: "草稿",
    sending: "发送中",
    sent: "已发送",
  }[value] || value || "未运行";
}

function caseRootId(item) {
  return item?.namedSession?.scopeCaseId || item?.case_id || "";
}

function caseSessionTarget(item) {
  const options = item.caseSessionOptions || [];
  const rootCaseId = caseRootId(item);
  const stored = caseSessionSelections.get(rootCaseId);
  if (stored && options.some((option) => option.targetCaseId === stored && option.exists)) {
    return stored;
  }
  if (stored) {
    caseSessionSelections.delete(rootCaseId);
    persistCaseSessionSelections();
  }
  if (
    selectedCase &&
    caseRootId(selectedCase) === rootCaseId &&
    options.some((option) => option.targetCaseId === selectedCase.case_id)
  ) {
    return selectedCase.case_id;
  }
  return (
    options.find((option) => option.active && option.exists)?.targetCaseId ||
    options.find((option) => option.key === "main" && option.exists)?.targetCaseId ||
    item.case_id
  );
}

function caseSessionSummary(item, targetCaseId) {
  return (
    (item.caseSessionOptions || []).find(
      (option) => option.targetCaseId === targetCaseId,
    ) || null
  );
}

function captureCaseViewState() {
  if (!selectedCase) return;
  const scroll = document.querySelector(".case-detail-scroll");
  const panels = [...document.querySelectorAll("[data-case-panel]")];
  caseViewStates.set(selectedCase.case_id, {
    scrollTop: scroll?.scrollTop || 0,
    knownPanels: panels.map((panel) => panel.dataset.casePanel),
    openPanels: panels
      .filter((panel) => panel.open)
      .map((panel) => panel.dataset.casePanel),
  });
}

function panelOpen(caseId, panel, fallback = false) {
  const state = caseViewStates.get(caseId);
  if (!state?.knownPanels?.includes(panel)) return fallback;
  return state.openPanels.includes(panel);
}

function restoreCaseViewState(caseId) {
  const state = caseViewStates.get(caseId);
  const scroll = document.querySelector(".case-detail-scroll");
  if (!state || !scroll) return;
  requestAnimationFrame(() => {
    scroll.scrollTop = state.scrollTop;
  });
}

function renderCaseDetail(item) {
  const session = item.workerSession || {};
  const window = item.displayWindow || {};
  const running = session.status === "running";
  const discardable = !running && (item.scheduledRunAt || ["new", "waiting"].includes(item.status));
  const schedule = item.channelDisabled ? "通道已停用，无法运行或发送"
    : item.channelHeld ? "历史任务已隔离，需手动运行或丢弃"
    : item.scheduledRunAt && !running ? `自动运行：${time(item.scheduledRunAt)}` : "";
  const liveProgress = (item.progress || []).filter(
    (entry) => entry.level === "live",
  );
  const progressPanel = "codex-progress";
  const inputTokens = Number(session.input_tokens || 0);
  const cachedInputTokens = Number(session.cached_input_tokens || 0);
  const cacheWriteInputTokens = Number(
    session.cache_write_input_tokens || 0,
  );
  const outputTokens = Number(session.output_tokens || 0);
  const reasoningTokens = Number(session.reasoning_output_tokens || 0);
  const totalTokens = Number(
    session.total_tokens || inputTokens + outputTokens,
  );
  const hasUsage = totalTokens > 0;
  const windowText = [
    `消息 ${Number(window.messageShown || item.messages?.length || 0)} / ${Number(window.messageTotal || item.messages?.length || 0)}`,
    `草稿 ${Number(window.draftShown || item.drafts?.length || 0)} / ${Number(window.draftTotal || item.drafts?.length || 0)}`,
  ].join(" · ");
  return `
    <div class="case-detail-head">
      <div class="case-detail-title">
        <h2>${escapeHtml(item.title)}</h2>
        ${item.namedSession
          ? `<span class="case-session-label">Session: ${escapeHtml(item.namedSession.name)}${item.namedSession.active ? " · active" : ""}</span>`
          : ""}
        <p class="mono">${escapeHtml(item.case_id)} <button class="button secondary icon-only compact-button" data-action="copy-case-id" data-case-id="${escapeHtml(item.case_id)}" title="复制 Case ID" aria-label="复制 Case ID"><i data-lucide="copy"></i></button></p>
        <p class="case-run-schedule" ${schedule ? "" : "hidden"}>${schedule}</p>
      </div>
      <div class="inline-actions" data-run-state="${running}:${item.scheduledRunAt || 0}:${Boolean(discardable)}:${Boolean(item.channelDisabled)}">
        <button class="button secondary" data-action="clear-case" data-case-id="${escapeHtml(item.case_id)}" ${running ? 'disabled title="请先停止 Worker"' : ''}><i data-lucide="eraser"></i><span>Clear</span></button>
        ${running
          ? `<button class="button danger" data-action="stop-case" data-case-id="${escapeHtml(item.case_id)}">停止 Worker</button>`
          : `<button class="button secondary" data-action="run-case" data-case-id="${escapeHtml(item.case_id)}" ${item.channelDisabled ? "disabled" : ""}><i data-lucide="play"></i><span>立即运行</span></button>`}
        ${discardable ? `<button class="button danger" data-action="discard-case" data-case-id="${escapeHtml(item.case_id)}">丢弃</button>` : ""}
      </div>
    </div>
    <section class="codex-session-summary" aria-label="Codex Session 信息">
      <div class="codex-session-summary-grid">
        <div class="codex-session-stat codex-session-id">
          <span>Codex Session</span>
          <strong class="mono" title="${escapeHtml(session.codex_session_id || "")}">${escapeHtml(session.codex_session_id || "尚未创建")}</strong>
        </div>
        <div class="codex-session-stat">
          <span>下次使用模型${item.nextRuntime?.modelSource === "session" ? " · 会话覆盖" : ""}</span>
          <strong>${escapeHtml(item.nextRuntime?.model || item.runtimeError || "未配置")}</strong>
        </div>
        <div class="codex-session-stat">
          <span>上次运行模型</span>
          <strong>${escapeHtml(session.model || "未记录")}</strong>
        </div>
        <div class="codex-session-stat">
          <span>Effort</span>
          <strong>${escapeHtml(session.reasoning_effort || "default")}</strong>
        </div>
        <div class="codex-session-stat">
          <span>模型请求</span>
          <strong>${countText(session.request_count)}</strong>
        </div>
        <div class="codex-session-stat codex-token-stat">
          <span>Session Token</span>
          <strong>${countText(totalTokens)}</strong>
          <small>输入 ${countText(inputTokens)} · 缓存 ${countText(cachedInputTokens)} · 写缓存 ${countText(cacheWriteInputTokens)} · 输出 ${countText(outputTokens)} · 推理 ${countText(reasoningTokens)}</small>
        </div>
        <div class="codex-session-stat">
          <span>估算消费</span>
          <strong>${costText(session.estimated_cost_usd, hasUsage)}</strong>
        </div>
      </div>
    </section>
    <div class="case-detail-scroll">
      <div class="case-window">
        <span>${escapeHtml(windowText)}</span>
        ${(window.messageTruncated || window.draftTruncated || window.progressTruncated || window.expanded)
          ? `<button class="button secondary compact-button" data-action="case-history" data-case-id="${escapeHtml(item.case_id)}" data-expanded="${window.expanded ? "1" : "0"}">${window.expanded ? "收起历史" : "展开历史"}</button>`
          : ""}
      </div>
      ${item.last_error ? `<div class="case-error">${escapeHtml(item.last_error)}</div>` : ""}
      ${(running || liveProgress.length)
        ? `<details class="case-panel codex-progress-panel" data-case-panel="${progressPanel}" ${panelOpen(item.case_id, progressPanel, running) ? "open" : ""}>
            <summary>
              <span><strong>Codex Live Progress</strong><small>${liveProgress.length ? `${liveProgress.length} updates` : "waiting for first update"}</small></span>
              ${badge(running ? "running" : "last run", running ? "warn" : "")}
            </summary>
            <div class="case-panel-body codex-progress-list">
              ${liveProgress.length
                ? liveProgress.map((entry) => `
                    <div class="codex-progress-item">
                      <div class="codex-progress-meta">
                        <span>${time(entry.created_at)}</span>
                        <code>run ${Number(entry.run_count || 0)} · #${Number(entry.id || 0)}</code>
                      </div>
                      <p>${escapeHtml(entry.message)}</p>
                    </div>
                  `).join("")
                : `<div class="case-muted">Worker 已启动，等待 Codex 第一条中间进展。</div>`}
            </div>
          </details>`
        : ""}
      <div class="case-section-head"><h3>回复草稿</h3><span>${Number(window.draftTotal || item.drafts?.length || 0)} 条</span></div>
      <div class="draft-list">
        ${(item.drafts || []).map((draft) => {
          const panel = `draft-${draft.id}`;
          return `
          <details class="case-panel draft-panel" data-case-panel="${panel}" ${panelOpen(item.case_id, panel) ? "open" : ""}>
            <summary>
              <span><strong>${draft.status === "sent" ? "已发送回复" : "回复草稿"} #${Number(draft.id)}</strong><small>${escapeHtml(draft.model || "未记录模型")} · ${time(draft.created_at)}</small></span>
              ${badge(caseStatusLabel(draft.status), draft.status === "sent" ? "good" : "warn")}
            </summary>
            <div class="case-panel-body">
              <div class="draft-actions">
                <span>${draft.sent_at ? `发送于 ${time(draft.sent_at)}` : draft.status === "sending" ? "等待发送确认" : "尚未发送"}</span>
                ${draft.status === "draft" && !item.channelDisabled ? `<button class="button primary" data-action="send-draft" data-case-id="${escapeHtml(item.case_id)}" data-draft-id="${Number(draft.id)}"><i data-lucide="send"></i><span>发送</span></button>` : ""}
              </div>
              <div class="draft-text"><span class="draft-done-marker">[done]</span>${escapeHtml(draft.text)}</div>
            </div>
          </details>`;
        }).join("") || `<div class="case-muted">暂无 draft</div>`}
      </div>
      <details class="case-panel message-panel" data-case-panel="messages" ${panelOpen(item.case_id, "messages") ? "open" : ""}>
        <summary>
          <span><strong>消息上下文</strong><small>${Number(window.messageShown || item.messages?.length || 0)} / ${Number(window.messageTotal || item.messages?.length || 0)} 条</small></span>
          ${badge(`${Number(window.messageTotal || item.messages?.length || 0)} 条`)}
        </summary>
        <div class="case-panel-body message-list">
          ${(item.messages || []).map((message) => `
            <div class="message-row ${message.direction === "outgoing" ? "outgoing" : ""}">
              <div><strong>${escapeHtml(message.sender_name || message.sender_id)}</strong><span>${time(message.timestamp)}</span></div>
              <p>${escapeHtml(message.text)}</p>
            </div>
          `).join("") || `<div class="case-muted">暂无消息</div>`}
        </div>
      </details>
    </div>`;
}

function caseWorkspaceHtml() {
  const start = caseTotal ? casePage * casePageSize + 1 : 0;
  const end = caseTotal ? Math.min(start + cases.length - 1, caseTotal) : 0;
  return `
    <div class="case-workspace">
      <section class="case-list-pane">
        <div class="case-toolbar">
          <div>
            <strong>${caseTotal} 个 Case</strong>
            <span>${Number(workers.active || 0)} 运行 · ${Number(workers.queued || 0)} 排队</span>
          </div>
        </div>
        <div class="case-list">
          ${cases.map((item) => {
            const targetCaseId = caseSessionTarget(item);
            const summary = caseSessionSummary(item, targetCaseId);
            const itemStatus = summary?.caseStatus || item.status;
            const active = selectedCase && caseRootId(selectedCase) === item.case_id;
            const sessionOptions = item.caseSessionOptions || [];
            return `
              <div class="case-item ${active ? "active" : ""}">
                <button class="case-item-main" data-case-select="${escapeHtml(targetCaseId)}">
                  <span class="case-item-head"><strong>${escapeHtml(item.title)}</strong>${badge(caseStatusLabel(itemStatus), caseTone(itemStatus))}</span>
                  <span class="case-preview">${escapeHtml(summary?.lastMessage || item.last_message || "")}</span>
                  <span class="case-meta">${escapeHtml(item.source_name)} · ${time(summary?.lastMessageAt || item.last_message_at)} · ${Number(summary?.draftCount ?? item.draft_count ?? 0)} drafts</span>
                </button>
                ${sessionOptions.length > 1
                  ? `<label class="case-session-control">
                      <span>Session</span>
                      <select class="case-session-select" data-case-session="${escapeHtml(item.case_id)}" aria-label="${escapeHtml(item.title)} Session">
                        ${sessionOptions.map((option) => `
                          <option value="${escapeHtml(option.targetCaseId)}" ${option.targetCaseId === targetCaseId ? "selected" : ""} ${option.exists ? "" : "disabled"}>
                            ${escapeHtml(option.name)}${option.active ? " · active" : ""}${option.caseStatus ? ` · ${escapeHtml(caseStatusLabel(option.caseStatus))}` : ""}
                          </option>
                        `).join("")}
                      </select>
                    </label>`
                  : ""}
              </div>`;
          }).join("") || `<div class="empty compact"><div>尚无微信 Case</div></div>`}
        </div>
        <div class="case-pagination">
          <button class="button secondary compact-button" data-action="case-prev" ${casePage <= 0 ? "disabled" : ""}>上一页</button>
          <span>${start}-${end} / ${caseTotal}</span>
          <button class="button secondary compact-button" data-action="case-next" ${caseHasMore ? "" : "disabled"}>下一页</button>
        </div>
      </section>
      <div
        class="case-resizer"
        data-case-resizer
        role="separator"
        aria-label="调整 Case 列表宽度"
        aria-orientation="vertical"
        aria-valuemin="${caseListMinWidth}"
        aria-valuemax="${caseListMaxWidth}"
        tabindex="0"
      ></div>
      <section class="case-detail-pane">
        ${selectedCase
          ? renderCaseDetail(selectedCase)
          : `<div class="empty case-empty"><div><i data-lucide="inbox"></i><div>选择一个 Case</div></div></div>`}
      </section>
    </div>`;
}

function renderCases() {
  content.innerHTML = caseWorkspaceHtml();
}

function storedCaseListWidth() {
  try {
    return Number(window.localStorage.getItem(caseListWidthStorageKey)) || caseListDefaultWidth;
  } catch {
    return caseListDefaultWidth;
  }
}

function caseListWidthBounds(workspace) {
  const available = workspace.clientWidth - caseResizerWidth - caseDetailMinWidth;
  return {
    min: caseListMinWidth,
    max: Math.max(caseListMinWidth, Math.min(caseListMaxWidth, available)),
  };
}

function setCaseListWidth(workspace, width, persist = false) {
  const bounds = caseListWidthBounds(workspace);
  const nextWidth = Math.round(
    Math.min(bounds.max, Math.max(bounds.min, Number(width) || caseListDefaultWidth)),
  );
  workspace.style.setProperty("--case-list-width", `${nextWidth}px`);
  const resizer = workspace.querySelector("[data-case-resizer]");
  if (resizer) {
    resizer.setAttribute("aria-valuenow", String(nextWidth));
    resizer.setAttribute("aria-valuemax", String(bounds.max));
  }
  if (persist) {
    try {
      window.localStorage.setItem(caseListWidthStorageKey, String(nextWidth));
    } catch {
      // The layout remains adjustable when browser storage is unavailable.
    }
  }
  return nextWidth;
}

function initializeCaseResize() {
  caseWorkspaceResizeObserver?.disconnect();
  caseWorkspaceResizeObserver = null;
  const workspace = content.querySelector(".case-workspace");
  const resizer = workspace?.querySelector("[data-case-resizer]");
  if (!workspace || !resizer || window.matchMedia("(max-width: 680px)").matches) return;

  setCaseListWidth(workspace, storedCaseListWidth());
  let pointerId = null;

  const finishResize = () => {
    if (pointerId === null) return;
    pointerId = null;
    caseListResizing = false;
    workspace.classList.remove("resizing");
    document.body.classList.remove("case-resizing");
    setCaseListWidth(
      workspace,
      Number.parseInt(workspace.style.getPropertyValue("--case-list-width"), 10),
      true,
    );
  };

  resizer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    pointerId = event.pointerId;
    caseListResizing = true;
    workspace.classList.add("resizing");
    document.body.classList.add("case-resizing");
    resizer.setPointerCapture(pointerId);
  });
  resizer.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointerId) return;
    setCaseListWidth(workspace, event.clientX - workspace.getBoundingClientRect().left);
  });
  resizer.addEventListener("pointerup", finishResize);
  resizer.addEventListener("pointercancel", finishResize);
  resizer.addEventListener("dblclick", () => {
    setCaseListWidth(workspace, caseListDefaultWidth, true);
  });
  resizer.addEventListener("keydown", (event) => {
    const current = Number.parseInt(
      workspace.style.getPropertyValue("--case-list-width"),
      10,
    );
    const bounds = caseListWidthBounds(workspace);
    let nextWidth = current;
    if (event.key === "ArrowLeft") nextWidth -= 16;
    else if (event.key === "ArrowRight") nextWidth += 16;
    else if (event.key === "Home") nextWidth = bounds.min;
    else if (event.key === "End") nextWidth = bounds.max;
    else return;
    event.preventDefault();
    setCaseListWidth(workspace, nextWidth, true);
  });

  caseWorkspaceResizeObserver = new ResizeObserver(() => {
    setCaseListWidth(workspace, storedCaseListWidth());
  });
  caseWorkspaceResizeObserver.observe(workspace);
}

function field(label, id, value, options = {}) {
  const full = options.full ? " full" : "";
  const type = options.type || "text";
  const note = options.note ? `<small>${escapeHtml(options.note)}</small>` : "";
  if (options.textarea) {
    return `<div class="field${full}"><label for="${id}"><span>${label}</span>${note}</label><textarea id="${id}" data-dirty>${escapeHtml(value)}</textarea></div>`;
  }
  return `<div class="field${full}"><label for="${id}"><span>${label}</span>${note}</label><input class="input" id="${id}" type="${type}" value="${escapeHtml(value)}" ${options.placeholder ? `placeholder="${escapeHtml(options.placeholder)}"` : ""} data-dirty></div>`;
}

function toggle(label, id, checked, detail) {
  return `<div class="toggle-row"><div class="toggle-copy"><strong>${label}</strong><span>${detail}</span></div><label class="switch"><input id="${id}" type="checkbox" ${checked ? "checked" : ""} data-dirty><span></span></label></div>`;
}

function backendModeLabel(mode) {
  return {
    codex: "本机 Codex",
    antigravity: "Antigravity CLI",
    "openai-compatible": "API Key",
    webhook: "Webhook",
    echo: "Echo",
  }[mode] || mode || "继承全局";
}

function accountReplyModeValue(assistant = {}) {
  if (assistant.autoRun === false) return "manual";
  if (assistant.autoRun === true && assistant.autoSend === false) return "draft";
  if (assistant.autoRun === true && assistant.autoSend === true) return "auto";
  return "";
}

function settingsRailMarkup(sources) {
  const indexed = sources.map((item, index) => {
    const st = sourceStatus(item);
    const connected = Boolean(st?.websocket?.connected || st?.bridge?.connected);
    const score = item.enabled && connected ? 0 : item.enabled ? 1 : 2;
    return { item, index, connected, score };
  }).sort((a, b) => a.score - b.score || a.index - b.index);
  const globalMode = backendModeLabel(settings.assistant?.mode);
  return `
    <aside class="settings-rail">
      <div class="settings-rail-head">
        <div>
          <strong>客服账号</strong>
          <small>${sources.length} 个接入实例</small>
        </div>
        <div class="inline-actions">
          <button class="button secondary compact-button" data-action="add-source" title="添加微信或企业微信"><i data-lucide="plus"></i><span>微信</span></button>
          <button class="button secondary compact-button" data-action="add-telegram" title="添加 Telegram 账号"><i data-lucide="plus"></i><span>TG</span></button>
        </div>
      </div>
      <div class="settings-rail-list">
        ${indexed.map(({ item, index, connected }) => {
          const active = settingsScope === "account" && index === selectedSource;
          const dot = !item.enabled ? "is-disabled" : connected ? "is-online" : "is-idle";
          const modeText = item.assistant?.mode ? backendModeLabel(item.assistant.mode) : `继承·${globalMode}`;
          const hasCustomAgent = accountAgentDocs.get(accountDocKey(item))?.custom === true;
          const hasCustomKb = item.knowledgeBase && Object.keys(item.knowledgeBase).length > 0;
          return `
            <button type="button" class="rail-account-item ${active ? "active" : ""}" data-source-index="${index}">
              <span class="rail-dot ${dot}"></span>
              <span class="rail-account-body">
                <span class="rail-account-top">
                  <strong>${escapeHtml(item.displayName || item.id)}</strong>
                  <em class="rail-mode-chip ${item.assistant?.mode ? "custom" : ""}">${escapeHtml(modeText)}</em>
                </span>
                <span class="rail-account-sub">${escapeHtml(accountIdentity(item))}</span>
                ${(hasCustomAgent || hasCustomKb || !item.enabled) ? `<span class="rail-tags">
                  ${!item.enabled ? `<span class="rail-mini-tag muted">已停用</span>` : ""}
                  ${hasCustomAgent ? `<span class="rail-mini-tag">独立策略</span>` : ""}
                  ${hasCustomKb ? `<span class="rail-mini-tag">独立 KB</span>` : ""}
                </span>` : ""}
              </span>
            </button>`;
        }).join("") || `<div class="empty compact"><div>暂无账号，点击右上角添加</div></div>`}
      </div>
      <div class="settings-rail-footer">
        <button type="button" class="rail-global-item ${settingsScope === "global" ? "active" : ""}" data-settings-scope="global">
          <span class="rail-global-icon"><i data-lucide="settings"></i></span>
          <span class="rail-account-body">
            <strong>全局默认与系统引擎</strong>
            <span class="rail-account-sub">默认 AGENTS.md · 全局模型 · 全局 KB</span>
          </span>
        </button>
      </div>
    </aside>`;
}

function connectionBadge(source) {
  const current = sourceStatus(source);
  const tg = isTelegram(source);
  if (!source.enabled || current?.enabled === false) return badge("已停用");
  if (current?.websocket?.connected || current?.bridge?.connected) {
    return badge(tg ? "TG 已连接" : "WS 已连接", "good");
  }
  if (current?.bridge?.connectionState === "connecting") return badge("TG 连接中");
  if (current?.bridge?.connectionState === "reconnecting") return badge("TG 重连中", "warn");
  return badge(tg ? "TG 未连接" : "WS 未连接", "warn");
}

function refreshConnections() {
  if (!settings) return;
  renderHeaderAccountSwitcher();
  if (activeView !== "settings") return;
  const sources = accountSources();
  for (const item of document.querySelectorAll(".rail-account-item")) {
    const source = sources[item.dataset.sourceIndex];
    const live = source && sourceStatus(source);
    if (!live) continue;
    const dot = !live.enabled ? "is-disabled" : live.websocket?.connected || live.bridge?.connected ? "is-online" : "is-idle";
    item.querySelector(".rail-dot").className = `rail-dot ${dot}`;
  }
  const target = document.querySelector("#source-connection");
  if (target && sources[selectedSource]) target.innerHTML = connectionBadge(sources[selectedSource]);
}

function accountWorkspaceMarkup(source) {
  const tg = isTelegram(source);
  const agentDoc = accountAgentDocs.get(accountDocKey(source));
  const agentCustomized = agentDoc?.custom === true;
  const assistantCustomized = Boolean(source.assistant && Object.keys(source.assistant).length);
  const kbCustomized = Boolean(source.knowledgeBase && Object.keys(source.knowledgeBase).length);
  const tabs = [
    { key: "ingress", label: "监听与接入", icon: "activity", dot: false },
    { key: "agent", label: "AGENTS.md", icon: "file-text", dot: agentCustomized },
    { key: "assistant", label: "助手后端", icon: "sparkles", dot: assistantCustomized },
    { key: "knowledge", label: "知识库", icon: "book-open", dot: kbCustomized },
  ];
  if (!tabs.some((tab) => tab.key === accountSettingsTab)) accountSettingsTab = "ingress";
  let tabContent = "";
  if (accountSettingsTab === "agent") tabContent = accountAgentTabMarkup(source);
  else if (accountSettingsTab === "assistant") tabContent = accountAssistantTabMarkup(source);
  else if (accountSettingsTab === "knowledge") tabContent = accountKnowledgeTabMarkup(source);
  else tabContent = tg ? telegramEditor(source) : accountEditor(source);
  return `
    <div class="account-hero">
      <div class="account-hero-main">
        <span class="account-hero-avatar"><i data-lucide="user-round"></i></span>
        <div class="account-hero-copy">
          <div class="account-hero-title">
            <h2>${escapeHtml(source.displayName || source.id)}</h2>
            <span id="source-connection">${connectionBadge(source)}</span>
          </div>
          <p class="mono">${escapeHtml(accountIdentity(source))} · ${escapeHtml(source.id)}</p>
        </div>
      </div>
      <div class="inline-actions source-actions">
        <button class="button secondary" data-action="toggle-source" title="${source.enabled ? "停用通道" : "启用通道"}"><i data-lucide="power"></i><span>${source.enabled ? "停用通道" : "启用通道"}</span></button>
        <button class="button secondary" data-action="test-source" title="检测连接"><i data-lucide="activity"></i><span>检测连接</span></button>
        ${tg ? `<button class="button secondary" data-action="reauthorize-telegram" title="重新授权"><i data-lucide="refresh-cw"></i><span>重新授权</span></button>` : ""}
        <button class="button danger icon-only" data-action="delete-source" title="删除账号"><i data-lucide="trash-2"></i></button>
      </div>
    </div>
    <nav class="account-subtabs" aria-label="账号配置分组">
      ${tabs.map((tab) => `
        <button type="button" class="account-subtab ${accountSettingsTab === tab.key ? "active" : ""}" data-account-tab="${tab.key}">
          <i data-lucide="${tab.icon}"></i>
          <span>${tab.label}</span>
          ${tab.dot ? `<span class="subtab-dot" title="已为该账号独立配置"></span>` : ""}
        </button>
      `).join("")}
    </nav>
    <div class="account-tab-pane">${tabContent}</div>`;
}

const telegramLists = {
  allowedSenderIds: "私聊白名单 · tg:用户 ID", blockedSenderIds: "私聊黑名单",
  allowedChatIds: "群白名单 · tg:群 ID", blockedChatIds: "群黑名单",
  triggerKeywords: "触发关键词", botNames: "助手名称", privateNicknameAllowlist: "私聊昵称白名单",
};

function telegramEditor(source) {
  return `<div class="settings-card">
    <div class="section-head"><h2>Telegram</h2>${badge(sourceStatus(source)?.credentialReady ? "API 已配置" : "缺少 API 凭据")}</div>
    <div class="form-grid">${field("账号名称", "tg-name", source.displayName, { full: true })}</div>
    ${toggle("监听自己发出的消息", "tg-listenSelf", source.listenSelf, "包括收藏夹与私聊召唤")}
    ${toggle("允许本人触发", "tg-allowSelf", source.allowSelf, source.trustSelfAsOwner ? "收藏夹已授予所有者权限" : "不授予管理员权限")}
    ${toggle("忽略白名单", "tg-ignoreAllowlist", source.ignoreAllowlist, "黑名单和群触发规则仍生效")}
    <div class="form-grid">${Object.entries(telegramLists).map(([key, label]) =>
      field(label, `tg-${key}`, listText(source[key]), { textarea: true })).join("")}</div>
  </div>`;
}

async function updateTelegramSources(sources) {
  const channels = settings.channels.filter((channel) => channel !== "telegram");
  if (sources.length && (settings.channels.includes("telegram") || sources.some((s) => s.enabled))) channels.push("telegram");
  const result = await api("/api/admin/settings", {
    method: "PUT", body: JSON.stringify({ channels, telegram: { sources } }),
  });
  settings = result.settings;
  status = await api("/api/admin/status");
  workers = status.workers;
  chatAccounts = [];
  render();
  showNotice(result.apply?.mode === "controlled-idle" ? "已保存，停用立即生效，连接将在空闲时更新" : "Telegram 账号已更新");
}

function telegramDialog(source) {
  const dialog = document.createElement("dialog");
  dialog.className = "account-name-dialog telegram-login";
  const needsApi = source ? !sourceStatus(source)?.credentialReady
    : !status.telegramSources?.some((item) => item.credentialReady);
  dialog.innerHTML = `<form autocomplete="off">
    <h2>${source ? "重新授权" : "添加"} Telegram</h2>
    <p role="status"></p>
    <img hidden alt="Telegram 登录二维码">
    <div class="tg-api" hidden>
      <label>API ID<input name="apiId" inputmode="numeric" pattern="[0-9]+"></label>
      <label>API Hash<input name="apiHash" type="password"></label>
    </div>
    <label class="tg-password" hidden>二次验证密码<input type="password" name="password" autocomplete="off"></label>
    <div class="account-name-actions">
      <button type="button" class="button secondary">取消</button>
      <button type="submit" class="button primary" hidden>获取二维码</button>
    </div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const note = form.querySelector("p");
  const image = form.querySelector("img");
  const submit = form.querySelector('[type="submit"]');
  const credentials = form.querySelector(".tg-api");
  const password = form.querySelector(".tg-password");
  let timer, token;
  const request = (action, data) => api("/api/admin/telegram/login", {
    method: "POST",
    headers: { "X-Webot-Restart-Token": document.querySelector('meta[name="webot-restart-token"]').content },
    body: JSON.stringify({ action, token, ...data }),
  });
  function cancel() {
    if (token) request("cancel").catch(() => {});
  }
  form.querySelector('[type="button"]').onclick = () => dialog.close();
  dialog.onclose = () => {
    clearTimeout(timer);
    cancel();
    form.reset();
    dialog.remove();
  };
  async function advance(action, data) {
    submit.hidden = credentials.hidden = password.hidden = true;
    if (action !== "poll") note.textContent = "正在连接 Telegram…";
    try {
      const result = await request(action, data);
      token ||= result.token;
      if (!dialog.open) return cancel();
      image.hidden = result.type !== "qr";
      if (result.type === "done") {
        token = null;
        settings = (await api("/api/admin/settings")).settings;
        status = await api("/api/admin/status");
        workers = status.workers;
        chatAccounts = [];
        settingsScope = "account";
        selectedSource = settings.pad.sources.length + settings.telegram.sources.findIndex((s) => s.id === result.sourceId);
        accountSettingsTab = "ingress";
        dialog.close();
        render();
        showNotice(source ? "Telegram 已重新授权" : "Telegram 已接入，默认仅人工回复");
        return;
      }
      if (result.type === "password") {
        note.textContent = result.retry ? "密码不正确，请重试" : "此账号已启用二次验证";
        password.hidden = submit.hidden = false;
        submit.textContent = "验证";
        form.elements.password.focus();
        return;
      }
      if (result.type === "qr") {
        image.src = `data:image/png;base64,${result.png}`;
        note.textContent = "在手机 Telegram 切换到目标账号，进入设置 → 设备 → 连接桌面设备扫码。";
      }
      timer = setTimeout(() => advance("poll"), 1200);
    } catch (error) {
      image.hidden = true;
      note.textContent = error.message;
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    if (submit.hidden) return;
    const data = Object.fromEntries(new FormData(form));
    form.reset();
    if (token) advance("password", { password: data.password });
    else advance("start", { sourceId: source?.id, apiId: data.apiId, apiHash: data.apiHash });
  };
  dialog.showModal();
  if (needsApi) {
    credentials.hidden = submit.hidden = false;
    note.textContent = "Telegram 应用凭据";
  } else advance("start", { sourceId: source?.id });
}

function accountEditor(source) {
  const wsPort = (() => {
    try { return new URL(source.wsUrl).port; } catch { return ""; }
  })();
  return `
    <div class="settings-card">
      <div class="section-head"><div><h2>基础身份与网关</h2><p>每个账号使用独立凭据、监听状态与 WebSocket 连接</p></div></div>
      <div class="form-grid three">
        ${field("显示名称", "source-name", source.displayName)}
        ${field("配置 ID", "source-id", source.id)}
        ${field("微信 wxid", "source-wxid", source.selfId)}
        ${field("网关 API", "source-api", source.apiUrl, { full: true, placeholder: "http://127.0.0.1:18102/api" })}
        ${field("网关 WS 端口", "source-ws-port", wsPort, { type: "number", placeholder: "18102" })}
        ${field("WebSocket 地址", "source-ws", source.wsUrl, { full: true, placeholder: "ws://127.0.0.1:18102/ws/wxid" })}
        ${field("Access Code", "source-token", "", { type: "password", note: source.accessTokenConfigured ? "已配置" : "" })}
        ${field("Access Code 文件", "source-token-file", source.accessTokenFile, { full: true })}
      </div>
      <div class="toggle-grid">
        ${toggle("启用账号", "source-enabled", source.enabled, "参与消息监听与回复")}
        ${toggle("自动通过好友申请", "source-auto-accept-friends", source.autoAcceptFriends === true, "新好友申请通过后自然自我介绍；屏蔽用户除外")}
        ${toggle("自动领取红包", "source-auto-receive-red-packets", source.autoReceiveRedPackets === true, "领取私聊与群聊红包并自然致谢；屏蔽用户除外")}
        ${toggle("忽略白名单", "source-ignore-allowlist", source.ignoreAllowlist === true, "允许所有个人私聊；所有群聊均可通过 @ 或触发词触发，系统账号、公众号和黑名单仍过滤")}
        ${toggle("任意群 @ 触发", "source-group-mention-anywhere", source.groupMentionAnywhere === true, "在任意未屏蔽群里 @ 此账号即可触发，无需加入群白名单")}
        ${toggle("仅召唤词触发", "source-keyword-only", source.keywordOnly === true, "私聊与群聊均需召唤词，不以 @ 或机器人名称绕过白名单")}
        ${toggle("严格私聊白名单", "source-allowlist-only", source.allowlistOnly === true, "非白名单私聊不通过召唤词触发")}
        ${toggle("允许账号自聊", "source-allow-self", source.allowSelf, "处理同账号人工消息；机器人回复使用 [AI] 标记防止回声")}
        ${toggle("自聊免前缀", "source-self-without-prefix", source.selfChatWithoutPrefix === true, "仅在允许账号自聊时生效，不改变其他私聊与群聊的召唤词规则")}
        ${toggle("接收关联账号入站", "source-accept-peers", source.acceptSelfChatPeerMessages, "仅处理关联账号发来的入站副本")}
      </div>
    </div>
    <details class="settings-card settings-fold" data-settings-fold="accounts" ${settingsFoldOpen.has("accounts") ? "open" : ""}>
      <summary><span><strong>白名单、黑名单与触发词明细</strong><small>私聊/群聊白名单、屏蔽列表、召唤词与关联自有账号</small></span></summary>
      <div class="settings-card-body">
        <div class="form-grid">
          ${field("允许私聊 wxid", "source-senders", listText(source.allowedSenderIds), { textarea: true })}
          ${field("允许私聊昵称", "source-nicknames", listText(source.privateNicknameAllowlist), { textarea: true })}
          ${field("监听群聊 ID", "source-groups", listText(source.allowedChatIds), { textarea: true })}
          ${field("屏蔽用户 wxid", "source-blocked-senders", listText(source.blockedSenderIds), { textarea: true })}
          ${field("屏蔽群聊 ID", "source-blocked-groups", listText(source.blockedChatIds), { textarea: true })}
          ${field("群触发词", "source-triggers", listText(source.triggerKeywords), { textarea: true })}
          ${field("机器人名称", "source-bot-names", listText(source.botNames), { textarea: true })}
          ${field("关联自有账号", "source-peers", listText(source.selfChatPeers), { textarea: true })}
        </div>
      </div>
    </details>`;
}

function accountAgentTabMarkup(source) {
  const doc = accountAgentDocs.get(accountDocKey(source));
  const loading = !doc;
  const isCustom = doc?.custom === true;
  const contentValue = doc?.content || "";
  return `
    <div class="settings-card">
      <div class="section-head">
        <div>
          <h2>账号专属 AGENTS.md ${isCustom ? badge("独立策略", "good") : badge("继承全局")}</h2>
          <p>${isCustom
            ? `已启用独立策略文件：${escapeHtml(doc.path || "")}（优先生效，覆盖全局 AGENTS.md）`
            : "当前未设置独立策略，默认继承「全局默认与系统引擎」中的 AGENTS.md。可直接填写保存，打造销售、研发、客服等独立角色。"}</p>
        </div>
        <div class="inline-actions">
          ${!isCustom && !contentValue ? `<button class="button secondary" data-action="copy-global-agent"><i data-lucide="copy"></i><span>复制全局策略作为起点</span></button>` : ""}
          ${isCustom ? `<button class="button secondary" data-action="reset-account-agent"><i data-lucide="rotate-ccw"></i><span>恢复继承全局</span></button>` : ""}
          <button class="button primary" data-action="save-account-agent" ${accountAgentDirty ? "" : "disabled"}><i data-lucide="save"></i><span>保存账号策略</span></button>
        </div>
      </div>
      ${loading
        ? `<div class="empty compact"><div>正在读取账号策略…</div></div>`
        : `<textarea id="account-agent-editor" class="document-editor" spellcheck="false" placeholder="留空表示继承全局 AGENTS.md；输入该账号专属的身份、语气、职责与披露边界…">${escapeHtml(contentValue)}</textarea>
           <p class="editor-note">清空并保存，或点击「恢复继承全局」，即可回到全局 AGENTS.md。</p>`}
    </div>`;
}

function accountAssistantTabMarkup(source) {
  const sa = source.assistant || {};
  const globalAssistant = settings.assistant || {};
  const globalCase = settings.caseManagement || {};
  const effectiveMode = sa.mode || globalAssistant.mode || "codex";
  const replyMode = accountReplyModeValue(sa);
  const override = sourceStatus(source)?.replyOverride;
  const effective = { ...globalCase, ...sa, ...override };
  const accountMode = effective.autoRun === false ? "人工回复" : effective.autoSend === false ? "草稿审核" : "AI 自动回复";
  const globalReplyLabel = globalCase.autoRun === false
    ? "仅人工"
    : globalCase.autoSend === false ? "草稿审核" : "AI 自动回复";
  const modeHint = `继承全局（当前：${backendModeLabel(globalAssistant.mode)}）`;
  const testResultHtml = accountBackendTestResult && accountBackendTestResult.sourceId === source.id
    ? `<div class="inline-test-result ${accountBackendTestResult.ok ? "ok" : "err"}">${escapeHtml(accountBackendTestResult.text)}</div>`
    : "";
  return `
    <div class="settings-card">
      <div class="section-head">
        <div>
          <h2>账号助手后端</h2>
          <p>为当前账号指定独立回复策略、AI 引擎、工作目录与角色提示词（留空则继承全局默认）</p>
        </div>
        <button class="button secondary" data-action="test-account-backend" ${accountBackendTesting ? "disabled" : ""}>
          <i data-lucide="activity"></i><span>${accountBackendTesting ? "测试中…" : "测试账号 AI 后端"}</span>
        </button>
      </div>
      ${testResultHtml}
      <div class="form-grid">
        <div class="field">
          <label for="source-assistant-reply"><span>默认回复策略</span><small>${override ? `聊天页账号设置已覆盖：${accountMode}` : "会话设置优先"}</small></label>
          <select id="source-assistant-reply" data-dirty>
            <option value="" ${replyMode === "" ? "selected" : ""}>继承全局（当前：${escapeHtml(globalReplyLabel)}）</option>
            <option value="auto" ${replyMode === "auto" ? "selected" : ""}>AI 自动回复（生成后直接发送）</option>
            <option value="draft" ${replyMode === "draft" ? "selected" : ""}>AI 生成草稿（人工确认后发送）</option>
            <option value="manual" ${replyMode === "manual" ? "selected" : ""}>仅人工回复（召唤词仍生成草稿）</option>
          </select>
        </div>
        <div class="field">
          <label for="source-assistant-mode"><span>AI 引擎</span><small>生效引擎：${escapeHtml(backendModeLabel(effectiveMode))}</small></label>
          <select id="source-assistant-mode" data-dirty>
            <option value="" ${!sa.mode ? "selected" : ""}>${escapeHtml(modeHint)}</option>
            <option value="codex" ${sa.mode === "codex" ? "selected" : ""}>本机 Codex</option>
            <option value="antigravity" ${sa.mode === "antigravity" ? "selected" : ""}>Antigravity CLI</option>
            <option value="openai-compatible" ${sa.mode === "openai-compatible" ? "selected" : ""}>API Key（OpenAI 兼容）</option>
            <option value="webhook" ${sa.mode === "webhook" ? "selected" : ""}>Webhook</option>
            <option value="echo" ${sa.mode === "echo" ? "selected" : ""}>Echo（测试回显）</option>
          </select>
        </div>
      </div>
      <div class="subcard-divider"></div>
      <div class="form-grid">
        ${effectiveMode === "codex" ? `
          ${field("账号专属模型", "source-assistant-model", sa.model || "", { placeholder: "留空继承全局 Codex 模型" })}
          ${field("专属工作目录", "source-assistant-workdir", sa.workingDirectory || "", { placeholder: globalAssistant.workingDirectory || "留空继承全局工作目录" })}
        ` : ""}
        ${effectiveMode === "antigravity" ? `
          ${field("Antigravity 模型", "source-assistant-agy-model", sa.agyModel || sa.model || "", { placeholder: globalAssistant.agyModel || "留空使用默认模型" })}
          ${field("专属工作目录", "source-assistant-workdir", sa.workingDirectory || "", { placeholder: globalAssistant.workingDirectory || "留空继承全局工作目录" })}
        ` : ""}
        ${effectiveMode === "openai-compatible" ? `
          ${field("API Base URL", "source-assistant-base-url", sa.llmBaseUrl || "", { full: true, placeholder: globalAssistant.llmBaseUrl || "https://api.openai.com/v1" })}
          ${field("模型名称", "source-assistant-model", sa.model || "", { placeholder: globalAssistant.llmModel || "gpt-4.1-mini / deepseek-chat" })}
          ${field("账号专属 API Key", "source-assistant-api-key", "", { type: "password", note: sa.llmApiKeyConfigured ? "已配置专属 Key（留空保持不变）" : "留空继承全局 API Key", placeholder: sa.llmApiKeyConfigured ? "••••••••" : "sk-..." })}
        ` : ""}
        ${field("账号专属 System Prompt", "source-assistant-prompt", sa.systemPrompt || "", { textarea: true, full: true, note: "可选：补充该账号的角色人设与回复风格（如销售顾问 / 研发支持）" })}
      </div>
      <p class="editor-note">提示：修改后请点击右上角「保存配置」生效；切换 AI 引擎不会断开微信 WebSocket 连接。</p>
    </div>`;
}

function accountKnowledgeTabMarkup(source) {
  const skb = source.knowledgeBase || {};
  const globalKb = settings.knowledgeBase || {};
  const enabledVal = skb.enabled === true ? "true" : skb.enabled === false ? "false" : "";
  const approvedVal = skb.requireApproved === true ? "true" : skb.requireApproved === false ? "false" : "";
  return `
    <div class="settings-card">
      <div class="section-head">
        <div>
          <h2>账号专属知识库</h2>
          <p>不同客服账号可挂载各自的 Markdown 资料目录（如产品报价、研发手册），互不串库</p>
        </div>
        <button class="button secondary" data-view="knowledge"><i data-lucide="book-open"></i><span>管理全局文档</span></button>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="source-kb-enabled"><span>知识库状态</span><small>全局当前：${globalKb.enabled ? "已开启" : "未开启"}</small></label>
          <select id="source-kb-enabled" data-dirty>
            <option value="" ${enabledVal === "" ? "selected" : ""}>继承全局（${globalKb.enabled ? "已开启" : "未开启"}）</option>
            <option value="true" ${enabledVal === "true" ? "selected" : ""}>为该账号启用</option>
            <option value="false" ${enabledVal === "false" ? "selected" : ""}>为该账号关闭</option>
          </select>
        </div>
        <div class="field">
          <label for="source-kb-approved"><span>文档审核过滤</span><small>全局当前：${globalKb.requireApproved ? "仅 approved" : "全部文档"}</small></label>
          <select id="source-kb-approved" data-dirty>
            <option value="" ${approvedVal === "" ? "selected" : ""}>继承全局</option>
            <option value="true" ${approvedVal === "true" ? "selected" : ""}>仅使用 approved: true 文档</option>
            <option value="false" ${approvedVal === "false" ? "selected" : ""}>使用目录内全部 Markdown</option>
          </select>
        </div>
        ${field("账号专属知识库目录", "source-kb-local-dir", skb.localDir || "", { full: true, placeholder: globalKb.localDir || "留空则使用全局知识库目录", note: "填绝对路径可为该账号挂载独立 Markdown 文件夹" })}
        ${field("最多命中文档数", "source-kb-max-notes", skb.maxNotes ?? "", { type: "number", placeholder: `继承全局（${globalKb.maxNotes ?? 3}）` })}
        ${field("单篇字符上限", "source-kb-max-chars", skb.maxCharsPerNote ?? "", { type: "number", placeholder: `继承全局（${globalKb.maxCharsPerNote ?? 2400}）` })}
      </div>
      <p class="editor-note">检索按消息所属账号实时路由，保存后无需重连通道即可生效。</p>
    </div>`;
}

function directoryTypeLabel(value) {
  return {
    group: "群聊",
    user: "用户",
  }[value] || value;
}

function capturedResultLabel(message) {
  if (message.accepted === true) return "已进入 Case";
  if (message.accepted === false) return message.decision || "已过滤";
  return "待判定";
}

function capturedResultTone(message) {
  if (message.accepted === true) return "good";
  if (message.accepted === false) return "bad";
  return "warn";
}

function capturedMessageText(message) {
  if (message.text) return message.text;
  const attachments = Array.isArray(message.attachments)
    ? message.attachments
    : [];
  if (!attachments.length) return `[消息类型 ${message.message_type || "未知"}]`;
  return attachments
    .map((attachment) => `[${attachment.kind || attachment.filename || "附件"}]`)
    .join(" ");
}

function renderCaptured() {
  const sources = settings.pad.sources || [];
  const start = capturedTotal ? capturedPage * capturedPageSize + 1 : 0;
  const end = capturedTotal
    ? Math.min(start + capturedMessages.length - 1, capturedTotal)
    : 0;
  content.innerHTML = `
    <div class="captured-page">
      <div class="captured-toolbar">
        <select id="captured-source" aria-label="接入账号">
          <option value="">全部账号</option>
          ${sources.map((source) => `<option value="${escapeHtml(source.id)}" ${capturedSource === source.id ? "selected" : ""}>${escapeHtml(source.displayName || source.id)}</option>`).join("")}
        </select>
        <select id="captured-chat-type" aria-label="会话类型">
          <option value="">全部会话</option>
          <option value="private" ${capturedChatType === "private" ? "selected" : ""}>私聊</option>
          <option value="group" ${capturedChatType === "group" ? "selected" : ""}>群聊</option>
        </select>
        <select id="captured-result" aria-label="处理结果">
          <option value="">全部结果</option>
          <option value="accepted" ${capturedResult === "accepted" ? "selected" : ""}>已进入 Case</option>
          <option value="rejected" ${capturedResult === "rejected" ? "selected" : ""}>已过滤</option>
          <option value="pending" ${capturedResult === "pending" ? "selected" : ""}>待判定</option>
        </select>
        <div class="captured-search">
          <input class="input" id="captured-query" value="${escapeHtml(capturedQuery)}" placeholder="消息、名称、ID 或处理结果">
          <button class="button primary icon-only" data-action="captured-search" title="查询"><i data-lucide="search"></i></button>
        </div>
      </div>
      <div class="captured-summary">
        <strong>${countText(capturedTotal)} 条捕获消息</strong>
        <span>${start}-${end} / ${countText(capturedTotal)}</span>
      </div>
      <div class="table-wrap captured-table">
        <table>
          <thead><tr><th>时间</th><th>账号</th><th>会话</th><th>发送者</th><th>消息</th><th>处理结果</th><th>操作</th></tr></thead>
          <tbody>
            ${capturedMessages.map((message) => `
              <tr>
                <td class="captured-time">${time(message.timestamp)}</td>
                <td>${escapeHtml(sources.find((source) => source.id === message.source_id)?.displayName || message.source_id)}</td>
                <td>
                  <strong>${escapeHtml(message.chat_name || message.chat_id || "未知会话")}</strong>
                  <code>${escapeHtml(message.chat_id)}</code>
                </td>
                <td>
                  <strong>${escapeHtml(message.sender_name || message.sender_id || "未知发送者")}</strong>
                  <code>${escapeHtml(message.sender_id)}</code>
                </td>
                <td class="captured-message">
                  <p>${escapeHtml(capturedMessageText(message))}</p>
                  <code>${escapeHtml(message.message_id)}</code>
                </td>
                <td>${badge(capturedResultLabel(message), capturedResultTone(message))}</td>
                <td class="captured-actions">
                  <button class="button secondary icon-only compact-button" data-action="captured-replay" data-captured-id="${Number(message.id)}"
                    title="${message.accepted === true ? "已进入 Case，请在 Case 中重新运行" : "重放消息"}" aria-label="重放消息"
                    ${message.accepted === true || capturedReplaying.has(message.id) ? "disabled" : ""}
                    ${capturedReplaying.has(message.id) ? 'aria-busy="true"' : ""}><i data-lucide="rotate-ccw"></i></button>
                </td>
              </tr>
            `).join("") || `<tr><td colspan="7"><div class="empty compact"><div>没有匹配的捕获消息</div></div></td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="captured-pagination">
        <button class="button secondary compact-button" data-action="captured-prev" ${capturedPage <= 0 ? "disabled" : ""}>上一页</button>
        <span>${start}-${end} / ${countText(capturedTotal)}</span>
        <button class="button secondary compact-button" data-action="captured-next" ${capturedHasMore ? "" : "disabled"}>下一页</button>
      </div>
    </div>`;
}

async function replayCaptured(message) {
  if (!message || message.accepted === true || capturedReplaying.has(message.id)) return;
  if (!confirm("按当前配置重放这条消息？通过过滤后将进入 Case，并可能自动回复到原会话。")) return;
  capturedReplaying.add(message.id);
  render();
  try {
    const result = await api("/api/admin/captured/replay", {
      method: "POST",
      body: JSON.stringify({
        sourceId: message.source_id,
        messageId: message.message_id,
      }),
    });
    if (result.accepted || result.reason === "duplicate") {
      message.accepted = true;
      message.decision = "accepted";
      showNotice(result.reason === "duplicate"
        ? "消息已进入 Case，未重复处理"
        : result.queued ? "重放成功，消息已进入处理队列" : "重放成功，消息已进入 Case");
    } else {
      message.accepted = false;
      message.decision = result.reason;
      showNotice(`重放后仍被过滤：${result.reason || "rejected"}`, true);
    }
    await loadCaptured();
  } finally {
    capturedReplaying.delete(message.id);
    if (activeView === "captured") render();
  }
}

async function loadCaptured() {
  const parameters = new URLSearchParams({
    limit: String(capturedPageSize),
    offset: String(capturedPage * capturedPageSize),
  });
  if (capturedSource) parameters.set("sourceId", capturedSource);
  if (capturedChatType) parameters.set("chatType", capturedChatType);
  if (capturedResult) parameters.set("result", capturedResult);
  if (capturedQuery) parameters.set("query", capturedQuery);
  const body = await api(`/api/admin/captured?${parameters}`);
  if (!body.messages?.length && capturedPage > 0 && Number(body.total || 0) > 0) {
    capturedPage = Math.max(
      0,
      Math.ceil(Number(body.total) / capturedPageSize) - 1,
    );
    return loadCaptured();
  }
  capturedMessages = body.messages || [];
  capturedTotal = Number(body.total || capturedMessages.length);
  capturedHasMore = Boolean(body.hasMore);
}

function renderDirectory() {
  const sources = settings.pad.sources || [];
  content.innerHTML = `
    <div class="directory-page">
      <div class="directory-toolbar">
        <select id="directory-source" aria-label="接入账号">
          <option value="">全部账号</option>
          ${sources.map((source) => `<option value="${escapeHtml(source.id)}" ${directorySource === source.id ? "selected" : ""}>${escapeHtml(source.displayName || source.id)}</option>`).join("")}
        </select>
        <select id="directory-type" aria-label="类型">
          <option value="">全部类型</option>
          <option value="group" ${directoryType === "group" ? "selected" : ""}>群聊</option>
          <option value="user" ${directoryType === "user" ? "selected" : ""}>用户</option>
        </select>
        <div class="directory-search">
          <input class="input" id="directory-query" value="${escapeHtml(directoryQuery)}" placeholder="名称或 wxid">
          <button class="button primary icon-only" data-action="directory-search" title="查询"><i data-lucide="search"></i></button>
        </div>
        <button class="button secondary ${directorySyncing ? "syncing" : ""}" data-action="sync-directory" ${directorySyncing ? "disabled aria-busy=\"true\"" : ""}><i data-lucide="refresh-cw"></i><span>${directorySyncing ? "同步中" : "同步通讯录"}</span></button>
      </div>
      ${directorySyncMessage ? `<div class="directory-sync-status ${directorySyncTone}" role="status" aria-live="polite"><i data-lucide="refresh-cw"></i><span>${escapeHtml(directorySyncMessage)}</span></div>` : ""}
      <div class="table-wrap directory-table">
        <table>
          <thead><tr><th>类型</th><th>名称</th><th>wxid / 群 ID</th><th>账号</th><th>来源</th><th>最近发现</th><th></th></tr></thead>
          <tbody>
            ${directoryEntries.map((entry) => `
              <tr>
                <td>${escapeHtml(directoryTypeLabel(entry.entity_type))}</td>
                <td><strong>${escapeHtml(entry.display_name || "未获取名称")}</strong></td>
                <td><code>${escapeHtml(entry.entity_id)}</code></td>
                <td>${escapeHtml(sources.find((source) => source.id === entry.source_id)?.displayName || entry.source_id)}</td>
                <td>${entry.origin === "contacts" ? "通讯录" : "消息"}</td>
                <td>${time(entry.last_seen || entry.updated_at)}</td>
                <td><button class="button secondary icon-only compact-button" data-action="copy-directory-id" data-directory-id="${escapeHtml(entry.entity_id)}" title="复制 ID"><i data-lucide="copy"></i></button></td>
              </tr>
            `).join("") || `<tr><td colspan="7"><div class="empty compact"><div>没有匹配的 ID</div></div></td></tr>`}
          </tbody>
        </table>
      </div>
    </div>`;
}

async function loadDirectory() {
  const parameters = new URLSearchParams({ limit: "300" });
  if (directorySource) parameters.set("sourceId", directorySource);
  if (directoryType) parameters.set("type", directoryType);
  if (directoryQuery) parameters.set("query", directoryQuery);
  directoryEntries = (
    await api(`/api/admin/directory?${parameters}`)
  ).entries || [];
}

function assistantMarkup() {
  const assistant = settings.assistant;
  const caseManagement = settings.caseManagement || {};
  const codex = status.codex || {};
  const effective = codex.effective || {};
  return `
    <details class="settings-card settings-fold" data-settings-fold="agents" ${settingsFoldOpen.has("agents") ? "open" : ""}>
      <summary><span><strong>AGENTS.md</strong><small>${escapeHtml(agentDocument?.path || status.agentFile || "当前工作目录")}</small></span></summary>
      <div class="settings-card-body">
        <div class="section-head"><div><h2>身份与权限</h2><p>当前实例的最高层个人策略</p></div><button class="button primary" data-action="save-agent" ${agentDirty ? "" : "disabled"}><i data-lucide="save"></i><span>保存</span></button></div>
        <textarea id="agent-editor" class="document-editor" spellcheck="false">${escapeHtml(agentDocument?.content || "")}</textarea>
        <p class="editor-note">System Prompt、Skill 和 KB 可以补充，但不能扩大这里的权限。</p>
      </div>
    </details>
    <details class="settings-card settings-fold" data-settings-fold="assistant" ${settingsFoldOpen.has("assistant") ? "open" : ""}>
      <summary><span><strong>助手后端</strong><small>当前模式：${escapeHtml(assistant.mode)}</small></span></summary>
      <div class="settings-card-body">
        <div class="form-grid three">
          <div class="field"><label for="assistant-mode">运行模式</label><select id="assistant-mode" data-dirty>
            <option value="codex" ${assistant.mode === "codex" ? "selected" : ""}>本机 Codex</option>
            <option value="echo" ${assistant.mode === "echo" ? "selected" : ""}>Echo</option>
            <option value="webhook" ${assistant.mode === "webhook" ? "selected" : ""}>Webhook</option>
            <option value="openai-compatible" ${assistant.mode === "openai-compatible" ? "selected" : ""}>API Key（OpenAI 兼容）</option>
            <option value="antigravity" ${assistant.mode === "antigravity" ? "selected" : ""}>Antigravity CLI</option>
          </select></div>
          ${field("历史轮数", "assistant-history", assistant.historyTurns, { type: "number" })}
          ${field("Worker 超时（毫秒）", "assistant-timeout", assistant.timeoutMs, { type: "number", note: "0 表示不限制" })}
          ${field("Codex 可执行文件", "assistant-codex-bin", assistant.codexBin || codex.binary, { full: true })}
          ${field("共享 Codex App Server", "assistant-codex-app-server", assistant.codexAppServerUrl || "", { full: true, note: "可选，本机 ws://127.0.0.1:端口。与桌面端使用同一后端，留空使用独立进程。" })}
          ${field("Codex 配置文件路径", "assistant-codex-config-file", codexConfigFile(assistant.codexHome || codex.home), { full: true })}
          ${field("工作目录", "assistant-working-directory", assistant.workingDirectory || effective.workingDirectory, { full: true })}
          ${field("Case 会话存储路径", "case-session-directory", caseManagement.sessionDirectory || status.stateDir || "", { full: true, note: "保存 Case 历史；支持 ~/。更改后等待 Worker 空闲再迁移，旧目录保留备份。" })}
          ${field("自聊默认模型", "assistant-self-codex-model", assistant.selfCodexModel || assistant.codexModel || effective.model, { note: "账号自聊及关联本人账号私聊" })}
          ${field("自聊默认 Effort", "assistant-self-reasoning-effort", assistant.selfReasoningEffort || assistant.reasoningEffort || effective.reasoningEffort, { note: "low / medium / high / xhigh" })}
          ${field("其他人默认模型", "assistant-other-codex-model", assistant.otherCodexModel || assistant.codexModel || effective.model, { note: "其他私聊和全部群聊" })}
          ${field("其他人默认 Effort", "assistant-other-reasoning-effort", assistant.otherReasoningEffort || assistant.reasoningEffort || effective.reasoningEffort, { note: "low / medium / high / xhigh" })}
          ${field("Service Tier", "assistant-service-tier", assistant.serviceTier || effective.serviceTier, { note: "standard / priority / flex" })}
          ${field("LLM Base URL", "assistant-base-url", assistant.llmBaseUrl, { full: true })}
          ${field("OpenAI Compatible 模型", "assistant-model", assistant.llmModel)}
          ${field("API Key", "assistant-api-key", "", { type: "password", note: assistant.llmApiKeyConfigured ? "已配置" : "" })}
          ${field("Antigravity 可执行文件", "assistant-agy-bin", assistant.agyBin || "agy")}
          ${field("Antigravity 模型", "assistant-agy-model", assistant.agyModel)}
          ${field("Antigravity 认证目录", "assistant-agy-home", assistant.agyHome, { full: true })}
          ${field("Webhook URL", "assistant-webhook-url", assistant.webhookUrl, { full: true })}
          ${field("Webhook Token", "assistant-webhook-token", "", { type: "password", note: assistant.webhookTokenConfigured ? "已配置" : "" })}
          ${field("System Prompt", "assistant-prompt", assistant.systemPrompt, { textarea: true, full: true, note: "可选：补充个性化偏好；留空使用 Codex 默认行为。" })}
        </div>
        <details class="settings-fold">
          <summary><span><strong>模型通道提示词</strong><small>全部内置默认值，可编辑或清空</small></span></summary>
          <div class="settings-card-body form-grid">
            <p class="editor-note">回复附件、文件处理和音频转换说明生成私有媒体技能，模型只收到入口，按需读取正文。文档位于当前实例或账号 AGENTS.md 旁的 skills/webot-media/SKILL.md，以下配置是内容来源。其余短协议按功能加入指令层。留空即移除对应说明。</p>
            ${Object.entries(ASSISTANT_PROMPTS).map(([key, spec]) => field(
              spec.label, `assistant-protocol-${key}`, assistantPrompts(assistant.prompts)[key],
              { textarea: true, full: true, note: spec.note },
            )).join("")}
            <p class="editor-note">其他指令来源：上方 System Prompt（账号或会话可覆盖）、实例/账号 AGENTS.md、群客服规则。通道验证的请求者身份和可用文件等动态数据由程序生成；修改提示词不会改变程序权限检查。</p>
          </div>
        </details>
        <div class="release-row"><span>本机配置</span><strong>${codex.configPresent ? "已读取" : "未找到"} · ${codex.authPresent ? "认证已就绪" : "认证未就绪"}</strong></div>
        <div class="release-row"><span>生效配置文件</span><code>${escapeHtml(codex.configFile || "未设置")}</code></div>
        <div class="release-row"><span>配置更新时间</span><code>${escapeHtml(codex.configMtime || "未知")}</code></div>
      </div>
    </details>
    <div class="section settings-card">
      <div class="section-head"><div><h2>Case 自动化</h2><p>入站先形成 Case，再由 worker 生成 draft</p></div></div>
      ${toggle("自动发送 AI 回复", "case-auto-send", caseManagement.autoSend !== false, "账号默认值，受顶部 Auto Reply 总开关限制") }
      ${toggle("自动运行 Worker", "case-auto-run", caseManagement.autoRun !== false, "关闭后召唤词仍生成草稿")}
      ${toggle("本人私聊接收中间回复", "case-owner-intermediate-items", caseManagement.ownerIntermediateItems === true, "仅账号自聊和已配置关联账号私聊发送 Codex 中间 item；群聊及其他私聊不发送")}
      <div class="form-grid three">
        ${field("Worker 并发", "case-worker-concurrency", caseManagement.workerConcurrency || 2, { type: "number" })}
        ${field("群上下文注入条数", "case-group-context-limit", caseManagement.groupContextLimit ?? 50, { type: "number" })}
        ${field("群上下文保留（小时）", "case-group-context-retention", caseManagement.groupContextRetentionHours ?? 168, { type: "number" })}
        ${field("每群最多留存", "case-group-context-max", caseManagement.groupContextMaxMessages ?? 2000, { type: "number" })}
      </div>
    </div>`;
}

function knowledgeSettingsMarkup() {
  const kb = settings.knowledgeBase;
  const kbStatus = status.knowledgeBase || {};
  const summary = kbStatus.ready
    ? `${Number(kbStatus.noteCount || 0)} 篇文档 · ${time(kbStatus.lastSyncAt)}`
    : kbStatus.lastError || "尚未同步";
  return `
    <details class="settings-card settings-fold" data-settings-fold="knowledge" ${settingsFoldOpen.has("knowledge") ? "open" : ""}>
      <summary><span><strong>知识库</strong><small>${escapeHtml(summary)}</small></span></summary>
      <div class="settings-card-body">
        <div class="section-head"><div><h2>KB 路径与同步</h2><p>配置 Markdown 来源、检索范围与自动同步</p></div><button class="button secondary" data-action="sync-kb"><i data-lucide="cloud"></i><span>立即同步</span></button></div>
        ${toggle("启用知识库", "kb-enabled", kb.enabled, "检索相关 Markdown 并注入助手上下文")}
        <div class="form-grid three">
          ${field("Git Remote", "kb-remote", kb.remote, { full: true })}
          ${field("分支", "kb-branch", kb.branch)}
          ${field("本地目录", "kb-local-dir", kb.localDir)}
          ${field("同步间隔（秒）", "kb-interval", kb.syncIntervalSeconds, { type: "number" })}
          ${field("最多命中文档", "kb-max-notes", kb.maxNotes, { type: "number" })}
          ${field("单篇字符上限", "kb-max-chars", kb.maxCharsPerNote, { type: "number" })}
        </div>
        ${toggle("仅使用 approved 文档", "kb-approved", kb.requireApproved, "Frontmatter 需要 approved: true")}
      </div>
    </details>`;
}

function renderKnowledge() {
  content.innerHTML = `
    <div class="knowledge-page">
      <div class="knowledge-studio">
        <aside class="knowledge-list">
          <div class="knowledge-list-head">
            <span><strong>Markdown</strong><small>${knowledgeDocuments.length}</small></span>
            <button class="button secondary icon-only" data-action="new-kb" title="新建文档"><i data-lucide="plus"></i></button>
          </div>
          ${knowledgeDocuments.map((document) => `
            <button class="knowledge-item ${selectedKnowledge?.file === document.file ? "active" : ""}" data-kb-file="${escapeHtml(document.file)}">
              <i data-lucide="file-text"></i>
              <span><strong>${escapeHtml(document.title)}</strong><small>${escapeHtml(document.file)}</small></span>
              <em class="${document.approved ? "approved" : ""}">${document.approved ? document.audience : "draft"}</em>
            </button>
          `).join("") || `<div class="empty compact"><div>尚无知识文档</div></div>`}
        </aside>
        <div class="knowledge-editor-shell">
          ${selectedKnowledge ? `
            <div class="knowledge-toolbar">
              <input id="knowledge-file" class="input" value="${escapeHtml(selectedKnowledge.file)}" ${selectedKnowledge.hash ? "readonly" : ""} aria-label="知识文档路径">
              <div class="segmented compact">
                <button data-action="knowledge-mode" data-mode="source" class="${knowledgeMode === "source" ? "active" : ""}"><i data-lucide="file-text"></i><span>原文</span></button>
                <button data-action="knowledge-mode" data-mode="preview" class="${knowledgeMode === "preview" ? "active" : ""}"><i data-lucide="eye"></i><span>预览</span></button>
              </div>
              <button class="button danger icon-only" data-action="delete-kb" title="删除文档" ${selectedKnowledge.hash ? "" : "disabled"}><i data-lucide="trash-2"></i></button>
              <button class="button primary" data-action="save-kb" ${knowledgeDirty ? "" : "disabled"}><i data-lucide="save"></i><span>保存</span></button>
            </div>
            <textarea id="knowledge-editor" class="document-editor ${knowledgeMode === "source" ? "" : "hidden"}" spellcheck="false">${escapeHtml(selectedKnowledge.content || "")}</textarea>
            <article class="knowledge-preview ${knowledgeMode === "preview" ? "" : "hidden"}">${renderMarkdown(selectedKnowledge.content || "")}</article>
          ` : `<div class="empty"><div><i data-lucide="book-open"></i><div>选择或新建一篇 Markdown 文档</div></div></div>`}
        </div>
      </div>
    </div>`;
}

function renderSettings() {
  const sources = accountSources();
  if (!sources.length && settingsScope === "account") settingsScope = "global";
  if (selectedSource >= sources.length) selectedSource = Math.max(0, sources.length - 1);
  const source = sources[selectedSource];
  const mainBody = settingsScope === "global" || !source
    ? `<div class="settings-global-stage">
        <div class="settings-stage-hero">
          <div>
            <h2>全局默认与系统引擎</h2>
            <p>所有未单独覆盖的账号默认继承这里的 AGENTS.md、助手后端、知识库与 Case 调度策略。</p>
          </div>
        </div>
        ${assistantMarkup()}
        ${knowledgeSettingsMarkup()}
      </div>`
    : accountWorkspaceMarkup(source);
  content.innerHTML = `
    <div class="settings-workspace">
      ${settingsRailMarkup(sources)}
      <div class="settings-stage">${mainBody}</div>
    </div>`;
}

function renderHeaderAccountSwitcher() {
  const host = document.querySelector("#header-account-switcher");
  if (!host) return;
  const list = chatAccounts.length
    ? chatAccounts
    : [
        ...(settings?.pad?.sources || []).map((source) => ({
          key: `pad:${source.id}`,
          name: source.displayName || source.id,
          transport: "pad",
          protocol: source.protocol || "gw",
          enabled: source.enabled,
          connected: Boolean(sourceStatus(source)?.websocket?.connected),
        })),
        ...(settings?.telegram?.sources || []).map((source) => ({
          key: `telegram:${source.id}`,
          name: source.displayName || source.id,
          transport: "telegram",
          enabled: source.enabled,
          connected: Boolean(status?.telegramSources?.find((s) => s.id === source.id)?.bridge?.connected),
        })),
      ];
  if (!list.length) {
    host.innerHTML = "";
    return;
  }
  const sorted = list.map((account) => {
    const sources = account.transport === "telegram" ? status?.telegramSources : status?.padSources;
    const live = sources?.find((source) => source.id === account.id || `${account.transport}:${source.id}` === account.key);
    if (!live) return account;
    return { ...account, enabled: live.enabled, connected: Boolean(live.bridge?.connected || live.websocket?.connected),
      connectionState: live.bridge?.connectionState };
  }).sort((a, b) => {
    const score = (x) => (x.enabled && x.connected ? 0 : x.enabled ? 1 : 2);
    return score(a) - score(b);
  });
  const activeKey = activeChatAccountKey || sorted[0].key;
  const current = sorted.find((account) => account.key === activeKey) || sorted[0];
  const markup = `<select class="header-account-select" aria-label="切换 AI 客服账号" title="${escapeHtml(current.name)}">${sorted.map((account) => {
    const kind = account.transport === "telegram" ? "TG" : account.protocol === "qw_pad" || account.product === "wecom" ? "企微" : "微信";
    const state = !account.enabled ? "已停用" : account.connected ? "在线" :
      account.connectionState === "connecting" ? "连接中" : account.connectionState === "reconnecting" ? "重连中" : "离线";
    return `<option value="${escapeHtml(account.key)}"${account.key === activeKey ? " selected" : ""}>${escapeHtml(account.name)} · ${kind} · ${state}</option>`;
  }).join("")}</select>
    <button type="button" class="button secondary icon-only compact-button" data-account-action="rename" data-account-key="${escapeHtml(current.key)}" title="修改账号名称" aria-label="修改账号名称"><i data-lucide="square-pen"></i></button>
    <button type="button" class="button secondary icon-only compact-button" data-account-action="copy" data-account-name="${escapeHtml(current.name)}" title="复制账号名称" aria-label="复制账号名称"><i data-lucide="copy"></i></button>`;
  if (host.dataset.options !== markup || !host.firstChild) {
    host.dataset.options = markup;
    host.innerHTML = markup;
    icons();
  }

}

function renderRuntimeIdentity() {
  const build = document.querySelector("#runtime-build");
  if (!build || !status) return;
  const revision = String(status.runtime?.sourceRevision || "");
  build.textContent =
    `v${status.version || "unknown"}${revision ? ` · ${revision.slice(0, 8)}` : ""}`;
  build.title = revision
    ? `v${status.version}\n${revision}`
    : `v${status.version || "unknown"}`;
  const restartButton = document.querySelector("#restart-button");
  if (restartButton) {
    restartButton.disabled = status.restart?.supported !== true ||
      ((status.restart?.pending === true || restartStartedAt !== null) &&
        status.restart?.stopRunning !== false);
  }
  const autoUpdateButton = document.querySelector("#auto-update-button");
  if (autoUpdateButton) {
    autoUpdateButton.disabled = status.restart?.supported !== true ||
      status.restart?.pending === true || restartStartedAt !== null;
  }
}

function renderHeaderControls() {
  if (!settings || !workers) return;
  const enabled = workers.autoReply === true;
  const toggle = document.querySelector("#auto-reply-toggle");
  const control = document.querySelector("#auto-reply-control");
  toggle.checked = enabled;
  toggle.disabled = typeof workers.autoReply !== "boolean";
  control.classList.toggle("worker-on", enabled);
  control.classList.toggle("worker-off", !enabled);
  document.querySelector("#auto-reply-state").textContent = enabled ? " ON" : " OFF";
  const workerEnabled = !workers.paused;
  const workerToggle = document.querySelector("#worker-toggle");
  const workerControl = document.querySelector("#worker-control");
  workerToggle.checked = workerEnabled;
  workerControl.classList.toggle("worker-on", workerEnabled);
  workerControl.classList.toggle("worker-off", !workerEnabled);
  document.querySelector("#worker-label").textContent =
    workerEnabled ? "Workers ON" : "Workers OFF";
  const discard = document.querySelector("#discard-worker-queue");
  const discardable = Number(workers.discardable || 0);
  discard.textContent = `Discard (${discardable})`;
  discard.disabled = workerEnabled || discardable === 0;

}

function render() {
  const [eyebrow, title] = views[activeView];
  document.body.classList.toggle("view-chat", activeView === "chat");
  document.body.classList.toggle("view-cases", activeView === "cases");
  document.body.classList.toggle("view-captured", activeView === "captured");
  document.body.classList.toggle("view-directory", activeView === "directory");
  document.body.classList.toggle("view-knowledge", activeView === "knowledge");
  document.body.classList.toggle("view-settings", activeView === "settings");
  content.classList.toggle("chat-content", activeView === "chat");
  content.classList.toggle("case-content", activeView === "cases");
  content.classList.toggle("knowledge-content", activeView === "knowledge");
  document.querySelector("#view-eyebrow").textContent = eyebrow;
  document.querySelector("#view-title").textContent = title;
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === activeView);
  });
  const configurable = ["settings", "chat-settings"].includes(activeView);
  document.querySelector("#save-button").classList.toggle("hidden", !configurable);
  saveState.classList.toggle("hidden", !configurable);
  if (!settings || !status) {
    content.innerHTML = `<div class="empty"><div><i data-lucide="refresh-cw"></i><div>正在读取运行状态</div></div></div>`;
  } else if (activeView === "cases") renderCases();
  else if (activeView === "captured") renderCaptured();
  else if (activeView === "directory") renderDirectory();
  else if (activeView === "knowledge") renderKnowledge();
  else if (activeView === "settings") renderSettings();
  else if (activeView === "chat-settings") content.innerHTML =
    `<div class="settings-panel">${assistantMarkup()}</div>`;
  else if (activeView === "chat" && !content.querySelector(".chat-frame")) content.innerHTML =
    '<iframe class="chat-frame" src="/chat/ui?host=admin" title="Webot 聊天"></iframe>';
  renderHeaderAccountSwitcher();
  renderRuntimeIdentity();
  renderHeaderControls();
  icons();
  if (activeView === "cases") initializeCaseResize();
  if (activeView === "cases" && selectedCase) {
    restoreCaseViewState(selectedCase.case_id);
  }
}

function readAccountForm() {
  const source = accountSources()[selectedSource];
  if (!source) return;
  if (document.querySelector("#tg-name")) {
    source.displayName = document.querySelector("#tg-name").value.trim();
    for (const key of Object.keys(telegramLists)) source[key] = parseList(document.querySelector(`#tg-${key}`).value);
    for (const key of ["listenSelf", "allowSelf", "ignoreAllowlist"]) source[key] = document.querySelector(`#tg-${key}`).checked;
  }
  if (document.querySelector("#source-id")) {
    const accessToken = document.querySelector("#source-token").value;
    Object.assign(source, {
      displayName: document.querySelector("#source-name").value.trim(),
      id: document.querySelector("#source-id").value.trim(),
      selfId: document.querySelector("#source-wxid").value.trim(),
      apiUrl: document.querySelector("#source-api").value.trim(),
      wsUrl: document.querySelector("#source-ws")?.value.trim() ?? source.wsUrl,
      accessToken,
      accessTokenFile: accessToken
        ? ""
        : document.querySelector("#source-token-file").value.trim(),
      enabled: document.querySelector("#source-enabled").checked,
      autoAcceptFriends: document.querySelector("#source-auto-accept-friends").checked,
      autoReceiveRedPackets: document.querySelector("#source-auto-receive-red-packets").checked,
      ignoreAllowlist: document.querySelector("#source-ignore-allowlist").checked,
      groupMentionAnywhere: document.querySelector("#source-group-mention-anywhere").checked,
      keywordOnly: document.querySelector("#source-keyword-only").checked,
      allowlistOnly: document.querySelector("#source-allowlist-only").checked,
      allowedSenderIds: parseList(document.querySelector("#source-senders").value),
      blockedSenderIds: parseList(document.querySelector("#source-blocked-senders").value),
      privateNicknameAllowlist: parseList(document.querySelector("#source-nicknames").value),
      allowedChatIds: parseList(document.querySelector("#source-groups").value),
      blockedChatIds: parseList(document.querySelector("#source-blocked-groups").value),
      triggerKeywords: parseList(document.querySelector("#source-triggers").value),
      botNames: parseList(document.querySelector("#source-bot-names").value),
      selfChatPeers: parseList(document.querySelector("#source-peers").value),
      allowSelf: document.querySelector("#source-allow-self").checked,
      selfChatWithoutPrefix: document.querySelector("#source-self-without-prefix").checked,
      acceptSelfChatPeerMessages: document.querySelector("#source-accept-peers").checked,
    });
  }
  if (document.querySelector("#source-assistant-mode")) {
    const prev = source.assistant || {};
    const replyVal = document.querySelector("#source-assistant-reply").value;
    const mode = document.querySelector("#source-assistant-mode").value;
    const modelInput = document.querySelector("#source-assistant-model");
    const workdirInput = document.querySelector("#source-assistant-workdir");
    const baseUrlInput = document.querySelector("#source-assistant-base-url");
    const apiKeyInput = document.querySelector("#source-assistant-api-key");
    const agyModelInput = document.querySelector("#source-assistant-agy-model");
    const promptInput = document.querySelector("#source-assistant-prompt");
    source.assistant = {
      ...prev,
      mode,
      autoRun: replyVal === "manual" ? false : replyVal ? true : null,
      autoSend: replyVal ? replyVal === "auto" : null,
      ...(modelInput ? { model: modelInput.value.trim() } : {}),
      ...(workdirInput ? { workingDirectory: workdirInput.value.trim() } : {}),
      ...(baseUrlInput ? { llmBaseUrl: baseUrlInput.value.trim() } : {}),
      ...(apiKeyInput ? { llmApiKey: apiKeyInput.value } : {}),
      ...(agyModelInput ? { agyModel: agyModelInput.value.trim() } : {}),
      ...(promptInput ? { systemPrompt: promptInput.value.trim() } : {}),
    };
  }
  if (document.querySelector("#source-kb-enabled")) {
    const enabledVal = document.querySelector("#source-kb-enabled").value;
    const approvedVal = document.querySelector("#source-kb-approved").value;
    const maxNotesVal = document.querySelector("#source-kb-max-notes").value.trim();
    const maxCharsVal = document.querySelector("#source-kb-max-chars").value.trim();
    source.knowledgeBase = {
      enabled: enabledVal === "true" ? true : enabledVal === "false" ? false : null,
      requireApproved: approvedVal === "true" ? true : approvedVal === "false" ? false : null,
      localDir: document.querySelector("#source-kb-local-dir").value.trim(),
      maxNotes: maxNotesVal ? Number(maxNotesVal) : null,
      maxCharsPerNote: maxCharsVal ? Number(maxCharsVal) : null,
    };
  }
}

function codexConfigFile(home) {
  const value = String(home || "");
  return value ? `${value.replace(/[\\/]+$/, "")}/config.toml` : "";
}

function codexHomeFromConfigFile(value) {
  const file = String(value || "").trim();
  if (!file) return "";
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(file) || !/[\\/]config\.toml$/.test(file)) {
    throw new Error("Codex 配置文件必须是以 config.toml 结尾的绝对路径");
  }
  const home = file.slice(0, -"config.toml".length);
  return /^(?:\/|[A-Za-z]:[\\/])$/.test(home) ? home : home.slice(0, -1);
}

function readAssistantForm() {
  if (!document.querySelector("#assistant-mode")) return;
  Object.assign(settings.assistant, {
    mode: document.querySelector("#assistant-mode").value,
    historyTurns: Number(document.querySelector("#assistant-history").value),
    timeoutMs: Number(document.querySelector("#assistant-timeout").value),
    llmBaseUrl: document.querySelector("#assistant-base-url").value.trim(),
    llmModel: document.querySelector("#assistant-model").value.trim(),
    llmApiKey: document.querySelector("#assistant-api-key").value,
    agyBin: document.querySelector("#assistant-agy-bin").value.trim() || "agy",
    agyModel: document.querySelector("#assistant-agy-model").value.trim(),
    agyHome: document.querySelector("#assistant-agy-home").value.trim() || settings.assistant.agyHome,
    webhookUrl: document.querySelector("#assistant-webhook-url").value.trim(),
    webhookToken: document.querySelector("#assistant-webhook-token").value,
    systemPrompt: document.querySelector("#assistant-prompt").value,
    prompts: Object.fromEntries(Object.keys(ASSISTANT_PROMPTS).map((key) => [
      key, document.querySelector(`#assistant-protocol-${key}`).value,
    ])),
    codexBin: document.querySelector("#assistant-codex-bin").value.trim(),
    codexAppServerUrl: document.querySelector("#assistant-codex-app-server").value.trim(),
    codexHome: codexHomeFromConfigFile(document.querySelector("#assistant-codex-config-file").value),
    workingDirectory: document.querySelector("#assistant-working-directory").value.trim(),
    selfCodexModel: document.querySelector("#assistant-self-codex-model").value.trim(),
    selfReasoningEffort: document.querySelector("#assistant-self-reasoning-effort").value.trim(),
    otherCodexModel: document.querySelector("#assistant-other-codex-model").value.trim(),
    otherReasoningEffort: document.querySelector("#assistant-other-reasoning-effort").value.trim(),
    serviceTier: document.querySelector("#assistant-service-tier").value.trim(),
  });
  settings.caseManagement = {
    ...settings.caseManagement,
    sessionDirectory: document.querySelector("#case-session-directory").value.trim(),
    autoRun: document.querySelector("#case-auto-run").checked,
    autoSend: document.querySelector("#case-auto-send").checked,
    ownerIntermediateItems: document.querySelector(
      "#case-owner-intermediate-items",
    ).checked,
    groupContextLimit: Number(
      document.querySelector("#case-group-context-limit").value,
    ),
    groupContextRetentionHours: Number(
      document.querySelector("#case-group-context-retention").value,
    ),
    groupContextMaxMessages: Number(
      document.querySelector("#case-group-context-max").value,
    ),
    workerConcurrency: Number(
      document.querySelector("#case-worker-concurrency").value,
    ),
  };
}

function readKnowledgeForm() {
  if (!document.querySelector("#kb-enabled")) return;
  Object.assign(settings.knowledgeBase, {
    enabled: document.querySelector("#kb-enabled").checked,
    remote: document.querySelector("#kb-remote").value.trim(),
    branch: document.querySelector("#kb-branch").value.trim(),
    localDir: document.querySelector("#kb-local-dir").value.trim(),
    syncIntervalSeconds: Number(document.querySelector("#kb-interval").value),
    maxNotes: Number(document.querySelector("#kb-max-notes").value),
    maxCharsPerNote: Number(document.querySelector("#kb-max-chars").value),
    requireApproved: document.querySelector("#kb-approved").checked,
  });
}

function readCurrentForm() {
  if (activeView === "settings") {
    readAccountForm();
    readAssistantForm();
    readKnowledgeForm();
  }
  if (activeView === "chat-settings") readAssistantForm();
}

async function loadAccountAgentDoc(source) {
  const key = accountDocKey(source);
  const params = new URLSearchParams({ sourceId: source.id, transport: isTelegram(source) ? "telegram" : "pad" });
  try {
    const body = await api(`/api/admin/agent?${params}`);
    accountAgentDocs.set(key, body.document);
    return body.document;
  } catch {
    return null;
  }
}

async function load() {
  const [settingsBody, statusBody, casesBody, agentBody, knowledgeBody, directoryBody] = await Promise.all([
    api("/api/admin/settings"),
    api("/api/admin/status"),
    api(`/api/admin/cases?limit=${casePageSize}&offset=${casePage * casePageSize}`),
    api("/api/admin/agent"),
    api("/api/admin/kb/documents"),
    api("/api/admin/directory?limit=300"),
  ]);
  settings = settingsBody.settings;
  status = statusBody;
  cases = casesBody.cases || [];
  caseTotal = Number(casesBody.total || cases.length);
  caseHasMore = Boolean(casesBody.hasMore);
  workers = statusBody.workers || casesBody.workers || {};
  agentDocument = agentBody.document;
  agentDirty = false;
  accountAgentDocs.clear();
  accountAgentDirty = false;
  settings.pad ||= { sources: [] };
  settings.pad.sources ||= [];
  if (!selectedSourceInitialized && accountSources().length) {
    const preferred = accountSources().findIndex((src) => src.enabled && (sourceStatus(src)?.websocket?.connected || sourceStatus(src)?.bridge?.connected));
    const enabledIdx = accountSources().findIndex((src) => src.enabled);
    selectedSource = preferred >= 0 ? preferred : enabledIdx >= 0 ? enabledIdx : 0;
    selectedSourceInitialized = true;
  }
  await Promise.all(accountSources().map(loadAccountAgentDoc));
  knowledgeDocuments = knowledgeBody.documents || [];
  directoryEntries = directoryBody.entries || [];
  if (selectedKnowledge?.file) {
    const match = knowledgeDocuments.find(
      (document) => document.file === selectedKnowledge.file,
    );
    selectedKnowledge = match
      ? (
          await api(
            `/api/admin/kb/document?file=${encodeURIComponent(match.file)}`,
          )
        ).document
      : null;
  } else if (knowledgeDocuments[0]) {
    selectedKnowledge = (
      await api(
        `/api/admin/kb/document?file=${encodeURIComponent(knowledgeDocuments[0].file)}`,
      )
    ).document;
  }
  knowledgeDirty = false;
  if (
    selectedCase &&
    !cases.some((item) => item.case_id === caseRootId(selectedCase))
  ) {
    selectedCase = null;
  }
  if (activeView === "captured") await loadCaptured();
  document.querySelector("#service-dot").classList.add("ok");
  document.querySelector("#service-label").textContent = "服务运行中";
  dirty = false;
  saveState.textContent = "";
  if (!caseListResizing) render();
}

document.addEventListener("pointerdown", (event) => {
  casePointerSelecting = Boolean(event.target.closest(".case-workspace"));
});
document.addEventListener("pointerup", () => { casePointerSelecting = false; });
document.addEventListener("pointercancel", () => { casePointerSelecting = false; });
window.addEventListener("blur", () => { casePointerSelecting = false; });

document.addEventListener("input", (event) => {
  if (event.target.id === "agent-editor") {
    agentDirty = true;
    document.querySelector('[data-action="save-agent"]')?.removeAttribute("disabled");
    return;
  }
  if (event.target.id === "account-agent-editor") {
    accountAgentDirty = true;
    const source = accountSources()[selectedSource];
    if (source && accountAgentDocs.has(accountDocKey(source))) {
      accountAgentDocs.set(accountDocKey(source), { ...accountAgentDocs.get(accountDocKey(source)), content: event.target.value });
    }
    document.querySelector('[data-action="save-account-agent"]')?.removeAttribute("disabled");
    return;
  }
  if (event.target.id === "knowledge-editor") {
    knowledgeDirty = true;
    selectedKnowledge.content = event.target.value;
    document.querySelector('[data-action="save-kb"]')?.removeAttribute("disabled");
    return;
  }
  if (event.target.id === "knowledge-file") {
    knowledgeDirty = true;
    selectedKnowledge.file = event.target.value;
    document.querySelector('[data-action="save-kb"]')?.removeAttribute("disabled");
    return;
  }
  if (!event.target.matches("[data-dirty]")) return;
  dirty = true;
  saveState.textContent = "未保存";
  if (event.target.id === "source-ws-port") {
    const source = settings.pad.sources[selectedSource];
    const port = event.target.value.trim();
    const wxid = document.querySelector("#source-wxid").value.trim();
    document.querySelector("#source-ws").value =
      port && wxid ? `ws://127.0.0.1:${port}/ws/${wxid}` : "";
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.matches("[data-case-session]")) {
    const rootCaseId = event.target.dataset.caseSession;
    const targetCaseId = event.target.value;
    caseSessionSelections.set(rootCaseId, targetCaseId);
    persistCaseSessionSelections();
    try {
      await loadCase(targetCaseId);
    } catch (error) {
      showNotice(error.message, true);
    }
    return;
  }
  if (event.target.matches("[data-dirty]")) {
    dirty = true;
    saveState.textContent = "未保存";
    if (event.target.id === "source-assistant-mode") {
      readAccountForm();
      render();
    }
  }
});

document.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter") return;
  if (event.target.id === "captured-query") {
    event.preventDefault();
    try {
      capturedSource = document.querySelector("#captured-source").value;
      capturedChatType = document.querySelector("#captured-chat-type").value;
      capturedResult = document.querySelector("#captured-result").value;
      capturedQuery = event.target.value.trim();
      capturedPage = 0;
      await loadCaptured();
      render();
    } catch (error) {
      showNotice(error.message, true);
    }
    return;
  }
  if (event.target.id !== "directory-query") return;
  event.preventDefault();
  try {
    directorySource = document.querySelector("#directory-source").value;
    directoryType = document.querySelector("#directory-type").value;
    directoryQuery = event.target.value.trim();
    await loadDirectory();
    render();
  } catch (error) {
    showNotice(error.message, true);
  }
});

document.addEventListener("toggle", (event) => {
  const key = event.target.dataset?.settingsFold;
  if (!key) return;
  if (event.target.open) settingsFoldOpen.add(key);
  else settingsFoldOpen.delete(key);
}, true);

document.addEventListener("click", async (event) => {
  const nav = event.target.closest("[data-view]");
  if (nav) {
    nav.closest("#header-settings")?.removeAttribute("open");
    if (
      activeView === "knowledge" &&
      nav.dataset.view !== "knowledge" &&
      knowledgeDirty &&
      !confirm("当前知识文档尚未保存，仍要离开吗？")
    ) return;
    readCurrentForm();
    activeView = nav.dataset.view;
    history.replaceState(null, "", `#${activeView}`);
    if (activeView === "captured") await loadCaptured();
    if (activeView === "directory") await loadDirectory();
    render();
    return;
  }
  const scopeButton = event.target.closest("[data-settings-scope]");
  if (scopeButton) {
    if (accountAgentDirty && !confirm("当前账号的 AGENTS.md 尚未保存，仍要切换吗？")) return;
    readCurrentForm();
    accountAgentDirty = false;
    settingsScope = scopeButton.dataset.settingsScope;
    render();
    return;
  }
  const accountTabButton = event.target.closest("[data-account-tab]");
  if (accountTabButton) {
    if (accountSettingsTab === "agent" && accountAgentDirty && !confirm("当前账号的 AGENTS.md 尚未保存，仍要切换标签页吗？")) return;
    readAccountForm();
    accountAgentDirty = false;
    accountSettingsTab = accountTabButton.dataset.accountTab;
    const source = accountSources()[selectedSource];
    if (accountSettingsTab === "agent" && source?.id && !accountAgentDocs.has(accountDocKey(source))) {
      await loadAccountAgentDoc(source);
    }
    render();
    return;
  }
  const sourceButton = event.target.closest("[data-source-index]");
  if (sourceButton) {
    if (accountAgentDirty && !confirm("当前账号的 AGENTS.md 尚未保存，仍要切换账号吗？")) return;
    readCurrentForm();
    accountAgentDirty = false;
    accountBackendTestResult = null;
    settingsScope = "account";
    selectedSource = Number(sourceButton.dataset.sourceIndex);
    const source = accountSources()[selectedSource];
    if (source?.id && !accountAgentDocs.has(accountDocKey(source))) {
      await loadAccountAgentDoc(source);
    }
    render();
    return;
  }
  const caseButton = event.target.closest("[data-case-select]");
  if (caseButton) {
    await loadCase(caseButton.dataset.caseSelect);
    return;
  }
  const knowledgeButton = event.target.closest("[data-kb-file]");
  if (knowledgeButton) {
    if (knowledgeDirty && !confirm("当前知识文档尚未保存，仍要切换吗？")) return;
    selectedKnowledge = (
      await api(
        `/api/admin/kb/document?file=${encodeURIComponent(knowledgeButton.dataset.kbFile)}`,
      )
    ).document;
    knowledgeDirty = false;
    render();
    return;
  }
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action) return;
  try {
    if (action === "captured-search") {
      capturedSource = document.querySelector("#captured-source").value;
      capturedChatType = document.querySelector("#captured-chat-type").value;
      capturedResult = document.querySelector("#captured-result").value;
      capturedQuery = document.querySelector("#captured-query").value.trim();
      capturedPage = 0;
      await loadCaptured();
      render();
    } else if (action === "captured-prev" && capturedPage > 0) {
      capturedPage -= 1;
      await loadCaptured();
      render();
    } else if (action === "captured-next" && capturedHasMore) {
      capturedPage += 1;
      await loadCaptured();
      render();
    } else if (action === "captured-replay") {
      const id = Number(event.target.closest("[data-captured-id]").dataset.capturedId);
      await replayCaptured(capturedMessages.find((message) => message.id === id));
    } else if (action === "add-telegram" || action === "reauthorize-telegram") {
      if (dirty || accountAgentDirty) throw new Error("请先保存配置");
      telegramDialog(action === "reauthorize-telegram" ? accountSources()[selectedSource] : null);
    } else if (action === "add-source") {
      readCurrentForm();
      settings.pad.sources.push({
        id: `account-${settings.pad.sources.length + 1}`,
        displayName: `微信账号 ${settings.pad.sources.length + 1}`,
        selfId: "",
        enabled: true,
        wsUrl: "",
        apiUrl: "http://127.0.0.1:18102/api",
        accessToken: "",
        accessTokenFile: "",
        allowSelf: false,
        selfChatPeers: [],
        acceptSelfChatPeerMessages: false,
        ignoreAllowlist: false,
        keywordOnly: false,
        allowlistOnly: false,
        allowedChatIds: [],
        blockedChatIds: [],
        allowedSenderIds: [],
        blockedSenderIds: [],
        privateNicknameAllowlist: [],
        triggerKeywords: ["webot"],
        botNames: ["Webot"],
        assistant: {},
        knowledgeBase: {},
      });
      settingsScope = "account";
      accountSettingsTab = "ingress";
      selectedSource = settings.pad.sources.length - 1;
      dirty = true;
      saveState.textContent = "未保存";
      render();
    } else if (action === "delete-source") {
      const source = accountSources()[selectedSource];
      if (isTelegram(source)) {
        if (dirty) throw new Error("请先保存配置");
        if (!confirm(`从 Webot 移除 ${source.displayName}？保留历史和本机会话文件，不会注销 Telegram 设备。`)) return;
        await updateTelegramSources(settings.telegram.sources.filter((s) => s !== source));
        return;
      }
      settings.pad.sources.splice(selectedSource, 1);
      selectedSource = Math.max(0, selectedSource - 1);
      dirty = true;
      saveState.textContent = "未保存";
      render();
    } else if (action === "toggle-source") {
      if (dirty) throw new Error("请先保存配置");
      const source = accountSources()[selectedSource];
      if (isTelegram(source)) {
        await updateTelegramSources(settings.telegram.sources.map((s) =>
          s === source ? { ...s, enabled: !s.enabled } : s));
        return;
      }
      const button = event.target.closest("[data-action]");
      button.disabled = true;
      try {
        const result = await api("/api/admin/opt/enabled", {
          method: "POST",
          body: JSON.stringify({ sourceId: source.id, enabled: !source.enabled }),
        });
        settings = result.settings;
        chatAccounts = [];
        showNotice(result.apply?.mode === "controlled-idle"
          ? "通道配置已保存，停用立即生效，连接将在空闲时更新"
          : source.enabled ? "通道已停用" : "通道已启用");
        status = await api("/api/admin/status");
        workers = status.workers;
      } finally {
        button.disabled = false;
        render();
      }
    } else if (action === "test-source") {
      const source = accountSources()[selectedSource];
      const tg = isTelegram(source);
      if (!tg && dirty) throw new Error("请先保存配置");
      const button = event.target.closest("[data-action]");
      button.disabled = true;
      button.querySelector("span").textContent = "检测中…";
      try {
        const result = await api(tg ? "/api/admin/telegram/test" : "/api/admin/opt/test", {
          method: "POST", body: JSON.stringify({ sourceId: source.id }),
        });
        const probe = result.source;
        const detail = probe.ready ? `连接检测通过${tg ? ` · ${probe.latencyMs} ms` : ""}` :
          `连接未就绪：${probe.lastError || probe.state}`;
        showNotice(`${source.displayName || source.id}：${detail}`, !probe.ready);
        status = await api("/api/admin/status");
        refreshConnections();
      } finally {
        button.disabled = false;
        button.querySelector("span").textContent = "检测连接";
      }
    } else if (action === "directory-search") {
      directorySource = document.querySelector("#directory-source").value;
      directoryType = document.querySelector("#directory-type").value;
      directoryQuery = document.querySelector("#directory-query").value.trim();
      await loadDirectory();
      render();
    } else if (action === "sync-directory") {
      if (directorySyncing) return;
      directorySource = document.querySelector("#directory-source").value;
      const sourceName = directorySource
        ? settings.pad.sources.find((source) => source.id === directorySource)?.displayName || directorySource
        : "全部账号";
      directorySyncing = true;
      directorySyncTone = "running";
      directorySyncMessage = `${sourceName}通讯录同步中…`;
      showNotice("通讯录同步已开始");
      render();
      try {
        const result = await api("/api/admin/directory/sync", {
          method: "POST",
          body: JSON.stringify({ sourceId: directorySource }),
        });
        await loadDirectory();
        const sources = Array.isArray(result.sources) ? result.sources : [];
        const discovered = sources.reduce(
          (total, source) => total + Number(source.discovered || 0),
          0,
        );
        const resolved = sources.reduce(
          (total, source) => total + Number(source.resolved || 0),
          0,
        );
        directorySyncTone = "success";
        directorySyncMessage = `同步完成：发现 ${discovered} 个，解析 ${resolved} 个，写入 ${Number(result.imported || 0)} 条`;
        showNotice(directorySyncMessage);
      } catch (error) {
        directorySyncTone = "error";
        directorySyncMessage = `同步失败：${error.message}`;
        throw error;
      } finally {
        directorySyncing = false;
        render();
      }
    } else if (action === "copy-case-id") {
      await navigator.clipboard.writeText(event.target.closest("[data-case-id]").dataset.caseId);
      showNotice("Case ID 已复制");
    } else if (action === "copy-directory-id") {
      await navigator.clipboard.writeText(
        event.target.closest("[data-directory-id]").dataset.directoryId,
      );
      showNotice("ID 已复制");
    } else if (action === "sync-kb") {
      readKnowledgeForm();
      if (dirty) throw new Error("请先保存配置");
      if (knowledgeDirty) throw new Error("请先保存当前知识文档");
      const result = await api("/api/admin/kb/sync", { method: "POST" });
      showNotice(result.knowledgeBase.ready ? "知识库同步完成" : `同步失败：${result.knowledgeBase.lastError}`);
      await load();
    } else if (action === "save-agent") {
      agentDocument = (
        await api("/api/admin/agent", {
          method: "PUT",
          body: JSON.stringify({
            content: document.querySelector("#agent-editor").value,
            baseHash: agentDocument.hash,
          }),
        })
      ).document;
      agentDirty = false;
      showNotice("全局 AGENTS.md 已保存，下一个 worker 会读取新策略");
      render();
    } else if (action === "copy-global-agent") {
      const source = accountSources()[selectedSource];
      if (!source) return;
      const existing = accountAgentDocs.get(accountDocKey(source)) || { sourceId: source.id, custom: false, inherited: true, hash: "" };
      accountAgentDocs.set(accountDocKey(source), { ...existing, content: agentDocument?.content || "" });
      accountAgentDirty = true;
      render();
      document.querySelector("#account-agent-editor")?.focus();
    } else if (action === "save-account-agent") {
      const source = accountSources()[selectedSource];
      if (!source) return;
      const existing = accountAgentDocs.get(accountDocKey(source));
      const updated = (
        await api("/api/admin/agent", {
          method: "PUT",
          body: JSON.stringify({
            sourceId: source.id,
            transport: isTelegram(source) ? "telegram" : "pad",
            content: document.querySelector("#account-agent-editor").value,
            baseHash: existing?.hash || "",
          }),
        })
      ).document;
      accountAgentDocs.set(accountDocKey(source), updated);
      accountAgentDirty = false;
      showNotice(updated.custom
        ? `账号「${source.displayName || source.id}」的独立 AGENTS.md 已保存`
        : `账号「${source.displayName || source.id}」已恢复继承全局 AGENTS.md`);
      render();
    } else if (action === "reset-account-agent") {
      const source = accountSources()[selectedSource];
      if (!source || !confirm(`清除「${source.displayName || source.id}」的独立 AGENTS.md，恢复继承全局策略？`)) return;
      const existing = accountAgentDocs.get(accountDocKey(source));
      const updated = (
        await api("/api/admin/agent", {
          method: "PUT",
          body: JSON.stringify({
            sourceId: source.id,
            transport: isTelegram(source) ? "telegram" : "pad",
            content: "",
            baseHash: existing?.hash || "",
          }),
        })
      ).document;
      accountAgentDocs.set(accountDocKey(source), updated);
      accountAgentDirty = false;
      showNotice("已恢复继承全局 AGENTS.md");
      render();
    } else if (action === "test-account-backend") {
      readAccountForm();
      if (dirty) throw new Error("请先点击右上角「保存配置」，再测试账号 AI 后端");
      const source = accountSources()[selectedSource];
      if (!source) return;
      accountBackendTesting = true;
      accountBackendTestResult = null;
      render();
      try {
        const result = await api("/chat/test-backend", {
          method: "POST",
          headers: { "X-Webot-Chat": "1" },
          body: JSON.stringify({ transport: isTelegram(source) ? "telegram" : "pad", sourceId: source.id }),
        });
        accountBackendTestResult = {
          sourceId: source.id,
          ok: true,
          text: result.summary || `连接正常（${result.latencyMs || 0}ms）`,
        };
        showNotice(accountBackendTestResult.text);
      } catch (error) {
        accountBackendTestResult = {
          sourceId: source.id,
          ok: false,
          text: error.message || "测试失败",
        };
        throw error;
      } finally {
        accountBackendTesting = false;
        render();
      }
    } else if (action === "new-kb") {
      if (knowledgeDirty && !confirm("当前知识文档尚未保存，仍要新建吗？")) return;
      const date = new Date().toISOString().slice(0, 10);
      selectedKnowledge = {
        file: "owner/new-note.md",
        content: `---\napproved: true\naudience: owner\nupdated: ${date}\n---\n# 新知识\n\n`,
        hash: "",
      };
      knowledgeDirty = true;
      knowledgeMode = "source";
      render();
      document.querySelector("#knowledge-file")?.focus();
    } else if (action === "knowledge-mode") {
      if (selectedKnowledge && document.querySelector("#knowledge-editor")) {
        selectedKnowledge.content = document.querySelector("#knowledge-editor").value;
      }
      knowledgeMode = event.target.closest("[data-mode]").dataset.mode;
      render();
    } else if (action === "save-kb") {
      selectedKnowledge.content = document.querySelector("#knowledge-editor").value;
      selectedKnowledge.file = document.querySelector("#knowledge-file").value.trim();
      selectedKnowledge = (
        await api("/api/admin/kb/document", {
          method: "PUT",
          body: JSON.stringify({
            file: selectedKnowledge.file,
            content: selectedKnowledge.content,
            baseHash: selectedKnowledge.hash || "",
          }),
        })
      ).document;
      knowledgeDirty = false;
      knowledgeDocuments = (
        await api("/api/admin/kb/documents")
      ).documents;
      showNotice("知识文档已保存");
      render();
    } else if (action === "delete-kb") {
      if (!confirm(`删除 ${selectedKnowledge.file}？`)) return;
      await api("/api/admin/kb/document", {
        method: "DELETE",
        body: JSON.stringify({
          file: selectedKnowledge.file,
          baseHash: selectedKnowledge.hash,
        }),
      });
      selectedKnowledge = null;
      knowledgeDirty = false;
      knowledgeDocuments = (
        await api("/api/admin/kb/documents")
      ).documents;
      if (knowledgeDocuments[0]) {
        selectedKnowledge = (
          await api(
            `/api/admin/kb/document?file=${encodeURIComponent(knowledgeDocuments[0].file)}`,
          )
        ).document;
      }
      showNotice("知识文档已删除");
      render();
    } else if (action === "probe-all") {
      for (const source of settings.pad.sources) {
        await api("/api/admin/opt/test", {
          method: "POST",
          body: JSON.stringify({ sourceId: source.id }),
        });
      }
      await load();
    } else if (action === "run-case") {
      const target = event.target.closest("[data-case-id]");
      await api("/api/admin/case/run", {
        method: "POST",
        body: JSON.stringify({ caseId: target.dataset.caseId }),
      });
      await refreshCases(true);
    } else if (action === "stop-case") {
      const target = event.target.closest("[data-case-id]");
      await api("/api/admin/case/stop", {
        method: "POST",
        body: JSON.stringify({ caseId: target.dataset.caseId }),
      });
      await refreshCases(true);
    } else if (action === "discard-case") {
      const target = event.target.closest("[data-case-id]");
      if (!confirm("丢弃本批待处理消息？历史上下文保留，之后仍可手动运行。")) return;
      const result = await api("/api/admin/case/discard", {
        method: "POST", body: JSON.stringify({ caseId: target.dataset.caseId }),
      });
      await refreshCases(true);
      showNotice(result.text);
    } else if (action === "clear-case") {
      const target = event.target.closest("[data-case-id]");
      if (!confirm("清除当前上下文和模型/effort 覆盖，恢复后台默认模型并保留历史记录，继续吗？")) return;
      const result = await api("/api/admin/case/clear", {
        method: "POST",
        body: JSON.stringify({ caseId: target.dataset.caseId }),
      });
      await refreshCases(true);
      showNotice(result.text);
    } else if (action === "reset-session") {
      const target = event.target.closest("[data-case-id]");
      if (!confirm("重置后下一次将创建新的 Codex Session，继续吗？")) return;
      await api("/api/admin/case/session/reset", {
        method: "POST",
        body: JSON.stringify({ caseId: target.dataset.caseId }),
      });
      await refreshCases(true);
    } else if (action === "send-draft") {
      const target = event.target.closest("[data-draft-id]");
      if (!confirm("发送这个 draft 到原会话？")) return;
      await api("/api/admin/case/send", {
        method: "POST",
        body: JSON.stringify({
          caseId: target.dataset.caseId,
          draftId: Number(target.dataset.draftId),
        }),
      });
      await refreshCases(true);
    } else if (action === "case-history") {
      const target = event.target.closest("[data-case-id]");
      const expanded = target.dataset.expanded !== "1";
      caseHistoryExpanded.set(target.dataset.caseId, expanded);
      caseViewStates.delete(target.dataset.caseId);
      await loadCase(target.dataset.caseId, { preserveView: false });
    } else if (action === "case-prev" && casePage > 0) {
      captureCaseViewState();
      casePage -= 1;
      selectedCase = null;
      await refreshCases(false);
    } else if (action === "case-next" && caseHasMore) {
      captureCaseViewState();
      casePage += 1;
      selectedCase = null;
      await refreshCases(false);
    } else if (action === "discard-queue") {
      if (!confirm("丢弃全部排队任务？正在运行的任务继续执行，历史上下文保留，之后可手动运行。")) return;
      const result = await api("/api/admin/workers/discard", { method: "POST" });
      await refreshCases(true);
      showNotice(`已丢弃 ${result.discardedCaseIds.length} 个排队任务`);
    } else if (action === "auto-reply-toggle") {
      const enabled = event.target.checked;
      event.target.disabled = true;
      try {
        const result = await api("/api/admin/auto-reply", {
          method: "POST", body: JSON.stringify({ enabled }),
          headers: { "X-Webot-Restart-Token": document.querySelector('meta[name="webot-restart-token"]').content },
        });
        workers = result.workers;
        content.querySelector(".chat-frame")?.contentWindow?.postMessage({ type: "webot:refresh-accounts" }, location.origin);
        showNotice(enabled ? "已恢复按账号和会话策略发送" : "自动回复已关闭，AI 回复将保留为草稿");
      } finally {
        renderHeaderControls();
      }
    } else if (action === "workers-toggle") {
      const paused = !event.target.checked;
      event.target.disabled = true;
      try {
        let confirmation;
        do {
          const result = await api("/api/admin/workers/pause", {
            method: "POST", body: JSON.stringify({ paused, confirmation }),
          });
          workers = result.workers;
          if (!result.confirmationRequired) break;
          if (!confirm(`当前有 ${result.pending} 个待处理会话，其中 ${result.blocked} 个因通道停用或历史隔离不会自动运行。开启后，其他排队任务可能立即回复历史消息。确认开启 Workers？`)) return;
          confirmation = result.confirmation;
        } while (confirmation);
        if (activeView === "cases") await refreshCases(false);
        showNotice(paused ? "Workers 已暂停" : "Workers 已开启");
      } finally {
        event.target.disabled = false;
        renderHeaderControls();
      }

    }
  } catch (error) {
    showNotice(error.message, true);
  }
});

async function loadCase(caseId, options = {}) {
  if (options.preserveView !== false) captureCaseViewState();
  const history = caseHistoryExpanded.get(caseId) ? "1" : "0";
  const requestId = ++caseSelectionRequest;
  caseSelectionLoading += 1;
  try {
    const detail = (
      await api(
        `/api/admin/case?caseId=${encodeURIComponent(caseId)}&history=${history}`,
      )
    ).case;
    if (requestId !== caseSelectionRequest) return;
    selectedCase = detail;
    rememberCaseSessionSelection(detail);
    render();
  } finally {
    caseSelectionLoading = Math.max(0, caseSelectionLoading - 1);
  }
}

function caseSessionSelectFocused() {
  return Boolean(document.activeElement?.matches("[data-case-session]"));
}

function caseInteractionActive(selector = ".case-workspace") {
  if (casePointerSelecting || caseSessionSelectFocused()) return true;
  const selection = document.getSelection?.();
  return Boolean(selection && !selection.isCollapsed &&
    [selection.anchorNode, selection.focusNode].some((node) =>
      (node?.nodeType === 1 ? node : node?.parentElement)?.closest(selector)));
}

function patchCasePanels(listChanged, detailChanged) {
  const template = document.createElement("template");
  template.innerHTML = caseWorkspaceHtml();
  if (listChanged) {
    const list = document.querySelector(".case-list-pane");
    list.replaceChildren(...template.content.querySelector(".case-list-pane").childNodes);
  }
  if (detailChanged && selectedCase) {
    const pane = document.querySelector(".case-detail-pane");
    const next = template.content.querySelector(".case-detail-pane");
    // Keep IDs and their DOM nodes stable; update values only when they change.
    const stats = pane.querySelectorAll(".codex-session-stat span, .codex-session-stat strong, .codex-session-stat small");
    const nextStats = next.querySelectorAll(".codex-session-stat span, .codex-session-stat strong, .codex-session-stat small");
    stats.forEach((node, index) => {
      if (node.textContent !== nextStats[index].textContent) node.textContent = nextStats[index].textContent;
      if (node.title !== nextStats[index].title) node.title = nextStats[index].title;
    });
    const actions = pane.querySelector(".inline-actions");
    const nextActions = next.querySelector(".inline-actions");
    if (actions.dataset.runState !== nextActions.dataset.runState) {
      actions.replaceChildren(...nextActions.childNodes);
      actions.dataset.runState = nextActions.dataset.runState;
    }
    const schedule = pane.querySelector(".case-run-schedule");
    const nextSchedule = next.querySelector(".case-run-schedule");
    schedule.hidden = nextSchedule.hidden;
    if (schedule.textContent !== nextSchedule.textContent) schedule.textContent = nextSchedule.textContent;
    const scroll = pane.querySelector(".case-detail-scroll");
    scroll.replaceChildren(...next.querySelector(".case-detail-scroll").childNodes);
    restoreCaseViewState(selectedCase.case_id);
  }
  renderHeaderControls();
  icons();
}

async function refreshCases(includeDetail = false, polling = false) {
  const selectionArea = polling ? ".case-detail-scroll, .case-list-pane" : ".case-workspace";
  if (caseInteractionActive(selectionArea)) return;
  const selectionRequest = caseSelectionRequest;
  const selectedCaseId = selectedCase?.case_id;
  const oldList = JSON.stringify([cases, caseTotal, caseHasMore, workers]);
  const oldItem = cases.find((item) => item.case_id === caseRootId(selectedCase));
  const oldSummary = caseSessionSummary(oldItem || {}, selectedCaseId);
  if (includeDetail) captureCaseViewState();
  const body = await api(
    `/api/admin/cases?limit=${casePageSize}&offset=${casePage * casePageSize}`,
  );
  if (selectionRequest !== caseSelectionRequest || caseSelectionLoading) return;
  if (!body.cases?.length && casePage > 0 && Number(body.total || 0) > 0) {
    casePage = Math.max(0, Math.ceil(Number(body.total) / casePageSize) - 1);
    return refreshCases(includeDetail, polling);
  }
  const nextCases = body.cases || [];
  const nextTotal = Number(body.total || nextCases.length);
  const nextHasMore = Boolean(body.hasMore);
  const nextWorkers = body.workers || {};
  const newItem = nextCases.find((item) => item.case_id === caseRootId(selectedCase));
  const newSummary = caseSessionSummary(newItem || {}, selectedCaseId);
  const running = selectedCase?.workerSession?.status === "running" ||
    newSummary?.workerStatus === "running" || newItem?.worker_status === "running";
  const summaryChanged = JSON.stringify(oldSummary || oldItem) !== JSON.stringify(newSummary || newItem);
  let detailChanged = false;
  let nextDetail = selectedCase;
  if (includeDetail && selectedCaseId && (!polling || running || summaryChanged)) {
    const history = caseHistoryExpanded.get(selectedCaseId) ? "1" : "0";
    const detail = (
      await api(
        `/api/admin/case?caseId=${encodeURIComponent(selectedCaseId)}&history=${history}`,
      )
    ).case;
    if (selectionRequest !== caseSelectionRequest || caseSelectionLoading) return;
    detailChanged = JSON.stringify(selectedCase) !== JSON.stringify(detail);
    nextDetail = detail;
  }
  if (caseListResizing || caseInteractionActive(selectionArea)) return;
  cases = nextCases;
  caseTotal = nextTotal;
  caseHasMore = nextHasMore;
  workers = nextWorkers;
  selectedCase = nextDetail;
  if (polling) {
    const listChanged = oldList !== JSON.stringify([cases, caseTotal, caseHasMore, workers]);
    if (listChanged || detailChanged) patchCasePanels(listChanged, detailChanged);
  } else render();
}

async function reloadForRuntimeRevisionChange() {
  const nextStatus = await api("/api/admin/status");
  const revision = String(nextStatus.runtime?.sourceRevision || "");
  status = nextStatus;
  refreshConnections();
  if (status.workers) {
    workers = status.workers;
    renderHeaderControls();
  }
  if (restartStartedAt !== null && nextStatus.restart?.error) {
    restartStartedAt = null;
    restartExpectedRevision = "";
    showNotice(nextStatus.restart.error, true);
  }
  if (restartStartedAt !== null && nextStatus.service === "webot" &&
      nextStatus.runtime?.startedAt &&
      nextStatus.runtime.startedAt !== restartStartedAt &&
      (!restartExpectedRevision || revision === restartExpectedRevision)) {
    restartStartedAt = null;
    if (!dirty && !knowledgeDirty && !agentDirty) {
      window.location.reload();
      return;
    }
    showNotice("Webot 已重载，请保存当前编辑后刷新页面");
  }
  renderRuntimeIdentity();
  if (restartStartedAt !== null) return;
  if (!pageRuntimeRevision || !revision || revision === pageRuntimeRevision) return;
  if (dirty || knowledgeDirty || agentDirty) {
    if (runtimeUpdateNoticeRevision !== revision) {
      runtimeUpdateNoticeRevision = revision;
      showNotice("Webot 已加载新版本；请保存当前编辑后刷新页面", true);
    }
    return;
  }
  window.location.reload();
}

window.setInterval(() => {
  if (activeView === "cases" && !dirty && !caseListResizing && !caseSelectionLoading && !caseInteractionActive(".case-detail-scroll, .case-list-pane")) {
    refreshCases(Boolean(selectedCase), true).catch(() => {});
  }
}, 3000);

window.setInterval(() => {
  reloadForRuntimeRevisionChange().catch(() => {});
}, 5000);

document.querySelector("#save-button").addEventListener("click", async () => {
  try {
    readCurrentForm();
    saveState.textContent = "保存中";
    const body = await api("/api/admin/settings", {
      method: "PUT",
      body: JSON.stringify(settings),
    });
    settings = body.settings;
    chatAccounts = [];
    dirty = false;
    saveState.textContent = "已保存";
    showNotice(
      body.apply?.mode === "controlled-idle"
        ? "配置已保存，任务空闲时受控重载；新任务继续处理"
        : body.apply?.mode === "controlled-restart"
          ? "配置已保存，正在受控重载"
          : "配置已动态生效",
    );
    status = await api("/api/admin/status");
    workers = status.workers;
    render();
  } catch (error) {
    saveState.textContent = "保存失败";
    showNotice(error.message, true);
  }
});

document.querySelector("#refresh-button").addEventListener("click", () => {
  readCurrentForm();
  if (dirty || knowledgeDirty || agentDirty) {
    showNotice("存在未保存内容", true);
    return;
  }
  load().catch((error) => showNotice(error.message, true));
});

async function requestConsoleRestart(mode) {
  readCurrentForm();
  if (dirty || knowledgeDirty || agentDirty) {
    showNotice("请先保存当前编辑，再更新重启 Webot", true);
    return;
  }
  const stopRunning = mode === "stop_running";
  const prompt = stopRunning
    ? "停止正在运行的任务并立即重启 Webot？被停止的任务不会自动重跑，排队消息、账号、配置和聊天记录会保留。"
    : "任务空闲后自动更新并重启 Webot？将加载本地最新提交，不拉取远程代码。已暂停的自动任务会保留，重启后仍暂停。";
  if (!window.confirm(prompt)) return;
  const button = document.querySelector(
    stopRunning ? "#restart-button" : "#auto-update-button",
  );
  button.disabled = true;
  try {
    const body = await api("/api/admin/service/restart", {
      method: "POST",
      headers: {
        "X-Webot-Restart-Token": document.querySelector('meta[name="webot-restart-token"]').content,
      },
      body: JSON.stringify({ confirm: true, mode }),
    });
    restartStartedAt = status?.runtime?.startedAt || null;
    restartExpectedRevision = body.restart.revision || "";
    status.restart.pending = true;
    status.restart.stopRunning = stopRunning;
    showNotice(body.restart.message, !(body.restart.requested || body.restart.pending));
    renderRuntimeIdentity();
  } catch (error) {
    showNotice(`未确认重载结果：${error.message}。请刷新状态后检查，勿重复提交。`, true);
  }
}

document.querySelector("#restart-button").addEventListener("click", () =>
  requestConsoleRestart("stop_running"),
);

document.querySelector("#auto-update-button").addEventListener("click", () =>
  requestConsoleRestart("idle"),
);

function selectChatWorkspaceAccount(key, view) {
  const previousFrame = content.querySelector(".chat-frame");
  const select = () => {
    const frame = content.querySelector(".chat-frame");
    frame?.contentWindow?.postMessage({ type: "webot:select-account", key, view }, location.origin);
  };
  if (activeView !== "chat") {
    activeView = "chat";
    history.replaceState(null, "", "#chat");
    render();
  }
  if (previousFrame) select();
  else content.querySelector(".chat-frame")?.addEventListener("load", select, { once: true });
}

document.querySelector("#header-account-switcher")?.addEventListener("change", (event) => {
  const key = event.target.value;
  if (!key) return;
  activeChatAccountKey = key;
  selectChatWorkspaceAccount(key);
});

document.querySelector("#header-account-switcher")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-account-action]");
  if (!button) return;
  if (button.dataset.accountAction === "copy") {
    const copied = await copyText(button.dataset.accountName);
    showNotice(copied ? "账号名称已复制" : "复制失败，请重试", !copied);
    return;
  }
  if (dirty || accountAgentDirty || agentDirty) {
    showNotice("请先保存当前配置，再修改账号名称", true);
    return;
  }
  const key = button.dataset.accountKey;
  const separator = key.indexOf(":");
  const transport = key.slice(0, separator);
  const sourceId = key.slice(separator + 1);
  const source = settings?.[transport]?.sources?.find((item) => item.id === sourceId);
  const dialog = document.querySelector("#account-name-dialog");
  dialog.dataset.transport = transport;
  dialog.dataset.sourceId = sourceId;
  document.querySelector("#account-name-input").value =
    source?.displayName || chatAccounts.find((account) => account.key === key)?.name || sourceId;
  document.querySelector("#account-name-error").hidden = true;
  dialog.showModal();
  document.querySelector("#account-name-input").select();
});

document.querySelector("#account-name-cancel").addEventListener("click", () =>
  document.querySelector("#account-name-dialog").close(),
);

document.querySelector("#account-name-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const dialog = document.querySelector("#account-name-dialog");
  const button = document.querySelector("#account-name-save");
  const name = document.querySelector("#account-name-input").value.trim();
  if (!name || button.disabled) return;
  const { transport, sourceId } = dialog.dataset;
  button.disabled = true;
  const errorMessage = document.querySelector("#account-name-error");
  errorMessage.hidden = true;
  try {
    const body = await api("/chat/account-name", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Webot-Chat": "1" },
      body: JSON.stringify({ transport, sourceId, name }),
    });
    const source = settings?.[transport]?.sources?.find((item) => item.id === sourceId);
    if (source) source.displayName = body.account.name;
    chatAccounts = chatAccounts.map((account) => account.key === `${transport}:${sourceId}`
      ? { ...account, name: body.account.name } : account);
    dialog.close();
    renderHeaderAccountSwitcher();
    if (activeView === "settings") { renderSettings(); icons(); }
    content.querySelector(".chat-frame")?.contentWindow?.postMessage({
      type: "webot:refresh-accounts",
    }, location.origin);
    showNotice("账号名称已保存");
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#header-settings")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-chat-open]");
  if (!button) return;
  event.currentTarget.open = false;
  selectChatWorkspaceAccount(activeChatAccountKey, button.dataset.chatOpen);
});

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin) return;
  if (event.data?.type === "webot:accounts" && Array.isArray(event.data.accounts)) {
    chatAccounts = event.data.accounts;
    if (event.data.activeKey) activeChatAccountKey = event.data.activeKey;
    renderHeaderAccountSwitcher();
    if (activeChatAccountKey && event.data.activeKey && activeChatAccountKey !== event.data.activeKey) {
      const frame = content.querySelector(".chat-frame");
      frame?.contentWindow?.postMessage({ type: "webot:select-account", key: activeChatAccountKey }, location.origin);
    }
  }
});

load().catch((error) => {
  document.querySelector("#service-label").textContent = "服务不可用";
  showNotice(error.message, true);
  render();
});
