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
  selectedCaseConversation: "",
  selectedCaseDetail: null,
  sessionDraftOpen: new Map(),
  caseBusy: false,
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
  notifyParentAccounts();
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
            !isOfficial ? el("span", { className: `ai-dot tone-${aiMeta.tone}`, title: aiMeta.label }) : null,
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
  }[status] || status || "空闲";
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
      icon("cpu"), el("span", { text: summary }), icon("chevron-down", "chev")),
    el("div", { className: "reply-case-body" },
      detail.lastError ? el("div", { className: "session-error", role: "alert" },
        icon("alert-circle"), el("div", {},
          el("strong", { text: "本次运行失败" }),
          el("p", { text: detail.lastError }))) : null,
      turns.length ? el("div", { className: "case-progress-list" },
        ...turns.map((entry) => el("div", { className: "case-progress-row case-turn" },
          el("time", { text: formatShortTime(entry.at) }),
          el("span", { text: entry.message }))))
        : el("span", { className: "muted", text: "暂无中间输出" })));
}

function copySessionValue(label, value) {
  if (!value) return null;
  return el("div", { className: "session-id-row" },
    el("span", { text: label }), el("code", { text: value }),
    el("button", { type: "button", className: "icon-btn xs", title: `复制${label}`,
      "aria-label": `复制${label}`, onClick: async () => {
        const ok = await copyText(value);
        showToast(ok ? `已复制${label}` : "复制失败", !ok);
      } }, icon("copy")));
}

function renderSessionDrafts(detail) {
  const drafts = detail.drafts || [];
  const pending = drafts.find((draft) => draft.status === "draft");
  const labels = { sent: "已发送", sending: "发送中", draft: "待审核", discarded: "已忽略", superseded: "已取消" };
  return el("section", { className: "session-drafts" },
    el("div", { className: "session-section-head" }, el("h2", { text: "AI 回复" }),
      el("span", { className: "muted", text: `${drafts.length} 条回复记录` })),
    !drafts.length ? el("p", { className: "muted", text: "本会话还没有生成回复。" }) : null,
    ...drafts.map((draft, index) => el("details", { className: "session-draft",
      open: state.sessionDraftOpen.get(draft.id) ?? index === 0,
      onToggle: (event) => state.sessionDraftOpen.set(draft.id, event.currentTarget.open),
    },
      el("summary", {},
        el("span", { className: `pill ${draft.status === "draft" ? "amber" : draft.status === "sent" ? "blue" : "muted"}`, text: labels[draft.status] || draft.status }),
        el("span", { className: "session-draft-preview ellipsis", text: draft.text || "附件回复" }),
        el("time", { text: formatShortTime(draft.createdAt) }), icon("chevron-down", "chev")),
      el("div", { className: "session-draft-body" },
        el("div", { className: "session-draft-meta muted", text: `#${draft.id} · ${recordedModel(draft.model) || "模型未记录"}` }),
        el("div", { className: "session-draft-text", text: draft.text || "（无文本内容）" }),
        draft.error ? el("p", { className: "session-draft-error", role: "alert", text: draft.error }) : null,
        el("div", { className: "session-draft-actions" },
          el("button", { type: "button", className: "btn btn-ghost btn-sm", text: "复制回复",
            onClick: async () => {
              const ok = await copyText(draft.text);
              showToast(ok ? "已复制回复" : "复制失败", !ok);
            } }),
          draft === pending ? el("button", { type: "button", className: "btn btn-primary btn-sm", text: "前往审核发送",
            onClick: async () => { await switchTab("messages"); await selectConversation(state.selectedCaseConversation); },
          }) : null)))));
}

function renderCaseActions(detail) {
  if (state.scoped || !detail) return null;
  const running = detail.worker?.status === "running";
  return el("div", { className: "case-inline-actions" },
    el("button", { type: "button", className: "btn btn-secondary btn-xs",
      disabled: state.caseBusy, text: running ? "停止 Worker" : "重新生成",
      onClick: () => { void handleCaseAction(running ? "stop" : "run"); },
    }),
    !running ? el("button", { type: "button", className: "btn btn-ghost btn-xs",
      disabled: state.caseBusy, text: "清空上下文",
      onClick: () => { void handleCaseAction("clear"); },
    }) : null);
}

function renderAiSessions() {
  if (state.activeTab !== "ai-sessions") return;
  const scrollTop = aiSessionsStage.querySelector(".ai-session-detail")?.scrollTop || 0;
  const query = state.searchQuery.trim().toLowerCase();
  const visible = state.aiCases.filter((item) =>
    !query || [item.title, item.peer, recordedModel(item.model), caseStatusText(item.status)]
      .some((text) => String(text || "").toLowerCase().includes(query)));
  listScroll.replaceChildren(...(visible.length ? visible.map((item) =>
    el("button", {
      type: "button",
      className: `conv-row${item.conversation === state.selectedCaseConversation ? " is-active" : ""}`,
      "aria-current": String(item.conversation === state.selectedCaseConversation),
      onClick: () => { void selectCaseSession(item.conversation); },
    },
    makeAvatar(item.title, { size: "md", seed: item.conversation }),
    el("span", { className: "row-body" },
      el("span", { className: "row-top" },
        el("strong", { className: "ellipsis", text: item.title }),
        el("time", { text: formatShortTime(item.at) })),
      el("span", { className: "row-sub" },
        el("span", { className: "ellipsis", text: [caseStatusText(item.status), recordedModel(item.model)].filter(Boolean).join(" · ") })))),
  ) : [el("div", { className: "list-empty" }, el("strong", { text: query ? "未找到相关 AI 会话" : "暂无 AI 会话" }))]));

  const selected = state.aiCases.find((item) => item.conversation === state.selectedCaseConversation);
  aiSessionsStage.replaceChildren(
    el("div", { className: "ai-session-detail" },
      el("div", { className: "ai-session-header" },
        el("button", {
          type: "button", className: "btn btn-ghost btn-sm mobile-only", text: "返回列表",
          onClick: () => workspace.classList.remove("show-detail"),
        }),
        el("h1", { className: "ellipsis", text: selected?.title || "AI 会话" }),
        selected ? el("button", {
          type: "button", className: "btn btn-secondary btn-sm", text: "查看消息",
          onClick: async () => {
            await switchTab("messages");
            await selectConversation(selected.conversation);
          },
        }) : null,
        selected ? el("button", {
          type: "button", className: "icon-btn", title: "AI 配置", "aria-label": "AI 配置",
          onClick: () => { void toggleDrawer(); },
        }, icon("more-horizontal")) : null),
      state.selectedCaseDetail ? el("div", { className: "session-content" },
        el("div", { className: "session-identifiers" },
          copySessionValue("聊天 ID", selected?.peer),
          copySessionValue("Case ID", state.selectedCaseDetail.caseId),
          copySessionValue("Codex 会话 ID", state.selectedCaseDetail.worker?.codexSessionId)),
        renderCaseDetailsBlock(state.selectedCaseDetail),
        renderCaseActions(state.selectedCaseDetail),
        !state.scoped ? renderSessionDrafts(state.selectedCaseDetail) : null)
        : el("p", { className: "muted", text: selected ? "正在读取会话详情…" : "请选择一个 AI 会话" })),
  );
  aiSessionsStage.querySelector(".ai-session-detail").scrollTop = scrollTop;
  hydrateIcons();
}

async function loadAiSessions() {
  const account = activeAccount();
  if (!account) return;
  const { cases } = await chatApi(account, "case-list");
  if (accountKey(account) !== state.activeAccountKey || state.activeTab !== "ai-sessions") return;
  state.aiCases = cases || [];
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
  try {
    const { caseDetail } = await chatApi(account, "case-detail", { conversation });
    if (accountKey(account) !== state.activeAccountKey || conversation !== state.selectedCaseConversation ||
        state.activeTab !== "ai-sessions") return;
    state.selectedCaseDetail = caseDetail;
    renderAiSessions();
    if (state.drawerOpen && !state.convSettings) await loadConversationSettings();
  } catch (error) {
    if (showDetail) showToast(error.message, true);
  }
}

function aiSessionLink(conversation) {
  return el("button", {
    type: "button", className: "btn btn-ghost btn-xs", text: "查看 AI 会话",
    onClick: async () => {
      try {
        await switchTab("ai-sessions");
        await selectCaseSession(conversation);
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
    drawerToggle.title = `会话设置 · 当前：${aiMeta.label}`;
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
          change: { mode: null, model: null, systemPrompt: null, autoRun: null, autoSend: null },
        }, "PUT");
        if (accountKey(account) === state.activeAccountKey && settingsConversation()?.id === conversation) state.convSettings = res;
        showToast("已恢复继承账号默认 AI 策略");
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
    filterBar.replaceChildren();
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

async function switchTab(tab) {
  if (state.activeTab === tab) {
    if (tab !== "ai-settings") workspace.classList.remove("show-detail");
    return;
  }
  state.activeTab = tab;
  state.drawerOpen = false;
  state.convSettings = null;
  state.searchQuery = "";
  searchInput.value = "";
  if (tab === "ai-settings") workspace.classList.add("show-detail");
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
    if (state.selectedCaseConversation) await selectCaseSession(state.selectedCaseConversation, false);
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
  state.caseBusy = true;
  renderAiSessions();
  try {
    await chatApi(activeAccount(), "case-action", {
      conversation: state.selectedCaseConversation,
      action,
    }, "POST");
    showToast({ run: "已触发重新生成", stop: "已停止当前 Worker", clear: "已清空会话上下文" }[action] || "操作完成");
    await loadAiSessions();
    await selectCaseSession(state.selectedCaseConversation, false);
  } catch (error) {
    showToast(error.message, true);
  } finally {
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
    showToast(first ? `通讯录同步完成：已同步 ${first.resolved || first.discovered || 0} 位联系人` : "通讯录同步完成");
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
  } else if (view === "conversation-settings") {
    await switchTab("messages");
    const conversation = [activeConversation(), ...state.conversations].find((item) =>
      item && item.type !== "official");
    if (!conversation) {
      showToast("请先选择一个会话");
      return;
    }
    if (state.selectedConvId !== conversation.id) await selectConversation(conversation.id);
    workspace.classList.add("show-detail");
    state.drawerOpen = true;
    await loadConversationSettings();
  }
}

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== window.parent) return;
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
      } else if (state.activeTab === "ai-sessions" && !state.caseBusy) {
        void loadAiSessions().catch(() => {});
        if (state.selectedCaseConversation) void selectCaseSession(state.selectedCaseConversation, false);
      }
    }, 3500);
  } catch (error) {
    showToast(error.message, true);
  }
}

void bootstrap();
