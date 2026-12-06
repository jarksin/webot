import {
  Activity,
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronLeft,
  ContactRound,
  Copy,
  Cpu,
  CreditCard,
  FileEdit,
  FileText,
  Film,
  Globe,
  Image,
  KeyRound,
  MessageCircle,
  Mic,
  PanelRight,
  Paperclip,
  RefreshCw,
  Save,
  Search,
  Send,
  Sparkles,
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
  el,
  formatDividerTime,
  formatShortTime,
  icon,
  makeAvatar,
} from "./chat/utils.js";

const ICONS = {
  Activity,
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronLeft,
  ContactRound,
  Copy,
  Cpu,
  CreditCard,
  FileEdit,
  FileText,
  Film,
  Globe,
  Image,
  KeyRound,
  MessageCircle,
  Mic,
  PanelRight,
  Paperclip,
  RefreshCw,
  Save,
  Search,
  Send,
  Sparkles,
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
const workspace = $("chat-workspace");
const accountRail = $("account-rail");
const accountListEl = $("account-list");
const activeAccountBtn = $("active-account-btn");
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
const chatAiPill = $("chat-ai-pill");
const chatAiPillText = $("chat-ai-pill-text");
const drawerToggle = $("drawer-toggle");
const convDrawer = $("conv-drawer");
const chatEmpty = $("chat-empty");
const timeline = $("timeline");
const olderBtn = $("older-btn");
const messagesEl = $("messages");
const composer = $("composer");
const messageInput = $("message-input");
const sendBtn = $("send-btn");
const composerStatus = $("composer-status");
const draftBanner = $("draft-banner");
const draftTextEl = $("draft-text");
const draftBadge = $("draft-badge");
const contactsStage = $("contacts-stage");
const settingsStage = $("settings-stage");
const aiModePill = $("ai-mode-pill");
const aiModePillLabel = $("ai-mode-pill-label");
const toastEl = $("toast");

const accountKey = (account) => account ? `${account.transport}:${account.id}` : "";

const state = {
  scoped: false,
  accounts: [],
  activeAccountKey: "",
  activeTab: "messages", // "messages" | "contacts" | "ai-settings"
  conversations: [],
  conversationFilter: "all", // "all" | "private" | "group" | "draft"
  selectedConvId: "",
  pendingContactChat: null, // { id, peer, name, type, conversationId }
  messages: [],
  hasMoreMessages: false,
  draft: "",
  draftDetail: null,
  contacts: [],
  canSyncContacts: false,
  contactFilter: "", // "" | "user" | "group"
  selectedContactId: "",
  syncingContacts: false,
  drawerOpen: false,
  convSettings: null,
  savingConvSettings: false,
  accountSettings: null,
  savingAccountSettings: false,
  testingBackend: false,
  testResult: null,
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

function renderAccountRail() {
  const showRail = !state.scoped && state.accounts.length > 1;
  accountRail.hidden = !showRail;
  workspace.classList.toggle("has-account-rail", showRail);

  if (showRail) {
    accountListEl.replaceChildren(
      ...state.accounts.map((account) => {
        const active = accountKey(account) === state.activeAccountKey;
        const badge = channelBadge(account);
        const dotClass = !account.enabled ? "is-disabled" : account.connected ? "is-online" : "is-idle";
        return el(
          "button",
          {
            type: "button",
            className: `account-item${active ? " is-active" : ""}`,
            title: `${account.name} (${badge.label}) · ${!account.enabled ? "已停用" : account.connected ? "在线" : "未连接"}`,
            "aria-current": String(active),
            onClick: () => { void switchAccount(accountKey(account)); },
          },
          makeAvatar(account.name, { size: "md", seed: accountKey(account) }),
          el("span", { className: `account-channel-tag`, text: badge.short }),
          el("span", { className: `account-dot ${dotClass}` }),
        );
      }),
    );
  }

  const current = activeAccount();
  if (current) {
    const badge = channelBadge(current);
    const dotClass = !current.enabled ? "is-disabled" : current.connected ? "is-online" : "is-idle";
    activeAccountBtn.replaceChildren(
      makeAvatar(current.name, { size: "md", seed: accountKey(current) }),
      el("span", { className: `account-dot ${dotClass}` }),
    );
    activeAccountBtn.title = `${current.name} · ${badge.label}${current.selfId ? ` (${current.selfId})` : ""}`;
    listAccountSub.textContent = `${current.name} · ${badge.label}${current.enabled ? "" : "（已停用）"}`;
    const aiMeta = aiStateMeta(current.aiState);
    aiModePill.className = `rail-status-pill tone-${aiMeta.tone}`;
    aiModePillLabel.textContent = aiMeta.short;
    aiModePill.title = `当前账号：${aiMeta.label}（点击进入 AI 客服配置）`;
  } else {
    activeAccountBtn.replaceChildren(makeAvatar("W", { size: "md" }));
    listAccountSub.textContent = "暂无已配置账号";
    aiModePill.className = "rail-status-pill tone-muted";
    aiModePillLabel.textContent = "未接入";
  }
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
      const isGroup = chat.type === "group";
      const preview = chat.text || (chat.attachmentKind ? `[${attachmentLabel(chat.attachmentKind)}]` : "暂无消息");
      const previewPrefix = chat.hasDraft
        ? el("span", { className: "preview-tag amber", text: "[草稿]" })
        : chat.origin === "ai"
          ? el("span", { className: "preview-tag blue", text: "[AI]" })
          : chat.direction === "outgoing"
            ? el("span", { className: "preview-tag muted", text: "我:" })
            : null;
      const aiMeta = aiStateMeta(chat.aiState);

      return el(
        "button",
        {
          type: "button",
          className: `conv-row${active ? " is-active" : ""}`,
          "aria-current": String(active),
          onClick: () => { void selectConversation(chat.id); },
        },
        makeAvatar(title, { isGroup, size: "md", seed: chat.peer }),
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
            el("span", { className: `ai-dot tone-${aiMeta.tone}`, title: aiMeta.label }),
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

function renderTimeline(scrollToEnd = false) {
  const conv = activeConversation();
  const hasConv = Boolean(conv);
  chatHeader.hidden = !hasConv;
  timeline.hidden = !hasConv;
  composer.hidden = !hasConv;
  chatEmpty.hidden = hasConv;

  if (!conv) return;

  const isGroup = conv.type === "group";
  chatHeaderAvatar.replaceChildren(makeAvatar(conv.displayTitle, { isGroup, size: "sm", seed: conv.peer }));
  chatTitle.textContent = conv.displayTitle;
  chatTypeTag.hidden = false;
  chatTypeTag.textContent = isGroup ? "群聊" : "私聊";
  chatTypeTag.className = `pill ${isGroup ? "indigo" : "blue"}`;
  chatPeer.textContent = conv.peer;

  const aiMeta = aiStateMeta(conv.aiState);
  chatAiPill.className = `ai-status-chip tone-${aiMeta.tone}`;
  chatAiPillText.textContent = aiMeta.label;
  drawerToggle.classList.toggle("is-active", state.drawerOpen);

  const nodes = [];
  let lastDividerAt = 0;
  const account = activeAccount();

  for (const msg of state.messages) {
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
      !isAi && (isGroup || outgoing)
        ? el("span", { className: "msg-sender", text: outgoing && msg.origin === "manual" ? "人工回复" : senderLabel })
        : null,
      el("time", { text: formatShortTime(msg.at) }),
    );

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
        ),
        outgoing
          ? makeAvatar(isAi ? "AI" : (account?.name || "我"), { size: "sm", seed: isAi ? "ai-bot" : accountKey(account) })
          : null,
      ),
    );
  }

  if (!nodes.length) {
    nodes.push(
      el(
        "div",
        { className: "timeline-empty" },
        el("p", {
          text: conv.isPendingNew
            ? `准备向「${conv.displayTitle}」发送第一条消息`
            : "暂无历史消息记录",
        }),
      ),
    );
  }

  messagesEl.replaceChildren(...nodes);
  olderBtn.hidden = !state.hasMoreMessages;
  draftBanner.hidden = !state.draft;
  draftTextEl.textContent = state.draft || "";
  hydrateIcons();
  if (scrollToEnd) timeline.scrollTop = timeline.scrollHeight;
}

function updateComposerState() {
  const account = activeAccount();
  const conv = activeConversation();
  const enabled = Boolean(conv && account?.enabled);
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
      onNotify: showToast,
    });
    hydrateIcons();
  }
}

function renderDrawer() {
  const conv = activeConversation();
  renderConversationDrawer(convDrawer, {
    open: state.activeTab === "messages" && state.drawerOpen && Boolean(conv),
    conversation: conv,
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
        const res = await chatApi(activeAccount(), "settings", { conversation: state.selectedConvId, change }, "PUT");
        state.convSettings = res;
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
        const res = await chatApi(activeAccount(), "settings", {
          conversation: state.selectedConvId,
          change: { mode: null, model: null, systemPrompt: null, autoRun: null, autoSend: null },
        }, "PUT");
        state.convSettings = res;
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
  newChatBtn.hidden = state.activeTab !== "messages";
  syncContactsBtn.hidden = state.activeTab !== "contacts" || !state.canSyncContacts;

  if (state.activeTab === "messages") {
    listHeading.textContent = "消息";
    searchInput.placeholder = "搜索会话、联系人或消息";
    renderFilterBar();
    renderConversationList();
    renderTimeline(false);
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
  if (state.activeTab === tab) return;
  state.activeTab = tab;
  state.searchQuery = "";
  searchInput.value = "";
  if (tab === "ai-settings") {
    workspace.classList.add("show-detail");
  }
  applyTabLayout();
  if (tab === "contacts") {
    await loadContacts();
  } else if (tab === "ai-settings") {
    await loadAccountSettings();
  }
}

async function refreshAccountsMetadata() {
  const res = await chatApi(null, "accounts");
  state.scoped = Boolean(res.scoped);
  state.accounts = res.accounts || [];
  if (!state.accounts.some((a) => accountKey(a) === state.activeAccountKey)) {
    state.activeAccountKey = accountKey(state.accounts[0]);
  }
  renderAccountRail();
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
  if (!account || !state.selectedConvId) return;
  const res = await chatApi(account, "settings", { conversation: state.selectedConvId });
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
  }
  renderTimeline(!older && (first || nearBottom));
  if (older) {
    timeline.scrollTop = prevTop + timeline.scrollHeight - prevHeight;
  }
}

async function selectConversation(id) {
  if (state.selectedConvId) {
    state.drafts.set(composeDraftKey(), messageInput.value);
  }
  state.selectedConvId = id;
  state.messageRev += 1;
  state.messages = [];
  state.hasMoreMessages = false;
  state.draft = "";
  state.draftDetail = null;
  state.convSettings = null;
  composerStatus.textContent = "";
  messageInput.value = state.drafts.get(composeDraftKey()) || "";
  workspace.classList.toggle("show-detail", Boolean(id));
  updateComposerState();
  renderConversationList();
  renderTimeline(false);
  if (id) {
    await loadMessages({ first: true });
    if (state.drawerOpen) await loadConversationSettings();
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
  if (key === state.activeAccountKey) return;
  if (state.selectedConvId) {
    state.drafts.set(composeDraftKey(), messageInput.value);
  }
  state.activeAccountKey = key;
  state.selectedConvId = "";
  state.pendingContactChat = null;
  state.conversations = [];
  state.messages = [];
  state.contacts = [];
  state.selectedContactId = "";
  state.accountSettings = null;
  state.convSettings = null;
  state.testResult = null;
  state.drawerOpen = false;
  workspace.classList.remove("show-detail");
  renderAccountRail();
  updateComposerState();
  applyTabLayout();
  try {
    await loadConversations();
    if (state.activeTab === "contacts") await loadContacts();
    if (state.activeTab === "ai-settings") await loadAccountSettings();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function handleSendMessage(event) {
  event?.preventDefault();
  const text = messageInput.value.trim();
  const conv = activeConversation();
  if (!text || state.sending || !conv) return;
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
  if (!state.selectedConvId) return;
  if (action === "edit") {
    messageInput.value = state.draft;
    state.drafts.set(composeDraftKey(), state.draft);
    updateComposerState();
    messageInput.focus();
    return;
  }
  try {
    const res = await chatApi(activeAccount(), "draft-action", {
      conversation: state.selectedConvId,
      action,
    }, "POST");
    showToast(action === "send" ? (res.dryRun ? "草稿演练发送完成" : "AI 草稿已发送") : "已忽略该草稿");
    await loadMessages({ first: action === "send" });
    await loadConversations();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function handleSyncContacts() {
  if (state.syncingContacts) return;
  state.syncingContacts = true;
  renderContactsPane();
  showToast("正在从网关同步通讯录，请稍候…");
  try {
    const res = await chatApi(activeAccount(), "sync-contacts", {}, "POST");
    const first = res.synced?.results?.[0];
    showToast(first ? `通讯录同步完成：已同步 ${first.resolved || first.discovered || 0} 位联系人` : "通讯录同步完成");
    await loadContacts();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    state.syncingContacts = false;
    renderContactsPane();
  }
}

// Event wiring
document.querySelectorAll(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => { void switchTab(btn.dataset.tab); });
});

aiModePill.addEventListener("click", () => { void switchTab("ai-settings"); });
activeAccountBtn.addEventListener("click", () => { void switchTab("ai-settings"); });
newChatBtn.addEventListener("click", () => { void switchTab("contacts"); });
$("empty-go-contacts").addEventListener("click", () => { void switchTab("contacts"); });
$("empty-go-ai").addEventListener("click", () => { void switchTab("ai-settings"); });
syncContactsBtn.addEventListener("click", () => { void handleSyncContacts(); });

searchInput.addEventListener("input", () => {
  state.searchQuery = searchInput.value;
  if (state.activeTab === "messages") renderConversationList();
  else if (state.activeTab === "contacts") renderContactsPane();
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
chatAiPill.addEventListener("click", () => {
  if (!state.drawerOpen) void toggleDrawer();
});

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
    setInterval(() => {
      if (document.hidden || state.sending) return;
      if (state.activeTab === "messages") {
        void loadConversations().catch(() => {});
        if (state.selectedConvId && !state.pendingContactChat) {
          void loadMessages().catch(() => {});
        }
      }
    }, 3500);
  } catch (error) {
    showToast(error.message, true);
  }
}

void bootstrap();
