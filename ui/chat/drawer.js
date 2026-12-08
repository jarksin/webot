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
  const supportsRedPackets = Boolean(eff.supportsRedPackets);
  const overrideCount = Object.keys(ov).length;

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

  const triggerDefault = eff.triggerDefaultSource === "group" ? "群规则" : "账号规则";
  const triggerModeSelect = el(
    "select",
    { name: "triggerMode", className: "input" },
    el("option", { value: "", text: `沿用${triggerDefault}（${eff.accountTriggerLabel || "默认"}）` }),
    el("option", { value: "all", text: "全部消息" }),
    el("option", { value: "mention", text: "仅 @ 或机器人称呼触发" }),
    el("option", { value: "keyword", text: "仅触发词触发" }),
  );
  triggerModeSelect.value = ov.triggerMode || "";

  const accountKwHint = Array.isArray(eff.accountTriggerKeywords) && eff.accountTriggerKeywords.length
    ? `留空继承账号触发词：${eff.accountTriggerKeywords.join(", ")}`
    : "例如：报价, 咨询, 客服（逗号分隔）";
  const triggerKeywordsInput = el("input", {
    name: "triggerKeywords",
    className: "input",
    value: Array.isArray(ov.triggerKeywords) ? ov.triggerKeywords.join(", ") : "",
    placeholder: accountKwHint,
    maxLength: 1000,
  });
  const triggerKeywordsField = el(
    "div",
    { className: "drawer-field drawer-sub-field", hidden: triggerModeSelect.value !== "keyword" },
    el("label", { text: "会话专属触发词（可选）" }),
    triggerKeywordsInput,
    el("span", { className: "drawer-field-note", text: "多个触发词用逗号或换行分隔，留空则沿用账号触发词。" }),
  );
  triggerModeSelect.addEventListener("change", () => {
    triggerKeywordsField.hidden = triggerModeSelect.value !== "keyword";
  });

  const redPacketSelect = supportsRedPackets
    ? el(
      "select",
      { name: "autoReceiveRedPackets", className: "input" },
      el("option", { value: "", text: `继承账号默认（${eff.accountAutoReceiveRedPackets ? "开启" : "关闭"}）` }),
      el("option", { value: "on", text: "开启（自动领取并致谢）" }),
      el("option", { value: "off", text: "关闭（此会话不自动抢红包）" }),
    )
    : null;
  if (redPacketSelect) {
    redPacketSelect.value = ov.autoReceiveRedPackets === true
      ? "on"
      : ov.autoReceiveRedPackets === false
        ? "off"
        : "";
  }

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
    const triggerMode = triggerModeSelect.value || null;
    const redPacket = redPacketSelect ? redPacketSelect.value : "";
    const change = {
      mode: modeSelect.value || null,
      model: modelInput.value.trim() || null,
      systemPrompt: promptInput.value.trim() || null,
      autoRun: replyMode === "inherit" ? null : replyMode !== "manual",
      autoSend: replyMode === "inherit" || replyMode === "manual" ? null : replyMode === "auto",
      triggerMode,
      triggerKeywords: triggerMode === "keyword" ? (triggerKeywordsInput.value.trim() || null) : null,
      ...(supportsRedPackets ? {
        autoReceiveRedPackets: redPacket === "on" ? true : redPacket === "off" ? false : null,
      } : {}),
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
    el(
      "div",
      { className: "drawer-group" },
      el("div", { className: "drawer-group-title", text: "响应与触发策略" }),
      el("div", { className: "drawer-field" }, el("label", { text: "AI 接管方式" }), replyModeSelect),
      el(
        "div",
        { className: "drawer-field" },
        el("label", { text: "触发方式" }),
        triggerModeSelect,
        isGroup && eff.groupHasMentionOnlySenders
          ? el("span", { className: "drawer-field-note", text: "群里指定的发送人仍需 @ 机器人才能发起新任务。" })
          : null,
      ),
      triggerKeywordsField,
      redPacketSelect
        ? el("div", { className: "drawer-field" }, el("label", { text: "自动抢红包" }), redPacketSelect)
        : null,
    ),
    el(
      "div",
      { className: "drawer-group" },
      el("div", { className: "drawer-group-title", text: "模型与话术覆盖" }),
      el("div", { className: "drawer-field" }, el("label", { text: "AI 后端覆盖" }), modeSelect),
      el("div", { className: "drawer-field" }, el("label", { text: "模型覆盖" }), modelInput),
      el("div", { className: "drawer-field" }, el("label", { text: "专属客服提示词" }), promptInput),
    ),
  );

  const footer = el(
    "div",
    { className: "drawer-footer" },
    el(
      "div",
      { className: "drawer-actions" },
      submitBtn,
      overrideCount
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
      el(
        "div",
        { className: "drawer-header-title" },
        el("strong", { text: "会话详情与策略" }),
        overrideCount ? el("span", { className: "mini-pill blue", text: `${overrideCount} 项覆盖` }) : null,
      ),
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
        el("p", { className: "drawer-hint", text: "针对单个重要客户或群聊独立覆盖接管方式、触发规则、抢红包与专属模型。" }),
        form,
      ),
    ),
    footer,
  );

  container.replaceChildren(content);
}
