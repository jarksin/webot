import { aiStateMeta, copyText, el, icon, makeAvatar, MODE_META } from "./utils.js";

export function renderConversationDrawer(container, {
  open,
  conversation,
  settingsState,
  saving,
  onClose,
  onSave,
  onReset,
  onNotify,
}) {
  container.hidden = !open || !conversation;
  if (!open || !conversation) return;

  const isGroup = conversation.type === "group";
  const eff = settingsState?.effective || {};
  const ov = settingsState?.overrides || {};
  const modes = settingsState?.modes || [];
  const scoped = Boolean(settingsState?.scoped);

  // Derive current override choice for the 4-state AI reply mode selector
  let currentReplyMode = "inherit";
  if (ov.autoRun === false) currentReplyMode = "manual";
  else if (ov.autoRun === true && ov.autoSend === true) currentReplyMode = "auto";
  else if (ov.autoRun === true && ov.autoSend === false) currentReplyMode = "draft";
  else if (ov.autoSend === false) currentReplyMode = "draft";
  else if (ov.autoSend === true) currentReplyMode = "auto";

  const form = el("form", { className: "drawer-form" });

  const replyModeSelect = el(
    "select",
    { name: "replyMode", className: "input" },
    el("option", { value: "inherit", text: `继承账号默认（${aiStateMeta(!eff.autoRun ? "manual" : eff.autoSend ? "auto" : "draft").label}）` }),
    el("option", { value: "auto", text: "AI 自动回复（自动生成并发送）" }),
    el("option", { value: "draft", text: "AI 草稿审核（生成后人工确认）" }),
    el("option", { value: "manual", text: "人工接管（暂停此会话 AI）" }),
  );
  replyModeSelect.value = currentReplyMode;

  const modeSelect = el(
    "select",
    { name: "mode", className: "input" },
    el("option", { value: "", text: `继承账号（${MODE_META[eff.mode]?.label || eff.mode || "默认"}）` }),
    ...modes.map((m) =>
      el("option", { value: m, text: scoped ? MODE_META[m]?.portalLabel || m : MODE_META[m]?.label || m }),
    ),
  );
  modeSelect.value = ov.mode || "";

  const modelInput = el("input", {
    name: "model",
    className: "input",
    value: ov.model || "",
    placeholder: eff.model ? `继承：${eff.model}` : "留空继承账号模型",
    maxLength: 200,
  });

  const promptInput = el("textarea", {
    name: "systemPrompt",
    className: "input textarea",
    rows: 4,
    value: ov.systemPrompt || "",
    placeholder: "为此会话单独配置客服指令（留空则继承账号全局人设）",
    maxLength: 12000,
  });

  const statusText = el("span", { className: "drawer-status" });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const replyMode = replyModeSelect.value;
    const change = {
      mode: modeSelect.value || null,
      model: modelInput.value.trim() || null,
      systemPrompt: promptInput.value.trim() || null,
      autoRun: replyMode === "inherit" ? null : replyMode !== "manual",
      autoSend: replyMode === "inherit" || replyMode === "manual" ? null : replyMode === "auto",
    };
    statusText.textContent = "保存中…";
    try {
      await onSave(change);
      statusText.textContent = "已保存";
    } catch (error) {
      statusText.textContent = error.message;
    }
  });

  const submitBtn = el("button", {
    type: "button",
    className: "btn btn-primary",
    disabled: saving,
    text: saving ? "保存中…" : "保存会话设置",
    onClick: () => form.requestSubmit(),
  });

  form.append(
    el("div", { className: "drawer-field" }, el("label", { text: "此会话 AI 接管方式" }), replyModeSelect),
    el("div", { className: "drawer-field" }, el("label", { text: "AI 后端覆盖" }), modeSelect),
    el("div", { className: "drawer-field" }, el("label", { text: "模型覆盖" }), modelInput),
    el("div", { className: "drawer-field" }, el("label", { text: "专属客服提示词" }), promptInput),
  );

  const footer = el(
    "div",
    { className: "drawer-footer" },
    el(
      "div",
      { className: "drawer-actions" },
      submitBtn,
      Object.keys(ov).length
        ? el("button", {
          type: "button",
          className: "btn btn-ghost",
          disabled: saving,
          text: "恢复继承",
          onClick: () => onReset(),
        })
        : null,
    ),
    statusText,
  );

  const content = el(
    "div",
    { className: "drawer-inner" },
    el(
      "div",
      { className: "drawer-header" },
      el("strong", { text: "会话详情与 AI 策略" }),
      el(
        "button",
        { type: "button", className: "icon-btn", "aria-label": "关闭面板", onClick: onClose },
        icon("x"),
      ),
    ),
    el(
      "div",
      { className: "drawer-scroll" },
      el(
        "div",
        { className: "drawer-card drawer-peer" },
        makeAvatar(conversation.displayTitle, { isGroup, size: "lg", seed: conversation.peer }),
        el(
          "div",
          { className: "drawer-peer-info" },
          el("strong", { className: "ellipsis", text: conversation.displayTitle }),
          el(
            "div",
            { className: "drawer-peer-id" },
            el("code", { text: conversation.peer }),
            el(
              "button",
              {
                type: "button",
                className: "icon-btn xs",
                title: "复制 ID",
                onClick: async () => {
                  const ok = await copyText(conversation.peer);
                  onNotify(ok ? "已复制会话 ID" : "复制失败", !ok);
                },
              },
              icon("copy"),
            ),
          ),
          el("span", { className: `pill ${isGroup ? "indigo" : "blue"}`, text: isGroup ? "群聊会话" : "私聊会话" }),
        ),
      ),
      el(
        "div",
        { className: "drawer-section" },
        el("h3", { text: "独立 AI 客服覆盖" }),
        el("p", { className: "drawer-hint", text: "针对单个重要客户或群聊，可随时切为「人工接管」或指定专属模型与话术。" }),
        form,
      ),
    ),
    footer,
  );

  container.replaceChildren(content);
}
