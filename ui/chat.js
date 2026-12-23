import {
  Activity,
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ContactRound,
  Copy,
  Cpu,
  CreditCard,
  Eraser,
  ExternalLink,
  FileEdit,
  FileText,
  Film,
  Globe,
  Image,
  KeyRound,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Newspaper,
  PanelRight,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  UserCheck,
  Users,
  X,
  Zap,
  createIcons,
} from "lucide";
import { chatApi } from "./chat/api.js";
import { renderContactList, renderContactProfile } from "./chat/contacts-view.js";
import { renderConversationDrawer } from "./chat/drawer.js";
import { renderAccountSettingsView } from "./chat/settings-view.js";
import {
  aiStateMeta,
  attachmentLabel,
  channelBadge,
  copyText,
  el,
  formatDividerTime,
  formatShortTime,
  icon,
  makeAvatar,
} from "./chat/utils.js";

const ICONS = {
  Activity,
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ContactRound,
  Copy,
  Cpu,
  CreditCard,
  Eraser,
  ExternalLink,
  FileEdit,
  FileText,
  Film,
  Globe,
  Image,
  KeyRound,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Newspaper,
  PanelRight,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  UserCheck,
  Users,
  X,
  Zap,
};

function hydrateIcons() {
  createIcons({ icons: ICONS, attrs: { "stroke-width": 1.8 } });
}

const $ = (id) => document.getElementById(id);
const workspaceParams = new URLSearchParams(location.search);
const hostedInAdmin = workspaceParams.get("host") === "admin";
const workspace = $("chat-workspace");
const accountBar = $("account-bar");
const accountListEl = $("account-list");
const listPane = $("list-pane");
const listHeading = $("list-heading");
const listAccountSub = $("list-account-sub");
const searchInput = $("search-input");
const filterBar = $("filter-bar");
const listScroll = $("list-scroll");
const newChatBtn = $("new-chat-btn");
const syncContactsBtn = $("sync-contacts-btn");
const chatStage = $("chat-stage");
const chatHeader = $("chat-header");
const chatHeaderAvatar = $("chat-header-avatar");
const chatTitle = $("chat-title");
const chatTypeTag = $("chat-type-tag");
const chatPeer = $("chat-peer");
const drawerToggle = $("drawer-toggle");
const convDrawer = $("conv-drawer");
const chatEmpty = $("chat-empty");
const timeline = $("timeline");
const olderBtn = $("older-btn");
const messagesEl = $("messages");
const caseLiveBar = $("case-live-bar");
const composer = $("composer");
const messageInput = $("message-input");
const sendBtn = $("send-btn");
const composerStatus = $("composer-status");
const draftBanner = $("draft-banner");
const draftStatus = $("draft-status");
const draftActions = $("draft-actions");
const draftTextEl = $("draft-text");
const draftBadge = $("draft-badge");
const contactsStage = $("contacts-stage");
const settingsStage = $("settings-stage");
const aiSessionsStage = $("ai-sessions-stage");
const toastEl = $("toast");

const accountKey = (account) => (account ? `${account.transport}:${account.id}` : "");

const state = {
  scoped: false,
  accounts: [],
  activeAccountKey: "",
  activeTab: "messages",
  conversations: [],
  conversationFilter: "all", // "all" | "private" | "group" | "draft"
  selectedConvId: "",
  pendingContactChat: null,
  messages: [],
  readOnly: false,
  hasMoreMessages: false,
  draft: "",
  draftDetail: null,
  draftActionId: null,
  caseDetail: null,
  aiCases: [],
  aiSessionFilter: "all", // "all" | "running" | "draft" | "failed"
  selectedCaseConversation: "",
  selectedCaseDetail: null,
  sessionDraftOpen: new Map(),
  caseBusy: false,
  caseListRev: 0,
  caseDetailRev: 0,
  contacts: [],
  canSyncContacts: false,
  contactFilter: "",
  selectedContactId: "",
  syncingContacts: false,
  drawerOpen: false,
  convSettings: null,
  savingConvSettings: false,
  accountSettings: null,
  savingAccountSettings: false,
  testingBackend: false,
  testResult: null,
  kbBusy: false,
  syncedContactAccounts: new Set(),
  sending: false,
  searchQuery: "",
  drafts: new Map(),
  accountRev: 0,
  messageRev: 0,
};

let toastTimer = null;
function showToast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.className = `toast${isError ? " is-error" : ""}`;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3400);
}

function activeAccount() {
  return state.accounts.find((item) => accountKey(item) === state.activeAccountKey) || null;
}

function convDisplayName(chat) {
  if (chat.type === "official") return chat.name || "订阅号消息";
  return chat.name || (chat.type === "private" && chat.direction === "incoming" && chat.sender) || chat.peer || "未命名会话";
}

function activeConversation() {
  if (!state.selectedConvId) return null;
  const found = state.conversations.find((item) => item.id === state.selectedConvId);
  if (found) return { ...found, displayTitle: convDisplayName(found) };
  if (state.pendingContactChat?.conversationId === state.selectedConvId) {
    return {
      id: state.pendingContactChat.conversationId,
      peer: state.pendingContactChat.id,
      name: state.pendingContactChat.name,
      type: state.pendingContactChat.chatType || (state.pendingContactChat.type === "group" ? "group" : "private"),
      aiState: activeAccount()?.aiState || "auto",
      displayTitle: state.pendingContactChat.name || state.pendingContactChat.id,
      isPendingNew: true,
    };
  }
  return null;
}

function composeDraftKey() {
  return `${state.activeAccountKey}::${state.selectedConvId}`;
}

function notifyParentAccounts() {
  if (!hostedInAdmin || window.parent === window) return;
  window.parent.postMessage({
    type: "webot:accounts",
    accounts: state.accounts.map((a) => ({
      key: accountKey(a),
      id: a.id,
      transport: a.transport,
      name: a.name,
      enabled: a.enabled,
      connected: a.connected,
      protocol: a.protocol,
      product: a.product,
    })),
    activeKey: state.activeAccountKey,
  }, location.origin);
}

function renderAccountBar() {
  const showBar = !hostedInAdmin && !state.scoped && state.accounts.length > 0;
  accountBar.hidden = !showBar;
  if (showBar) {
    const select = el("select", {
      className: "account-select",
      "aria-label": "切换 AI 客服账号",
      onChange: (event) => { void switchAccount(event.target.value); },
    }, ...state.accounts.map((account) => el("option", {
      value: accountKey(account),
      text: account.name,
    })));
    select.value = state.activeAccountKey;
    accountListEl.replaceChildren(select);
  }
  const current = activeAccount();
  if (current) {
    const badge = channelBadge(current);
    listAccountSub.textContent = `${current.name} · ${badge.label}${current.enabled ? "" : "（已停用）"}`;
  } else {
    listAccountSub.textContent = "暂无已配置账号";
  }
  if (state.scoped && current) renderWelcome(current);
  notifyParentAccounts();
}

function renderWelcome(account) {
  const mode = account.workersPaused ? "paused" :
    account.aiState === "auto" ? account.triggerMode : account.aiState;
  const [title, detail] = {
    paused: ["AI 客服已暂停", "在顶部「更多」中选择「恢复处理」，AI 将继续按账号设置处理消息。"],
    manual: ["当前由人工回复", "收到新消息后，你可以在这里查看并回复。"],
    draft: ["AI 先写草稿，由你确认发送", "符合触发规则的消息会生成草稿，可在「草稿」中查看。"],
    default: ["私聊默认自动回复", "群聊中，@ 机器人或以召唤词开头即可触发回复。"],
    all: ["私聊默认自动回复", account.selectedGroups
      ? "指定客服群也会自动回复，其他群需 @ 机器人或使用召唤词。"
      : "群聊也会自动回复，无需 @ 机器人或使用召唤词。"],
    summon: ["按召唤词自动回复", "私聊和群聊都需要 @ 机器人或以召唤词开头。"],
    allowlist: ["仅回复白名单内的消息", "白名单为空时，AI 不会自动回复。"],
  }[mode] || ["已开启自动回复", "AI 会按当前账号的触发规则回复消息。"];
  chatEmpty.classList.add("portal-welcome");
  chatEmpty.querySelector(".pane-empty-icon").replaceChildren(icon(account.aiState === "auto" ? "bot" : "message-circle"));
  chatEmpty.querySelector("h2").textContent = title;
  chatEmpty.querySelector("p").textContent = detail;
  chatEmpty.querySelector(".welcome-guide").hidden = false;
  const settings = $("empty-go-ai");
  settings.className = "btn btn-primary";
  settings.querySelector("span").textContent = "AI 设置";
  $("empty-go-contacts").className = "btn btn-secondary";
  settings.parentElement.prepend(settings);
  hydrateIcons();
}

function renderFilterBar() {
  if (state.activeTab === "messages") {
    const draftCount = state.conversations.filter((c) => c.hasDraft).length;
    const filters = [
      { id: "all", label: "全部" },
      { id: "private", label: "私聊" },
      { id: "group", label: "群聊" },
      { id: "draft", label: draftCount ? `草稿 ${draftCount}` : "草稿" },
    ];
    filterBar.replaceChildren(
      ...filters.map((item) =>
        el("button", {
          type: "button",
          className: `filter-tab${state.conversationFilter === item.id ? " is-active" : ""}`,
          text: item.label,
          onClick: () => {
            state.conversationFilter = item.id;
            renderFilterBar();
            renderConversationList();
          },
        }),
      ),
    );
    draftBadge.hidden = draftCount === 0;
    draftBadge.textContent = draftCount > 99 ? "99+" : String(draftCount);
  } else if (state.activeTab === "ai-sessions") {
    const runningCount = state.aiCases.filter((item) => ["new", "waiting", "running"].includes(item.status)).length;
    const draftCount = state.aiCases.filter((c) => c.status === "draft_ready").length;
    const failedCount = state.aiCases.filter((c) => c.status === "failed").length;
    const filters = [
      { id: "all", label: `全部 ${state.aiCases.length}` },
      { id: "running", label: runningCount ? `运行中 ${runningCount}` : "运行中" },
      { id: "draft", label: draftCount ? `待审核 ${draftCount}` : "待审核" },
      { id: "failed", label: failedCount ? `异常 ${failedCount}` : "异常" },
    ];
    filterBar.replaceChildren(
      ...filters.map((item) =>
        el("button", {
          type: "button",
          className: `filter-tab${state.aiSessionFilter === item.id ? " is-active" : ""}`,
          text: item.label,
          onClick: () => {
            state.aiSessionFilter = item.id;
            renderFilterBar();
            renderAiSessions();
          },
        }),
      ),
    );
  } else if (state.activeTab === "contacts") {
    const filters = [
      { id: "", label: `全部 ${state.contacts.length}` },
      { id: "user", label: "好友" },
      { id: "group", label: "群聊" },
    ];
    filterBar.replaceChildren(
      ...filters.map((item) =>
        el("button", {
          type: "button",
          className: `filter-tab${state.contactFilter === item.id ? " is-active" : ""}`,
          text: item.label,
          onClick: () => {
            state.contactFilter = item.id;
            renderFilterBar();
            renderContactsPane();
          },
        }),
      ),
    );
  }
}

function renderConversationList() {
  if (state.activeTab !== "messages") return;
  const query = state.searchQuery.trim().toLowerCase();
  workspace.classList.toggle("show-welcome", state.scoped && !state.conversations.length &&
    !query && state.conversationFilter === "all" && !activeConversation());
  const visible = state.conversations.filter((chat) => {
    if (state.conversationFilter === "private" && chat.type !== "private") return false;
    if (state.conversationFilter === "group" && chat.type !== "group") return false;
    if (state.conversationFilter === "draft" && !chat.hasDraft) return false;
    if (!query) return true;
    return [convDisplayName(chat), chat.peer, chat.text, chat.sender]
      .some((value) => String(value || "").toLowerCase().includes(query));
  });

  if (!visible.length) {
    listScroll.replaceChildren(
      el(
        "div",
        { className: "list-empty" },
        icon("message-circle", "empty-ico"),
        el("strong", { text: query ? "未找到相关会话" : state.conversationFilter === "draft" ? "暂无待审核草稿" : "暂无会话记录" }),
        el("p", { text: query ? "试试搜索昵称、群名或聊天关键词" : "收到新消息会自动出现在这里，也可以从通讯录主动发起对话" }),
      ),
    );
    hydrateIcons();
    return;
  }

  listScroll.replaceChildren(
    ...visible.map((chat) => {
      const title = convDisplayName(chat);
      const active = chat.id === state.selectedConvId;
      const isOfficial = chat.type === "official";
      const isGroup = chat.type === "group";
      const preview = chat.text || (chat.attachmentKind ? `[${attachmentLabel(chat.attachmentKind)}]` : "暂无消息");
      const previewPrefix = isOfficial
        ? el("span", { className: "preview-tag green", text: `[${chat.officialCount || 1}个号]` })
        : chat.hasDraft
          ? el("span", { className: "preview-tag amber", text: "[草稿]" })
          : chat.origin === "ai"
            ? el("span", { className: "preview-tag blue", text: "[AI]" })
            : chat.direction === "outgoing"
              ? el("span", { className: "preview-tag muted", text: "我:" })
              : null;
      const aiMeta = aiStateMeta(chat.aiState);

      const avatarNode = isOfficial
        ? el("span", { className: "avatar avatar-md is-official" }, icon("newspaper", "avatar-ico"))
        : makeAvatar(title, { isGroup, size: "md", seed: chat.peer });

      return el(
        "button",
        {
          type: "button",
          className: `conv-row${active ? " is-active" : ""}`,
          "aria-current": String(active),
          onClick: () => { void selectConversation(chat.id); },
        },
        avatarNode,
        el(
          "span",
          { className: "row-body" },
          el(
            "span",
            { className: "row-top" },
            el("strong", { className: "ellipsis", text: title }),
            el("time", { text: formatShortTime(chat.at) }),
          ),
          el(
            "span",
            { className: "row-sub" },
            el("span", { className: "preview-line" }, previewPrefix, el("span", { className: "ellipsis", text: preview })),
            el(
              "span",
              { className: "row-indicators" },
              !isOfficial && chat.hasOverride ? el("span", { className: "override-badge", title: "已配置会话独立覆盖" }, "独立") : null,
              !isOfficial ? el("span", { className: `ai-dot tone-${aiMeta.tone}`, title: aiMeta.label }) : null,
            ),
          ),
        ),
      );
    }),
  );
  hydrateIcons();
}

function renderAttachmentChip(att) {
  const iconName = {
    image: "image",
    video: "film",
    audio: "mic",
    file: "file-text",
  }[att.kind] || "paperclip";
  return el(
    "span",
    { className: "attachment-chip" },
    icon(iconName),
    el("span", { className: "ellipsis", text: attachmentLabel(att.kind, att.name) }),
  );
}

function caseStatusText(status) {
  return {
    new: "待处理",
    waiting: "排队中",
    running: "生成中",
    draft_ready: "待发送",
    replied: "已回复",
    failed: "失败",
    stopped: "已停止",
    discarded: "已丢弃",
  }[status] || status || "空闲";
}

function caseStatusTone(status) {
  return {
    running: "blue",
    waiting: "indigo",
    draft_ready: "amber",
    replied: "green",
    failed: "red",
    stopped: "muted",
    new: "muted",
  }[status] || "muted";
}

function recordedModel(value) {
  const model = String(value || "").trim();
  return model && !["antigravity", "codex", "openai-compatible", "echo"].includes(model.toLowerCase())
    ? model : "";
}

function renderCaseDetailsBlock(detail) {
  const worker = detail.worker || {};
  const turns = detail.turns || [];
  const summary = [recordedModel(worker.model) || "模型未记录", caseStatusText(detail.status)].join(" · ");
  return el("details", { className: "reply-case-details", open: true },
    el("summary", { className: "reply-case-summary" },
      icon("activity"),
      el("span", { className: "trace-title", text: "执行轨迹" }),
      el("span", { className: "trace-meta ellipsis", text: summary }),
      el("span", { className: "mini-pill muted", text: `${turns.length} 步` }),
      icon("chevron-down", "chev")),
    el("div", { className: "reply-case-body" },
      detail.lastError ? el("div", { className: "session-error", role: "alert" },
        icon("alert-circle"), el("div", {},
          el("strong", { text: "本次运行失败" }),
          el("p", { text: detail.lastError }))) : null,
      turns.length ? el("div", { className: "case-progress-list" },
        ...turns.map((entry) => el("div", { className: "case-progress-row case-turn" },
          el("span", { className: "trace-node" }),
          el("time", { text: formatShortTime(entry.at) }),
          el("span", { className: "trace-msg", text: entry.message }))))
        : el("div", { className: "trace-empty muted", text: "暂无中间执行输出" })));
}

function copySessionValue(label, value) {
  if (!value) return null;
  return el("div", { className: "session-id-row" },
    el("span", { className: "session-id-label", text: label }),
    el("div", { className: "session-id-val" },
      el("code", { text: value, title: value }),
      el("button", { type: "button", className: "icon-btn xs", title: `复制${label}`,
        "aria-label": `复制${label}`, onClick: async () => {
          const ok = await copyText(value);
          showToast(ok ? `已复制${label}` : "复制失败", !ok);
        } }, icon("copy"))));
}

function renderSessionDrafts(detail) {
  const drafts = detail.drafts || [];
  const pending = drafts.find((draft) => draft.status === "draft");
  const labels = { sent: "已发送", sending: "发送中", draft: "待审核", discarded: "已忽略", superseded: "已取消" };
  const tones = { sent: "green", sending: "blue", draft: "amber", discarded: "muted", superseded: "muted" };
  return el("section", { className: "session-drafts" },
    el("div", { className: "session-section-head" },
      el("div", { className: "session-section-title" },
        icon("sparkles"),
        el("h2", { text: "AI 回复记录" }),
      ),
      el("span", { className: "mini-pill muted", text: `${drafts.length} 条` })),
    !drafts.length
      ? el("div", { className: "session-empty-card" },
        el("p", { className: "muted", text: "本会话还没有生成回复。" }))
      : null,
    ...drafts.map((draft, index) => el("details", { className: "session-draft",
      open: state.sessionDraftOpen.get(draft.id) ?? index === 0,
      onToggle: (event) => state.sessionDraftOpen.set(draft.id, event.currentTarget.open),
    },
      el("summary", {},
        el("span", { className: `pill ${tones[draft.status] || "muted"}`, text: labels[draft.status] || draft.status }),
        el("span", { className: "session-draft-id", text: `#${draft.id}` }),
        el("span", { className: "session-draft-preview ellipsis", text: draft.text || "附件回复" }),
        el("time", { text: formatShortTime(draft.createdAt) }),
        icon("chevron-down", "chev")),
      el("div", { className: "session-draft-body" },
        el("div", { className: "session-draft-meta" },
          el("span", { className: "draft-meta-chip", text: `回复 #${draft.id}` }),
          el("span", { className: "draft-meta-chip mono", text: recordedModel(draft.model) || "模型未记录" })),
        el("div", { className: "session-draft-text", text: draft.text || "（无文本内容）" }),
        draft.error ? el("p", { className: "session-draft-error", role: "alert", text: draft.error }) : null,
        el("div", { className: "session-draft-actions" },
          el("button", { type: "button", className: "btn btn-secondary btn-sm",
            onClick: async () => {
              const ok = await copyText(draft.text);
              showToast(ok ? "已复制回复" : "复制失败", !ok);
            } }, icon("copy"), el("span", { text: "复制回复" })),
          draft === pending ? el("button", { type: "button", className: "btn btn-primary btn-sm", text: "前往审核发送",
            onClick: async () => { await switchTab("messages"); await selectConversation(state.selectedCaseConversation); },
          }) : null)))));
}

function renderCaseActions(detail) {
  if (!detail) return null;
  const running = detail.status === "running" && detail.worker?.status === "running";
  const queued = ["new", "waiting"].includes(detail.status);
  const runnable = !state.scoped || detail.retryable;
  if (!running && !queued && !runnable) return null;
  return el("div", { className: "case-inline-actions" },
    running || runnable ? el("button", { type: "button", className: `btn ${running ? "btn-danger-soft" : "btn-primary"} btn-sm`,
      disabled: state.caseBusy,
      onClick: () => { void handleCaseAction(running ? "stop" : "run"); },
    }, icon(running ? "square" : "play"), el("span", { text: running ? "停止运行" : detail.status === "failed" ? "重跑" : "重新生成" })) : null,
    queued ? el("button", { type: "button", className: "btn btn-danger-soft btn-sm",
      disabled: state.caseBusy,
      onClick: () => { void handleCaseAction("discard"); },
    }, icon("x"), el("span", { text: "丢弃" })) : null,
    !state.scoped && !running ? el("button", { type: "button", className: "btn btn-ghost btn-sm",
      disabled: state.caseBusy,
      title: "清空此会话的 AI 上下文",
      onClick: () => { void handleCaseAction("clear"); },
    }, icon("eraser"), el("span", { text: "清空上下文" })) : null);
}

function renderAiSessions() {
  if (state.activeTab !== "ai-sessions") return;
  const scrollTop = aiSessionsStage.querySelector(".ai-session-scroll")?.scrollTop || 0;
  const query = state.searchQuery.trim().toLowerCase();
  const visible = state.aiCases.filter((item) => {
    if (state.aiSessionFilter === "running" && !["new", "running", "waiting"].includes(item.status)) return false;
    if (state.aiSessionFilter === "draft" && item.status !== "draft_ready") return false;
    if (state.aiSessionFilter === "failed" && item.status !== "failed") return false;
    if (!query) return true;
    return [item.title, item.peer, recordedModel(item.model), caseStatusText(item.status)]
      .some((text) => String(text || "").toLowerCase().includes(query));
  });
  listScroll.replaceChildren(...(visible.length ? visible.map((item) => {
    const tone = caseStatusTone(item.status);
    const model = recordedModel(item.model);
    return el("button", {
      type: "button",
      className: `conv-row ai-case-row${item.conversation === state.selectedCaseConversation ? " is-active" : ""}`,
      "aria-current": String(item.conversation === state.selectedCaseConversation),
      onClick: () => { void selectCaseSession(item.conversation); },
    },
    makeAvatar(item.title, { isGroup: item.type === "group", size: "md", seed: item.conversation }),
    el("span", { className: "row-body" },
      el("span", { className: "row-top" },
        el("strong", { className: "ellipsis", text: item.title }),
        el("time", { text: formatShortTime(item.at) })),
      el("span", { className: "row-sub ai-case-sub" },
        el("span", { className: `status-chip tone-${tone}${item.status === "running" ? " is-pulsing" : ""}` },
          el("i", { className: "status-chip-dot" }),
          el("span", { text: caseStatusText(item.status) })),
        model ? el("span", { className: "model-tag ellipsis", text: model }) : null)));
  }) : [el(
    "div",
    { className: "list-empty" },
    icon("cpu", "empty-ico"),
    el("strong", { text: query ? "未找到相关 AI 会话" : state.aiSessionFilter !== "all" ? "当前筛选下暂无会话" : "暂无 AI 会话" }),
    el("p", { text: query ? "试试搜索会话名称、模型或运行状态" : "收到触发消息并启动 AI 推理后，会话轨迹与回复记录将自动呈现在这里" }),
  )]));

  const selectedItem = state.aiCases.find((item) => item.conversation === state.selectedCaseConversation);
  const convFallback = state.selectedCaseConversation
    ? state.conversations.find((item) => item.id === state.selectedCaseConversation)
    : null;
  const detail = state.selectedCaseDetail;
  const selected = selectedItem || (state.selectedCaseConversation ? {
    conversation: state.selectedCaseConversation,
    peer: convFallback?.peer || state.selectedCaseConversation.replace(/^(?:private|group|self):/, ""),
    type: convFallback?.type || (state.selectedCaseConversation.startsWith("group:") ? "group" : "private"),
    title: convFallback ? convDisplayName(convFallback) : state.selectedCaseConversation.replace(/^(?:private|group|self):/, ""),
    status: detail?.status || "",
    model: detail?.worker?.model || "",
  } : null);
  if (!selected) {
    aiSessionsStage.replaceChildren(
      el(
        "div",
        { className: "pane-empty" },
        el("div", { className: "pane-empty-icon" }, icon("cpu")),
        el("h2", { text: "AI 会话工作台" }),
        el("p", { text: "在左侧选择任意 AI 会话，查看实时推理轨迹、模型信息、历史回复草稿，并支持单会话独立策略覆盖。" }),
        el(
          "div",
          { className: "pane-empty-actions" },
          el(
            "button",
            { type: "button", className: "btn btn-secondary", onClick: () => { void switchTab("messages"); } },
            icon("message-circle"),
            el("span", { text: "返回消息列表" }),
          ),
        ),
      ),
    );
    hydrateIcons();
    return;
  }

  const isGroup = selected.type === "group";
  const status = detail?.status || selected.status;
  const tone = caseStatusTone(status);
  const effectiveModel = recordedModel(detail?.worker?.model) || recordedModel(selected.model) || "模型未记录";
  const draftCount = detail?.drafts?.length ?? 0;
  const turnCount = detail?.turns?.length ?? 0;

  aiSessionsStage.replaceChildren(
    el("div", { className: "ai-session-shell" },
      el("header", { className: "ai-session-header" },
        el("div", { className: "ai-session-header-left" },
          el("button", {
            type: "button", className: "icon-btn mobile-only", "aria-label": "返回列表",
            onClick: () => workspace.classList.remove("show-detail"),
          }, icon("chevron-left")),
          makeAvatar(selected.title, { isGroup, size: "sm", seed: selected.conversation }),
          el("div", { className: "ai-session-title-wrap" },
            el("div", { className: "ai-session-title-row" },
              el("h1", { className: "ellipsis", text: selected.title }),
              el("span", { className: `pill ${isGroup ? "indigo" : "blue"}`, text: isGroup ? "群聊" : "私聊" }),
              el("span", { className: `pill ${tone}`, text: caseStatusText(status) }),
            ),
            selected.peer && selected.peer !== selected.title
              ? el("small", { className: "ellipsis", text: selected.peer })
              : null,
          ),
        ),
        el("div", { className: "ai-session-header-right" },
          renderCaseActions(detail),
          el("button", {
            type: "button", className: "btn btn-secondary btn-sm",
            onClick: async () => {
              await switchTab("messages");
              await selectConversation(selected.conversation);
            },
          }, icon("message-circle"), el("span", { text: "查看消息" })),
          el("button", {
            type: "button",
            className: `btn btn-secondary btn-sm session-settings-btn${state.drawerOpen ? " is-active" : ""}`,
            title: "会话设置",
            "aria-label": "会话设置",
            onClick: () => { void toggleDrawer(); },
          }, icon("settings"), el("span", { text: "会话设置" })),
        ),
      ),
      el("div", { className: "ai-session-scroll" },
        detail
          ? el("div", { className: "session-content" },
            el("section", { className: "session-overview-card" },
              el("div", { className: "session-kpi-grid" },
                el("div", { className: "session-kpi" },
                  el("span", { className: "session-kpi-label", text: "当前状态" }),
                  el("strong", { className: `session-kpi-val tone-${tone}`, text: caseStatusText(status) }),
                ),
                el("div", { className: "session-kpi" },
                  el("span", { className: "session-kpi-label", text: "执行模型" }),
                  el("strong", { className: "session-kpi-val mono ellipsis", text: effectiveModel, title: effectiveModel }),
                ),
                el("div", { className: "session-kpi" },
                  el("span", { className: "session-kpi-label", text: "轨迹 / 回复" }),
                  el("strong", { className: "session-kpi-val", text: `${turnCount} 步 · ${draftCount} 条` }),
                ),
              ),
              el("div", { className: "session-identifiers" },
                copySessionValue("聊天 ID", selected.peer),
                copySessionValue("Case ID", detail.caseId),
                copySessionValue("Codex 会话 ID", detail.worker?.codexSessionId),
              ),
            ),
            renderCaseDetailsBlock(detail),
            renderSessionDrafts(detail),
          )
          : el("div", { className: "session-loading" },
            el("span", { className: "muted", text: "正在读取 AI 会话详情…" })),
      ),
    ),
  );
  const scrollEl = aiSessionsStage.querySelector(".ai-session-scroll");
  if (scrollEl) scrollEl.scrollTop = scrollTop;
  hydrateIcons();
}

async function loadAiSessions(background = false) {
  const account = activeAccount();
  if (!account) return;
  const rev = ++state.caseListRev;
  const { cases } = await chatApi(account, "case-list");
  if (rev !== state.caseListRev || accountKey(account) !== state.activeAccountKey || state.activeTab !== "ai-sessions") return;
  if (background && JSON.stringify(state.aiCases) === JSON.stringify(cases)) return;
  state.aiCases = cases || [];
  renderFilterBar();
  renderAiSessions();
}

async function selectCaseSession(conversation, showDetail = true) {
  const account = activeAccount();
  if (!account || !conversation) return;
  if (state.selectedCaseConversation !== conversation) {
    state.convSettings = null;
    state.selectedCaseDetail = null;
    state.selectedCaseConversation = conversation;
    state.sessionDraftOpen.clear();
    renderAiSessions();
  }
  if (showDetail) workspace.classList.add("show-detail");
  const rev = ++state.caseDetailRev;
  try {
    const { caseDetail } = await chatApi(account, "case-detail", { conversation });
    if (rev !== state.caseDetailRev || accountKey(account) !== state.activeAccountKey || conversation !== state.selectedCaseConversation ||
        state.activeTab !== "ai-sessions") return;
    if (!showDetail && JSON.stringify(state.selectedCaseDetail) === JSON.stringify(caseDetail)) return;
    state.selectedCaseDetail = caseDetail;
    renderAiSessions();
    if (state.drawerOpen && !state.convSettings) await loadConversationSettings();
  } catch (error) {
    if (showDetail) showToast(error.message, true);
  }
}

async function openAiSession(conversation) {
  if (!conversation) return;
  state.aiSessionFilter = "all";
  await switchTab("ai-sessions", { conversation });
}

function aiSessionLink(conversation) {
  return el("button", {
    type: "button", className: "btn btn-ghost btn-xs", text: "查看 AI 会话",
    onClick: async () => {
      try {
        await openAiSession(conversation);
      } catch (error) {
        showToast(error.message, true);
      }
    },
  });
}

function renderCaseLiveBar() {
  const detail = state.caseDetail;
  const running = detail?.worker?.status === "running";
  const failed = Boolean(detail?.lastError && !running);
  if (!detail || (!running && !failed) || state.readOnly) {
    caseLiveBar.hidden = true;
    return;
  }
  caseLiveBar.hidden = false;
  const latest = running ? "正在生成回复…" : detail.lastError;
  caseLiveBar.className = `case-live-bar ${running ? "is-running" : "is-error"}`;
  caseLiveBar.replaceChildren(
    el(
      "div",
      { className: "case-live-copy" },
      icon(running ? "sparkles" : "alert-circle"),
      el("strong", { text: running ? "AI 处理中" : "AI 回复异常" }),
      el("span", { className: "ellipsis", text: latest }),
    ),
    aiSessionLink(state.selectedConvId),
  );
}

function renderOfficialArticle(msg) {
  const article = msg.article || { title: msg.text, url: "", source: msg.sender || "公众号" };
  return el(
    "article",
    { className: "article-card" },
    el(
      "div",
      { className: "article-card-meta" },
      el("span", { className: "pill green", text: article.source || "公众号" }),
      el("time", { text: formatDividerTime(msg.at) }),
    ),
    el("h3", { className: "article-card-title", text: article.title }),
    article.url
      ? el(
        "div",
        { className: "article-card-foot" },
        el(
          "a",
          {
            className: "article-link",
            href: article.url,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          el("span", { text: "阅读原文" }),
          icon("external-link"),
        ),
      )
      : null,
  );
}

function renderTimeline(scrollToEnd = false) {
  const conv = activeConversation();
  const hasConv = Boolean(conv);
  const isOfficial = conv?.type === "official" || state.readOnly;
  chatHeader.hidden = !hasConv;
  timeline.hidden = !hasConv;
  composer.hidden = !hasConv || isOfficial;
  chatEmpty.hidden = hasConv;
  drawerToggle.hidden = isOfficial;

  if (!conv) {
    caseLiveBar.hidden = true;
    return;
  }

  const isGroup = conv.type === "group";
  if (isOfficial) {
    chatHeaderAvatar.replaceChildren(
      el("span", { className: "avatar avatar-sm is-official" }, icon("newspaper", "avatar-ico")),
    );
    chatTitle.textContent = "订阅号消息";
    chatTypeTag.hidden = false;
    chatTypeTag.textContent = `${conv.officialCount || 0} 个公众号聚合`;
    chatTypeTag.className = "pill green";
    chatPeer.textContent = "所有公众号文章已自动聚合在此，避免打扰正常聊天会话";
  } else {
    chatHeaderAvatar.replaceChildren(makeAvatar(conv.displayTitle, { isGroup, size: "sm", seed: conv.peer }));
    chatTitle.textContent = conv.displayTitle;
    chatTypeTag.hidden = false;
    chatTypeTag.textContent = isGroup ? "群聊" : "私聊";
    chatTypeTag.className = `pill ${isGroup ? "indigo" : "blue"}`;
    chatPeer.textContent = conv.displayTitle !== conv.peer ? conv.peer : "";
    const aiMeta = aiStateMeta(conv.aiState);
    drawerToggle.title = conv.hasOverride ? `会话设置 · ${aiMeta.label}（独立覆盖）` : `会话设置 · ${aiMeta.label}`;
    drawerToggle.classList.toggle("is-active", state.drawerOpen);
  }

  const nodes = [];
  let lastDividerAt = 0;
  const account = activeAccount();

  if (isOfficial) {
    for (const msg of state.messages) {
      nodes.push(renderOfficialArticle(msg));
    }
  } else {
    let lastAiReplyIdx = -1;
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      if (state.messages[i].direction === "outgoing" && state.messages[i].origin === "ai") {
        lastAiReplyIdx = i;
        break;
      }
    }
    state.messages.forEach((msg, index) => {
      if (!lastDividerAt || Math.abs((msg.at || 0) - lastDividerAt) > 5 * 60_000) {
        nodes.push(
          el("div", { className: "time-divider" }, el("span", { text: formatDividerTime(msg.at) })),
        );
        lastDividerAt = msg.at || 0;
      }
      const outgoing = msg.direction === "outgoing";
      const isAi = msg.origin === "ai";
      const senderLabel = isAi ? "AI 客服" : outgoing ? (account?.name || "我") : (msg.sender || conv.displayTitle);
      const bubbleChildren = [];
      if (msg.text) {
        bubbleChildren.push(el("div", { className: "bubble-text", text: msg.text }));
      }
      if (msg.attachments?.length) {
        bubbleChildren.push(
          el("div", { className: "bubble-attachments" }, ...msg.attachments.map(renderAttachmentChip)),
        );
      }
      if (!bubbleChildren.length) {
        bubbleChildren.push(el("div", { className: "bubble-text muted", text: "[空消息]" }));
      }

      const metaRow = el(
        "div",
        { className: "msg-meta" },
        isAi ? el("span", { className: "origin-tag ai" }, icon("sparkles"), el("span", { text: "AI 客服" })) : null,
        !isAi
          ? el("span", { className: "msg-sender", text: outgoing && msg.origin === "manual" ? "人工回复" : senderLabel })
          : null,
        el("time", { text: formatShortTime(msg.at) }),
      );

      const attachCase = index === lastAiReplyIdx && state.caseDetail;
      nodes.push(
        el(
          "article",
          { className: `msg-row${outgoing ? " is-outgoing" : " is-incoming"}${isAi ? " is-ai" : ""}` },
          !outgoing ? makeAvatar(senderLabel, { size: "sm", seed: msg.sender || conv.peer }) : null,
          el(
            "div",
            { className: "msg-col" },
            metaRow,
            el("div", { className: "msg-bubble" }, ...bubbleChildren),
            attachCase ? aiSessionLink(state.selectedConvId) : null,
          ),
          outgoing
            ? makeAvatar(isAi ? "AI" : (account?.name || "我"), { size: "sm", seed: isAi ? "ai-bot" : accountKey(account) })
            : null,
        ),
      );
    });
    if (lastAiReplyIdx < 0 && state.caseDetail && !state.caseDetail.lastError && state.caseDetail.worker?.status !== "running") {
      nodes.push(el("div", { className: "standalone-case-wrap" }, aiSessionLink(state.selectedConvId)));
    }
  }

  if (!nodes.length) {
    nodes.push(
      el(
        "div",
        { className: "timeline-empty" },
        el("p", {
          text: conv.isPendingNew
            ? `准备向「${conv.displayTitle}」发送第一条消息`
            : isOfficial
              ? "暂无公众号文章推送"
              : "暂无历史消息记录",
        }),
      ),
    );
  }

  messagesEl.replaceChildren(...nodes);
  olderBtn.hidden = !state.hasMoreMessages;
  renderDraftBanner();
  renderCaseLiveBar();
  hydrateIcons();
  if (scrollToEnd) timeline.scrollTop = timeline.scrollHeight;
}

function renderDraftBanner() {
  const draft = state.draftDetail;
  draftBanner.hidden = !draft;
  if (!draft) return;
  draftTextEl.textContent = draft.text;
  draftActions.hidden = draft.sending || state.draftActionId === draft.id;
  draftStatus.textContent = draft.sending ? "AI 回复发送中…" :
    state.draftActionId === draft.id ? "正在处理回复…" :
    draft.sendFailed ? "AI 回复未发送，可重试" : "AI 建议回复（待人工确认）";
}

function updateComposerState() {
  const account = activeAccount();
  const conv = activeConversation();
  const enabled = Boolean(conv && conv.type !== "official" && account?.enabled);
  messageInput.disabled = !enabled;
  messageInput.placeholder = !account?.enabled
    ? "当前账号已停用，启用后可发送消息"
    : "输入消息，Enter 发送，Shift + Enter 换行";
  sendBtn.disabled = !enabled || state.sending || !messageInput.value.trim();
}

function renderContactsPane() {
  const account = activeAccount();
  syncContactsBtn.hidden = state.activeTab !== "contacts" || !state.canSyncContacts;
  syncContactsBtn.disabled = state.syncingContacts;
  syncContactsBtn.classList.toggle("is-spinning", state.syncingContacts);
  syncContactsBtn.querySelector("span").textContent = state.syncingContacts ? "同步中…" : "同步";

  if (state.activeTab === "contacts") {
    renderContactList(listScroll, {
      contacts: state.contacts,
      selectedId: state.selectedContactId,
      filter: state.contactFilter,
      query: state.searchQuery,
      syncing: state.syncingContacts,
      canSync: state.canSyncContacts,
      onSync: () => { void handleSyncContacts(); },
      onSelect: (contact) => {
        state.selectedContactId = contact.id;
        workspace.classList.add("show-detail");
        renderContactsPane();
      },
    });
    const currentContact = state.contacts.find((item) => item.id === state.selectedContactId) || null;
    renderContactProfile(contactsStage, {
      contact: currentContact,
      account,
      onStartChat: (contact) => { void startChatWithContact(contact); },
      onBack: () => {
        workspace.classList.remove("show-detail");
      },
      onNotify: showToast,
    });
    hydrateIcons();
  }
}

function settingsConversation() {
  if (state.activeTab !== "ai-sessions") return activeConversation();
  const item = state.aiCases.find((entry) => entry.conversation === state.selectedCaseConversation);
  return item ? { id: item.conversation, peer: item.peer, type: item.type, displayTitle: item.title } : null;
}

function renderDrawer() {
  const conv = settingsConversation();
  const conversation = conv?.id;
  const account = activeAccount();
  const allowed = Boolean(conv && conv.type !== "official");
  renderConversationDrawer(convDrawer, {
    open: ["messages", "ai-sessions"].includes(state.activeTab) && state.drawerOpen && allowed,
    conversation: allowed ? conv : null,
    settingsState: state.convSettings,
    saving: state.savingConvSettings,
    onClose: () => {
      state.drawerOpen = false;
      drawerToggle.classList.remove("is-active");
      if (state.activeTab === "ai-sessions") renderAiSessions();
      renderDrawer();
    },
    onSave: async (change) => {
      state.savingConvSettings = true;
      renderDrawer();
      try {
        const res = await chatApi(account, "settings", { conversation, change }, "PUT");
        if (accountKey(account) === state.activeAccountKey && settingsConversation()?.id === conversation) state.convSettings = res;
        showToast("当前会话 AI 策略已更新");
        await loadConversations();
        renderTimeline(false);
      } catch (error) {
        showToast(error.message, true);
        throw error;
      } finally {
        state.savingConvSettings = false;
        renderDrawer();
        hydrateIcons();
      }
    },
    onReset: async () => {
      state.savingConvSettings = true;
      renderDrawer();
      try {
        const res = await chatApi(account, "settings", {
          conversation,
          change: {
            mode: null,
            model: null,
            systemPrompt: null,
            autoRun: null,
            autoSend: null,
            triggerMode: null,
            triggerKeywords: null,
            autoReceiveRedPackets: null,
          },
        }, "PUT");
        if (accountKey(account) === state.activeAccountKey && settingsConversation()?.id === conversation) state.convSettings = res;
        showToast("已恢复沿用默认 AI 策略");
        await loadConversations();
        renderTimeline(false);
      } finally {
        state.savingConvSettings = false;
        renderDrawer();
        hydrateIcons();
      }
    },
    onNotify: showToast,
  });
  hydrateIcons();
}

function renderSettingsPane() {
  if (state.activeTab !== "ai-settings") return;
  renderAccountSettingsView(settingsStage, {
    account: activeAccount(),
    state: state.accountSettings,
    onOpenDefaults: state.scoped && workspaceParams.get("defaults") === "1"
      ? () => window.parent.postMessage({ type: "webot:open-defaults" }, location.origin)
      : null,
    saving: state.savingAccountSettings,
    testing: state.testingBackend,
    testResult: state.testResult,
    kbBusy: state.kbBusy,
    onSave: async (change) => {
      state.savingAccountSettings = true;
      renderSettingsPane();
      try {
        const updated = await chatApi(activeAccount(), "settings", { change }, "PUT");
        state.accountSettings = updated;
        state.testResult = null;
        showToast("AI 客服配置已保存并生效");
        await refreshAccountsMetadata();
        await loadConversations();
      } finally {
        state.savingAccountSettings = false;
        renderSettingsPane();
        hydrateIcons();
      }
    },
    onTest: async () => {
      state.testingBackend = true;
      state.testResult = null;
      renderSettingsPane();
      try {
        const res = await chatApi(activeAccount(), "test-backend", {}, "POST");
        state.testResult = { ok: true, message: res.summary || "AI 后端连通测试成功" };
      } catch (error) {
        state.testResult = { ok: false, message: error.message };
      } finally {
        state.testingBackend = false;
        renderSettingsPane();
        hydrateIcons();
      }
    },
    onSaveKbNote: async ({ file, title, content }) => {
      state.kbBusy = true;
      renderSettingsPane();
      try {
        await chatApi(activeAccount(), "kb", { op: "save", file, title, content }, "POST");
        showToast("知识库文档已保存并生效");
        await loadAccountSettings();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        state.kbBusy = false;
        renderSettingsPane();
        hydrateIcons();
      }
    },
    onDeleteKbNote: async (file) => {
      state.kbBusy = true;
      renderSettingsPane();
      try {
        await chatApi(activeAccount(), "kb", { op: "delete", file }, "POST");
        showToast("知识文档已删除");
        await loadAccountSettings();
      } catch (error) {
        showToast(error.message, true);
      } finally {
        state.kbBusy = false;
        renderSettingsPane();
        hydrateIcons();
      }
    },
    onLoadKbNote: async (file) => {
      const res = await chatApi(activeAccount(), "kb", { file });
      return res.document || null;
    },
    onBack: () => {
      void switchTab("messages");
    },
    onRefreshIcons: hydrateIcons,
  });
  hydrateIcons();
}

function applyTabLayout() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.tab === state.activeTab);
  });

  if (state.activeTab !== "messages") workspace.classList.remove("show-welcome");
  const showList = state.activeTab !== "ai-settings";
  listPane.hidden = !showList;
  chatStage.hidden = state.activeTab !== "messages";
  contactsStage.hidden = state.activeTab !== "contacts";
  settingsStage.hidden = state.activeTab !== "ai-settings";
  aiSessionsStage.hidden = state.activeTab !== "ai-sessions";
  newChatBtn.hidden = state.activeTab !== "messages";
  syncContactsBtn.hidden = state.activeTab !== "contacts" || !state.canSyncContacts;

  if (state.activeTab === "messages") {
    listHeading.textContent = "消息";
    searchInput.placeholder = "搜索会话、联系人或消息";
    renderFilterBar();
    renderConversationList();
    renderTimeline(false);
    renderDrawer();
  } else if (state.activeTab === "ai-sessions") {
    listHeading.textContent = "AI 会话";
    searchInput.placeholder = "搜索 AI 会话、模型或状态";
    renderFilterBar();
    renderAiSessions();
    renderDrawer();
  } else if (state.activeTab === "contacts") {
    listHeading.textContent = "通讯录";
    searchInput.placeholder = "搜索姓名、备注或 wxid";
    renderFilterBar();
    renderContactsPane();
    convDrawer.hidden = true;
  } else {
    convDrawer.hidden = true;
    renderSettingsPane();
  }
  hydrateIcons();
}

async function switchTab(tab, options = {}) {
  const targetConversation = typeof options.conversation === "string" ? options.conversation : "";
  if (state.activeTab === tab) {
    if (tab === "ai-sessions" && targetConversation) {
      await selectCaseSession(targetConversation);
      return;
    }
    if (tab !== "ai-settings") workspace.classList.remove("show-detail");
    return;
  }
  state.activeTab = tab;
  state.drawerOpen = false;
  state.convSettings = null;
  state.searchQuery = "";
  searchInput.value = "";
  if (tab === "ai-sessions" && targetConversation) {
    state.selectedCaseConversation = targetConversation;
    state.selectedCaseDetail = null;
    state.sessionDraftOpen.clear();
  }
  if (tab === "ai-settings" || (tab === "ai-sessions" && targetConversation)) workspace.classList.add("show-detail");
  else workspace.classList.remove("show-detail");
  applyTabLayout();
  if (tab === "contacts") {
    await loadContacts();
    const account = activeAccount();
    const key = accountKey(account);
    if (
      account &&
      state.canSyncContacts &&
      !state.syncingContacts &&
      state.contacts.length <= 5 &&
      !state.syncedContactAccounts.has(key)
    ) {
      state.syncedContactAccounts.add(key);
      void handleSyncContacts();
    }
  } else if (tab === "ai-sessions") {
    await loadAiSessions();
    if (targetConversation) {
      await selectCaseSession(targetConversation);
    } else if (!state.selectedCaseConversation && state.aiCases.length && window.innerWidth > 720) {
      await selectCaseSession(state.aiCases[0].conversation, false);
    } else if (state.selectedCaseConversation) {
      await selectCaseSession(state.selectedCaseConversation, false);
    }
  } else if (tab === "ai-settings") {
    await loadAccountSettings();
  }
}

async function refreshAccountsMetadata() {
  const res = await chatApi(null, "accounts");
  state.scoped = Boolean(res.scoped);
  state.accounts = res.accounts || [];
  if (!state.accounts.some((a) => accountKey(a) === state.activeAccountKey)) {
    // Prefer first enabled & connected account by default
    const preferred = state.accounts.find((a) => a.enabled && a.connected) ||
      state.accounts.find((a) => a.enabled) ||
      state.accounts[0];
    state.activeAccountKey = accountKey(preferred);
  }
  renderAccountBar();
}

async function loadConversations() {
  const account = activeAccount();
  if (!account) return;
  const rev = ++state.accountRev;
  const res = await chatApi(account, "conversations");
  if (rev !== state.accountRev) return;
  state.conversations = res.conversations || [];
  if (state.pendingContactChat && state.conversations.some((c) => c.id === state.pendingContactChat.conversationId)) {
    state.pendingContactChat = null;
  }
  if (state.activeTab === "messages") {
    renderFilterBar();
    renderConversationList();
  } else {
    const draftCount = state.conversations.filter((c) => c.hasDraft).length;
    draftBadge.hidden = draftCount === 0;
    draftBadge.textContent = draftCount > 99 ? "99+" : String(draftCount);
  }
}

async function loadContacts() {
  const account = activeAccount();
  if (!account) return;
  const res = await chatApi(account, "contacts");
  state.contacts = res.contacts || [];
  state.canSyncContacts = Boolean(res.canSync);
  if (state.activeTab === "contacts") {
    renderFilterBar();
    renderContactsPane();
  }
}

async function loadAccountSettings() {
  const account = activeAccount();
  if (!account) return;
  const res = await chatApi(account, "settings");
  state.accountSettings = res;
  renderSettingsPane();
}

async function loadConversationSettings() {
  const account = activeAccount();
  const conversation = settingsConversation()?.id;
  if (!account || !conversation || conversation === "official:subscriptions") return;
  const res = await chatApi(account, "settings", { conversation });
  if (accountKey(account) !== state.activeAccountKey || settingsConversation()?.id !== conversation) return;
  state.convSettings = res;
  renderDrawer();
}

async function loadMessages({ older = false, first = false } = {}) {
  const account = activeAccount();
  if (!account || !state.selectedConvId) return;
  const rev = ++state.messageRev;
  const prevHeight = timeline.scrollHeight;
  const prevTop = timeline.scrollTop;
  const nearBottom = prevHeight - prevTop - timeline.clientHeight < 90;
  const res = await chatApi(account, "messages", {
    conversation: state.selectedConvId,
    allowEmpty: "1",
    ...(older && state.messages.length ? { before: state.messages[0].id } : {}),
  });
  if (rev !== state.messageRev) return;
  state.readOnly = Boolean(res.readOnly);
  if (older) {
    state.messages = [...res.messages, ...state.messages];
    state.hasMoreMessages = Boolean(res.more);
  } else {
    const firstNewId = res.messages[0]?.id;
    const overlap = firstNewId ? state.messages.findIndex((m) => m.id === firstNewId) : -1;
    if (overlap > 0) {
      state.messages = [...state.messages.slice(0, overlap), ...res.messages];
    } else {
      state.messages = res.messages || [];
      state.hasMoreMessages = Boolean(res.more);
    }
    state.draft = res.draft || "";
    state.draftDetail = res.draftDetail || null;
    state.caseDetail = res.caseDetail || null;
  }
  renderTimeline(!older && (first || nearBottom));
  if (older) timeline.scrollTop = prevTop + timeline.scrollHeight - prevHeight;
}

async function selectConversation(id) {
  if (state.selectedConvId) {
    state.drafts.set(composeDraftKey(), messageInput.value);
  }
  state.selectedConvId = id;
  state.messageRev += 1;
  state.messages = [];
  state.readOnly = id === "official:subscriptions";
  state.hasMoreMessages = false;
  state.draft = "";
  state.draftDetail = null;
  state.caseDetail = null;
  state.caseExpanded = false;
  state.convSettings = null;
  composerStatus.textContent = "";
  messageInput.value = state.drafts.get(composeDraftKey()) || "";
  workspace.classList.toggle("show-detail", Boolean(id));
  updateComposerState();
  renderConversationList();
  renderTimeline(false);
  if (id) {
    await loadMessages({ first: true });
    if (state.drawerOpen && !state.readOnly) await loadConversationSettings();
  } else {
    renderDrawer();
  }
}

async function startChatWithContact(contact) {
  const existing = state.conversations.find(
    (c) => c.id === contact.conversationId || c.peer.toLowerCase() === contact.id.toLowerCase(),
  );
  state.pendingContactChat = existing ? null : contact;
  state.activeTab = "messages";
  state.searchQuery = "";
  searchInput.value = "";
  applyTabLayout();
  await selectConversation(existing ? existing.id : contact.conversationId);
  messageInput.focus();
}

async function switchAccount(key) {
  if (!key || key === state.activeAccountKey) return;
  if (state.selectedConvId) {
    state.drafts.set(composeDraftKey(), messageInput.value);
  }
  state.activeAccountKey = key;
  state.selectedConvId = "";
  state.pendingContactChat = null;
  state.conversations = [];
  state.messages = [];
  state.caseDetail = null;
  state.aiCases = [];
  state.selectedCaseDetail = null;
  state.selectedCaseConversation = "";
  state.contacts = [];
  state.selectedContactId = "";
  state.accountSettings = null;
  state.convSettings = null;
  state.testResult = null;
  state.drawerOpen = false;
  workspace.classList.remove("show-detail");
  renderAccountBar();
  updateComposerState();
  applyTabLayout();
  try {
    await loadConversations();
    if (state.activeTab === "messages" && state.conversations.length && window.innerWidth > 720) {
      await selectConversation(state.conversations[0].id);
    }
    if (state.activeTab === "contacts") await loadContacts();
    if (state.activeTab === "ai-settings") await loadAccountSettings();
    if (state.activeTab === "ai-sessions") await loadAiSessions();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function handleSendMessage(event) {
  event?.preventDefault();
  const text = messageInput.value.trim();
  const conv = activeConversation();
  if (!text || state.sending || !conv || conv.type === "official") return;
  const key = composeDraftKey();
  state.sending = true;
  updateComposerState();
  composerStatus.textContent = "发送中…";
  let result;
  try {
    result = await chatApi(activeAccount(), "send", {
      conversation: conv.id,
      peer: conv.peer,
      chatType: conv.type,
      chatName: conv.displayTitle,
      text,
    }, "POST");
    state.drafts.delete(key);
    if (key === composeDraftKey()) {
      messageInput.value = "";
      composerStatus.textContent = result.dryRun ? "演练发送完成" : "已发送";
      if (result.conversationId) state.selectedConvId = result.conversationId;
      await loadMessages({ first: true });
    }
    await loadConversations();
  } catch (error) {
    composerStatus.textContent = result ? "已发送，消息刷新失败" : error.message;
    showToast(error.message, true);
  } finally {
    state.sending = false;
    updateComposerState();
  }
}

async function handleDraftAction(action) {
  const draft = state.draftDetail;
  if (!state.selectedConvId || !draft || draft.sending || state.draftActionId !== null) return;
  if (action === "edit") {
    messageInput.value = state.draft;
    state.drafts.set(composeDraftKey(), state.draft);
    updateComposerState();
    messageInput.focus();
    return;
  }
  state.draftActionId = draft.id;
  renderDraftBanner();
  try {
    const res = await chatApi(activeAccount(), "draft-action", {
      conversation: state.selectedConvId,
      draftId: draft.id,
      action,
    }, "POST");
    showToast(action === "send" ? (res.dryRun ? "草稿演练发送完成" : "AI 草稿已发送") : "已忽略该草稿");
    await loadMessages({ first: action === "send" });
    await loadConversations();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    state.draftActionId = null;
    renderDraftBanner();
  }
}

async function handleCaseAction(action) {
  if (!state.selectedCaseConversation || state.caseBusy) return;
  if (action === "clear" && !confirm("确认清空此会话的 AI 上下文（Clear）？")) return;
  if (action === "discard" && !confirm("丢弃本会话的待处理任务？聊天记录和已生成的草稿将保留。")) return;
  state.caseDetailRev++;
  state.caseListRev++;
  state.caseBusy = true;
  renderAiSessions();
  try {
    await chatApi(activeAccount(), "case-action", {
      conversation: state.selectedCaseConversation,
      updatedAt: state.selectedCaseDetail?.updatedAt,
      action,
    }, "POST");
    showToast({ run: "已触发重新生成", stop: "已请求停止运行", discard: "已丢弃本会话排队任务", clear: "已清空会话上下文" }[action] || "操作完成");
    if (state.scoped) window.parent.postMessage({ type: "webot:workers-changed" }, location.origin);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    await Promise.allSettled([loadAiSessions(true), selectCaseSession(state.selectedCaseConversation, false)]);
    state.caseBusy = false;
    renderAiSessions();
  }
}

async function handleSyncContacts() {
  if (state.syncingContacts) return;
  state.syncingContacts = true;
  renderContactsPane();
  showToast("正在从网关同步通讯录，请稍候…");
  try {
    const res = await chatApi(activeAccount(), "sync-contacts", {}, "POST");
    const first = res.synced?.sources?.[0] || res.synced?.results?.[0];
    showToast(first?.partial
      ? `通讯录部分同步：已同步 ${first.resolved} 条，未完成：${first.errors.map((item) => `${item.operation} (${item.error})`).join("；")}`
      : first ? `通讯录同步完成：已同步 ${first.resolved ?? first.discovered ?? 0} 条` : "通讯录同步完成",
    Boolean(first?.partial));
    await loadContacts();
    await loadConversations();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    state.syncingContacts = false;
    renderContactsPane();
  }
}

// Listen for top-bar account selection from parent Webot desktop shell
async function openWorkspaceSettings(view) {
  if (view === "ai-settings") {
    await switchTab("ai-settings");
  }
}

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== window.parent) return;
  if (event.data?.type === "webot:defaults-saved" && state.scoped) {
    void refreshAccountsMetadata().catch((error) => showToast(error.message, true));
    if (state.activeTab === "ai-settings" && !settingsStage.querySelector("form[data-edited]")) {
      void loadAccountSettings().catch((error) => showToast(error.message, true));
    }
  }
  if (event.data?.type === "webot:refresh-accounts") {
    void refreshAccountsMetadata().catch((error) => showToast(error.message, true));
    if (state.activeTab === "ai-sessions") void refreshAiSessions();
    if (state.activeTab === "messages") void loadConversations().catch(() => {});
  }
  if (event.data?.type === "webot:select-account" && typeof event.data.key === "string") {
    void switchAccount(event.data.key)
      .then(() => openWorkspaceSettings(event.data.view))
      .catch((error) => showToast(error.message, true));
  }
});

// Event wiring
document.querySelectorAll(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => { void switchTab(btn.dataset.tab); });
});

newChatBtn.addEventListener("click", () => { void switchTab("contacts"); });
$("empty-go-contacts").addEventListener("click", () => { void switchTab("contacts"); });
$("empty-go-ai").addEventListener("click", () => { void switchTab("ai-settings"); });
syncContactsBtn.addEventListener("click", () => { void handleSyncContacts(); });

searchInput.addEventListener("input", () => {
  state.searchQuery = searchInput.value;
  if (state.activeTab === "messages") renderConversationList();
  else if (state.activeTab === "contacts") renderContactsPane();
  else if (state.activeTab === "ai-sessions") renderAiSessions();
});

$("back-btn").addEventListener("click", () => {
  workspace.classList.remove("show-detail");
});

olderBtn.addEventListener("click", () => {
  void loadMessages({ older: true }).catch((error) => showToast(error.message, true));
});

const toggleDrawer = async () => {
  state.drawerOpen = !state.drawerOpen;
  drawerToggle.classList.toggle("is-active", state.drawerOpen);
  if (state.activeTab === "ai-sessions") renderAiSessions();
  if (state.drawerOpen) {
    await loadConversationSettings().catch((error) => showToast(error.message, true));
  } else {
    renderDrawer();
  }
};
drawerToggle.addEventListener("click", () => { void toggleDrawer(); });

messageInput.addEventListener("input", () => {
  state.drafts.set(composeDraftKey(), messageInput.value);
  updateComposerState();
});

messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!sendBtn.disabled) void handleSendMessage();
  }
});

composer.addEventListener("submit", (event) => { void handleSendMessage(event); });
$("draft-send").addEventListener("click", () => { void handleDraftAction("send"); });
$("draft-edit").addEventListener("click", () => { void handleDraftAction("edit"); });
$("draft-discard").addEventListener("click", () => { void handleDraftAction("discard"); });

let refreshingSessions = false;
async function refreshAiSessions() {
  if (refreshingSessions || document.hidden || state.activeTab !== "ai-sessions" || state.caseBusy) return;
  refreshingSessions = true;
  try {
    await Promise.allSettled([loadAiSessions(true), selectCaseSession(state.selectedCaseConversation, false)]);
  } finally {
    refreshingSessions = false;
  }
}

// Initialize
async function bootstrap() {
  hydrateIcons();
  try {
    await refreshAccountsMetadata();
    applyTabLayout();
    updateComposerState();
    await loadConversations();
    if (state.conversations.length && window.innerWidth > 720) {
      await selectConversation(state.conversations[0].id);
    }
    await openWorkspaceSettings(workspaceParams.get("view"));
    setInterval(() => {
      if (document.hidden || state.sending) return;
      if (state.activeTab === "messages") {
        void loadConversations().catch(() => {});
        if (state.selectedConvId && !state.pendingContactChat) {
          void loadMessages().catch(() => {});
        }
      }
    }, 3500);
    setInterval(refreshAiSessions, 1000);
    document.addEventListener("visibilitychange", refreshAiSessions);
  } catch (error) {
    showToast(error.message, true);
  }
}

void bootstrap();
