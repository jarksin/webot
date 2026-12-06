import { copyText, el, formatShortTime, icon, makeAvatar } from "./utils.js";

export function renderContactList(container, {
  contacts,
  selectedId,
  filter,
  query,
  syncing,
  canSync,
  onSync,
  onSelect,
}) {
  const normalizedQuery = query.trim().toLowerCase();
  const visible = contacts.filter((item) => {
    if (filter && item.type !== filter) return false;
    if (!normalizedQuery) return true;
    return item.name.toLowerCase().includes(normalizedQuery) ||
      item.id.toLowerCase().includes(normalizedQuery);
  });

  if (!visible.length) {
    container.replaceChildren(
      el(
        "div",
        { className: "list-empty" },
        icon("users", "empty-ico"),
        el("strong", { text: syncing ? "正在同步通讯录…" : normalizedQuery ? "未找到匹配的联系人" : "暂无联系人" }),
        el("p", {
          text: syncing
            ? "正在从微信网关分批拉取好友与群聊，稍后自动展示"
            : normalizedQuery
              ? "尝试换个关键词或 wxid 搜索"
              : "点击下方按钮从微信网关拉取全部好友与群聊",
        }),
        canSync && !normalizedQuery
          ? el(
            "button",
            {
              type: "button",
              className: `btn btn-primary btn-sm${syncing ? " is-spinning" : ""}`,
              disabled: syncing,
              onClick: () => onSync?.(),
            },
            icon("refresh-cw"),
            el("span", { text: syncing ? "同步中…" : "立即同步通讯录" }),
          )
          : null,
      ),
    );
    return;
  }

  const users = visible.filter((item) => item.type !== "group");
  const groups = visible.filter((item) => item.type === "group");
  const sections = [];
  if (users.length) sections.push({ label: "好友 / 客户", count: users.length, items: users });
  if (groups.length) sections.push({ label: "群聊", count: groups.length, items: groups });

  const nodes = [];
  for (const section of sections) {
    nodes.push(
      el(
        "div",
        { className: "list-section-head" },
        el("span", { text: section.label }),
        el("span", { className: "section-count", text: String(section.count) }),
      ),
    );
    for (const contact of section.items) {
      const active = contact.id === selectedId;
      const row = el(
        "button",
        {
          type: "button",
          className: `contact-row${active ? " is-active" : ""}`,
          "aria-current": String(active),
          onClick: () => onSelect(contact),
        },
        makeAvatar(contact.name, { isGroup: contact.type === "group", size: "md", seed: contact.id }),
        el(
          "span",
          { className: "row-body" },
          el(
            "span",
            { className: "row-top" },
            el("strong", { className: "ellipsis", text: contact.name }),
            contact.hasConversation ? el("span", { className: "mini-pill blue", text: "已有会话" }) : null,
          ),
          el(
            "span",
            { className: "row-sub ellipsis" },
            el("span", { text: contact.id }),
          ),
        ),
      );
      nodes.push(row);
    }
  }
  container.replaceChildren(...nodes);
}

export function renderContactProfile(container, {
  contact,
  account,
  onStartChat,
  onBack,
  onNotify,
}) {
  if (!contact) {
    container.replaceChildren(
      el(
        "div",
        { className: "pane-empty" },
        el("div", { className: "pane-empty-icon" }, icon("contact-round")),
        el("h2", { text: "通讯录与客户档案" }),
        el("p", { text: "选择左侧任意好友或群聊查看详情，并可直接发起消息对话。" }),
      ),
    );
    return;
  }

  const isGroup = contact.type === "group";
  const typeText = isGroup ? "群聊" : account?.transport === "telegram" ? "Telegram 联系人" : "微信联系人";
  const originText = contact.origin === "contacts" ? "通讯录同步" : "消息记录发现";

  const copyBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn-ghost btn-sm",
      onClick: async () => {
        const ok = await copyText(contact.id);
        onNotify(ok ? "已复制 ID 到剪贴板" : "复制失败，请手动选中复制", !ok);
      },
    },
    icon("copy"),
    el("span", { text: "复制" }),
  );

  const card = el(
    "div",
    { className: "profile-stage" },
    onBack
      ? el(
        "div",
        { className: "mobile-stage-bar mobile-only" },
        el(
          "button",
          { type: "button", className: "btn btn-ghost btn-sm", onClick: () => onBack() },
          icon("arrow-left"),
          el("span", { text: "返回通讯录" }),
        ),
      )
      : null,
    el(
      "div",
      { className: "profile-card" },
      el(
        "div",
        { className: "profile-hero" },
        makeAvatar(contact.name, { isGroup, size: "xl", seed: contact.id }),
        el(
          "div",
          { className: "profile-hero-text" },
          el("h2", { text: contact.name }),
          el(
            "div",
            { className: "profile-badges" },
            el("span", { className: `pill ${isGroup ? "indigo" : "blue"}`, text: typeText }),
            el("span", { className: "pill muted", text: originText }),
          ),
        ),
      ),
      el(
        "dl",
        { className: "profile-meta" },
        el(
          "div",
          { className: "meta-row" },
          el("dt", { text: isGroup ? "群聊 ID" : "账号 / wxid" }),
          el("dd", { className: "meta-copy" }, el("code", { text: contact.id }), copyBtn),
        ),
        el(
          "div",
          { className: "meta-row" },
          el("dt", { text: "所属实例" }),
          el("dd", { text: account?.name || "-" }),
        ),
        el(
          "div",
          { className: "meta-row" },
          el("dt", { text: "最近活跃" }),
          el("dd", { text: contact.lastSeen ? formatShortTime(contact.lastSeen) : "尚无对话记录" }),
        ),
        el(
          "div",
          { className: "meta-row" },
          el("dt", { text: "会话状态" }),
          el("dd", { text: contact.hasConversation ? "已建立会话，可查看历史消息" : "尚未建立会话，发送首条消息即可建联" }),
        ),
      ),
      el(
        "div",
        { className: "profile-actions" },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-primary btn-lg",
            disabled: !account?.enabled,
            onClick: () => onStartChat(contact),
          },
          icon("message-circle"),
          el("span", { text: contact.hasConversation ? "打开会话" : "发消息" }),
        ),
        !account?.enabled
          ? el("p", { className: "field-hint error", text: "当前账号已停用，启用后可发送消息。" })
          : null,
      ),
    ),
  );

  container.replaceChildren(card);
}
