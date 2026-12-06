const element = (id) => document.getElementById(id);
const workspace = element("chat-workspace");
const accountSelect = element("account");
const list = element("conversations");
const timeline = element("timeline");
const composer = element("message");
const dialog = element("policy-dialog");
const policy = element("policy");
const labels = {
  codex: "本机 Codex", "openai-compatible": "API Key", antigravity: "Antigravity CLI",
  webhook: "Webhook", echo: "Echo",
};
const titles = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", month: "2-digit", day: "2-digit" });
const accountKey = ({ transport, id }) => JSON.stringify([transport, id]);
let accounts = [];
let conversations = [];
let messages = [];
let selected = "";
let accountRevision = 0;
let messageRevision = 0;
let more = false;
let draft = "";
let sending = false;
const drafts = new Map();
const composeKey = () => JSON.stringify([accountSelect.value, selected]);
let policyConversation = "";

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
}

async function api(action, values = {}, method = "GET") {
  const [transport, sourceId] = JSON.parse(accountSelect.value || '["",""]');
  const input = { transport, sourceId, ...values };
  const key = new URL(action, location.href);
  const options = { method, cache: "no-store" };
  if (method === "GET") key.search = new URLSearchParams(input);
  else {
    options.headers = {
      "Content-Type": "application/json",
      "X-Webot-Chat": "1",
      "X-VXPortal-Client": "1",
    };
    options.body = JSON.stringify(input);
  }
  const response = await fetch(key, options);
  const body = await response.json();
  if (!response.ok || body.ok === false) throw new Error(body.error || body.message || "聊天服务暂不可用");
  return body;
}

function nameOf(chat) {
  return chat.name || (chat.type === "private" && chat.direction === "incoming" && chat.sender) || chat.peer;
}

function renderList() {
  const query = element("search").value.trim().toLowerCase();
  const visible = conversations.filter((chat) =>
    [nameOf(chat), chat.peer, chat.text].some((value) => value?.toLowerCase().includes(query)),
  );
  list.replaceChildren(...visible.map((chat) => {
    const title = nameOf(chat);
    const row = node("button", "chat-row");
    row.type = "button";
    row.setAttribute("aria-current", String(chat.id === selected));
    row.append(node("span", "avatar", Array.from(title).slice(0, 2).join("")));
    const summary = node("span", "chat-summary");
    summary.append(node("strong", "ellipsis", title), node("small", "ellipsis", chat.text || "消息"));
    row.append(summary, node("time", "", titles.format(chat.at)));
    row.onclick = () => { void selectConversation(chat.id).catch(showError); };
    return row;
  }));
  if (!visible.length) list.append(node("p", "placeholder", query ? "未找到会话" : "暂无会话"));
}

function renderTimeline(scrollToEnd) {
  const content = element("messages");
  content.replaceChildren(...messages.map((message) => {
    const item = node("article", `message ${message.direction === "outgoing" ? "outgoing" : ""}`);
    const sender = message.origin === "ai" ? "AI 客服" : message.direction === "outgoing" ? "我" : message.sender;
    item.append(node("small", "", [sender, titles.format(message.at)].filter(Boolean).join(" · ")));
    const attachments = message.attachments.map(({ kind, name }) => name || ({ image: "图片", video: "视频", audio: "语音" }[kind] || "附件"));
    item.append(node("p", "", message.text || attachments.join(" · ") || "消息"));
    return item;
  }));
  element("older").hidden = !more;
  if (selected && !messages.length) content.append(node("p", "placeholder", "暂无消息"));
  if (scrollToEnd) timeline.scrollTop = timeline.scrollHeight;
}

async function loadConversations() {
  if (!accountSelect.value) return;
  const current = ++accountRevision;
  const body = await api("conversations");
  if (current !== accountRevision) return;
  conversations = body.conversations;
  renderList();
}

async function loadMessages({ older = false, first = false } = {}) {
  if (!selected) return;
  const current = ++messageRevision;
  const previousHeight = timeline.scrollHeight;
  const previousScroll = timeline.scrollTop;
  const nearBottom = previousHeight - previousScroll - timeline.clientHeight < 80;
  const body = await api("messages", { conversation: selected, ...(older && messages.length ? { before: messages[0].id } : {}) });
  if (current !== messageRevision) return;
  if (older) {
    messages = [...body.messages, ...messages];
    more = body.more;
  } else {
    const latest = body.messages[0]?.id;
    const overlap = messages.findIndex((message) => message.id === latest);
    if (overlap > 0) messages = [...messages.slice(0, overlap), ...body.messages];
    else {
      messages = body.messages;
      more = body.more;
    }
    draft = body.draft || "";
    element("draft").hidden = !draft;
    element("draft-text").textContent = draft;
  }
  renderTimeline(!older && (first || nearBottom));
  if (older) timeline.scrollTop = previousScroll + timeline.scrollHeight - previousHeight;
}

function updateComposer() {
  const account = accounts.find((value) => accountKey(value) === accountSelect.value);
  composer.disabled = !selected || !account?.enabled;
  element("send").disabled = composer.disabled || sending || !composer.value.trim();
  element("settings").disabled = !selected;
  element("account-settings").disabled = !account;
}

async function selectConversation(id) {
  if (selected) drafts.set(composeKey(), composer.value);
  selected = id;
  messageRevision += 1;
  messages = [];
  more = false;
  draft = "";
  element("draft").hidden = true;
  const chat = conversations.find((value) => value.id === id);
  element("title").textContent = chat ? nameOf(chat) : "选择一个会话";
  element("peer").textContent = chat ? chat.peer : "";
  composer.value = drafts.get(composeKey()) || "";
  element("status").textContent = "";
  workspace.classList.toggle("show-chat", Boolean(id));
  updateComposer();
  renderList();
  renderTimeline(false);
  if (id) await loadMessages({ first: true });
}

function showError(error) {
  element("status").textContent = error.message;
}

accountSelect.addEventListener("change", () => {
  // The account changed before this event, so the previous draft was saved by input.
  selected = "";
  conversations = [];
  void selectConversation("");
  void loadConversations().catch(showError);
});
element("search").addEventListener("input", renderList);
element("back").addEventListener("click", () => { void selectConversation(""); });
element("older").addEventListener("click", () => { void loadMessages({ older: true }).catch(showError); });
composer.addEventListener("input", () => {
  drafts.set(composeKey(), composer.value);
  updateComposer();
});
element("use-draft").addEventListener("click", () => {
  composer.value = draft;
  drafts.set(composeKey(), draft);
  updateComposer();
  composer.focus();
});
element("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = composer.value.trim();
  if (!value || sending || !selected) return;
  const key = composeKey();
  sending = true;
  updateComposer();
  let result;
  try {
    result = await api("send", { conversation: selected, text: value }, "POST");
    drafts.delete(key);
    if (key === composeKey()) {
      composer.value = "";
      element("status").textContent = result.dryRun ? "演练完成" : "已发送";
      await loadMessages();
    }
    await loadConversations();
  } catch (error) {
    if (key === composeKey()) showError(result ? new Error("已发送，记录刷新失败") : error);
  } finally {
    sending = false;
    updateComposer();
  }
});

async function openPolicy(conversation = "") {
  const account = accountSelect.value;
  const state = await api("settings", { conversation });
  if (account !== accountSelect.value || conversation && conversation !== selected) return;
  policyConversation = conversation;
  const { effective, overrides, modes } = state;
  element("policy-title").textContent = conversation ? "会话聊天设置" : "账号聊天设置";
  element("effective").textContent = `当前生效 · ${labels[effective.mode]} · 生成${effective.autoRun ? "开启" : "关闭"} · 自动发送${effective.autoSend ? "开启" : "关闭"}`;
  policy.elements.mode.replaceChildren(new Option("继承", ""), ...modes.map((mode) => new Option(labels[mode], mode)));
  for (const name of ["mode", "model", "systemPrompt", "autoRun", "autoSend"]) {
    policy.elements[name].value = overrides[name] == null ? "" : String(overrides[name]);
  }
  element("policy-status").textContent = "";
  dialog.showModal();
}
element("settings").addEventListener("click", () => { void openPolicy(selected).catch(showError); });
element("account-settings").addEventListener("click", () => { void openPolicy().catch(showError); });
element("close-policy").addEventListener("click", () => dialog.close());
policy.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  const change = Object.fromEntries(new FormData(policy));
  for (const key of ["autoRun", "autoSend"]) change[key] = change[key] === "" ? null : change[key] === "true";
  submit.disabled = true;
  try {
    await api("settings", { conversation: policyConversation, change }, "PUT");
    dialog.close();
    element("status").textContent = "聊天设置已保存";
  } catch (error) {
    element("policy-status").textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

try {
  ({ accounts } = await api("accounts"));
  accountSelect.replaceChildren(...accounts.map((account) =>
    new Option(`${account.name} · ${account.transport === "pad" ? "微信 / 企微" : "Telegram"}${account.enabled ? "" : "（已停用）"}`, accountKey(account)),
  ));
  if (!accounts.length) accountSelect.append(new Option("暂无聊天账号", ""));
  accountSelect.disabled = accounts.length < 2;
  updateComposer();
  await loadConversations();
  setInterval(() => {
    if (document.hidden || dialog.open || sending) return;
    void loadConversations().catch(showError);
    void loadMessages().catch(showError);
  }, 5000);
} catch (error) {
  showError(error);
}
