import { aiStateMeta, portalTriggers, portalTriggerSelect, copyText, el, icon, makeAvatar, MODE_META } from "./utils.js";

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
  const groupRules = settingsState?.groupTriggerRules;
  const editingGroupRules = Boolean(groupRules?.editable);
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

  const parentMode = !(eff.accountAutoRun ?? eff.autoRun) ? "manual" : (eff.accountAutoSend ?? eff.autoSend) ? "auto" : "draft";
  const replyModeSelect = el(
    "select",
    { name: "replyMode", className: "input" },
    el("option", { value: "inherit", text: `继承账号默认（${aiStateMeta(parentMode).label}）` }),
    el("option", { value: "auto", text: "AI 自动回复（自动生成并发送）" }),
    el("option", { value: "draft", text: "AI 草稿审核（生成后人工确认）" }),
    el("option", { value: "manual", text: "人工接管（召唤词仍生成草稿）" }),
  );
  replyModeSelect.value = currentReplyMode;

  const triggerDefault = eff.triggerDefaultSource === "group" ? "群规则" : "账号规则";
  const inheritTriggerOption = el("option", {
    value: "",
    text: editingGroupRules
      ? `沿用账号默认（${groupRules.accountTriggerLabel}）`
      : `沿用${triggerDefault}（${eff.accountTriggerLabel || "默认"}）`,
  });
  const triggerModeSelect = scoped
    ? portalTriggerSelect(ov.triggerMode, inheritTriggerOption.textContent)
    : el(
    "select",
    { name: "triggerMode", className: "input" },
    inheritTriggerOption,
    el("option", { value: "all", text: "全部消息（无需 @ 或触发词）" }),
    el("option", { value: "mention", text: "仅 @ 或机器人称呼" }),
    el("option", { value: "keyword", text: "仅触发词" }),
  );
  const initialTriggerMode = ov.triggerMode || (editingGroupRules ? groupRules.triggerMode : "");
  triggerModeSelect.value = initialTriggerMode;
  const membership = el("select", { name: "listStatus", className: "input" },
    el("option", { value: "", text: "沿用全局和账号名单" }),
    el("option", { value: "allowed", text: "加入本会话白名单" }),
    el("option", { value: "blocked", text: "屏蔽此会话" }),
  );
  membership.value = ov.listStatus || "";
  const ignored = scoped && isGroup ? el("textarea", {
    className: "input textarea", name: "ignoredSenderIds", rows: 3,
    placeholder: "每行一个群成员 ID", value: (ov.ignoredSenderIds || []).join("\n"),
  }) : null;
  const needsWords = () => ["keyword", "summon"].includes(triggerModeSelect.value) ||
    (triggerModeSelect.value === "default" && isGroup);
  const triggerHint = el("span", { className: "drawer-field-note" });
  function describeTrigger() {
    const selected = portalTriggers[triggerModeSelect.value || eff.inheritedTriggerMode];
    triggerHint.textContent = (selected?.[1] || "") + " 黑名单始终拦截。";
  }
  describeTrigger();
  const initialKeywords = (ov.triggerMode ? ov.triggerKeywords : editingGroupRules ? groupRules.triggerKeywords : [])?.join(", ") || "";

  const accountKwHint = Array.isArray(eff.accountTriggerKeywords) && eff.accountTriggerKeywords.length
    ? `留空继承账号触发词：${eff.accountTriggerKeywords.join(", ")}`
    : "例如：报价, 咨询, 客服（逗号分隔）";
  const triggerKeywordsInput = el("input", {
    name: "triggerKeywords",
    className: "input",
    value: initialKeywords,
    placeholder: accountKwHint,
    maxLength: 1000,
  });
  const triggerKeywordsField = el(
    "div",
    { className: "drawer-field drawer-sub-field", hidden: !needsWords() },
    el("label", { text: "会话专属触发词（可选）" }),
    triggerKeywordsInput,
    el("span", { className: "drawer-field-note", text: "多个触发词用逗号或换行分隔，留空则沿用账号触发词。" }),
  );
  triggerModeSelect.addEventListener("change", () => {
    triggerKeywordsField.hidden = !needsWords();
    describeTrigger();
  });

  let groupRulesSection = null;
  const groupInputs = {};
  if (groupRules) {
    const ignoreAcknowledgements = el("input", {
      type: "checkbox", checked: groupRules.ignoreAcknowledgements, disabled: !groupRules.editable,
    });
    groupInputs.ignoreAcknowledgements = ignoreAcknowledgements;
    groupInputs.batchWindowMs = el("input", {
      id: "group-batch-window", className: "input", type: "number", min: 0, max: 60, step: 0.1,
      value: (groupRules.batchWindowMs ?? 10000) / 1000, disabled: !groupRules.editable,
    });
    groupRulesSection = el("div", { className: "drawer-group" },
      el("div", { className: "drawer-group-title", text: "群消息处理" }),
      el("div", { className: "drawer-field" },
        el("label", { htmlFor: "group-batch-window", text: "消息合并间隔（秒）" }),
        groupInputs.batchWindowMs,
        el("span", { className: "drawer-field-note", text: "默认 10 秒，0 表示立即处理。从首条触发消息计时，合并窗口内的补充；正在处理时追加到当前轮次。" }),
      ),
      !editingGroupRules ? el("span", { className: "drawer-field-note", text: "过滤规则由外部配置管理。" }) : null,
      el("div", { className: "drawer-field" },
        el("label", {}, ignoreAcknowledgements, " 忽略单独的「收到」「谢谢」等确认消息"),
      ),
      ...[
        ["mentionOnlySenderIds", "必须 @ 机器人的成员"],
        ["ignoredSenderIds", "忽略的成员"],
      ].map(([key, label]) => {
        const input = el("textarea", {
          id: `group-${key}`, className: "input textarea", rows: 2, disabled: !groupRules.editable,
          value: groupRules[key].join("\n"), placeholder: "填写成员 ID，每行一个",
        });
        groupInputs[key] = input;
        return el("div", { className: "drawer-field" }, el("label", { htmlFor: input.id, text: label }), input);
      }),
    );
  }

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
    const chosenTriggerMode = triggerModeSelect.value;
    const triggerMode = editingGroupRules ? ov.triggerMode || null : chosenTriggerMode || null;
    const triggerKeywords = triggerKeywordsInput.value.trim();
    const redPacket = redPacketSelect ? redPacketSelect.value : "";
    const change = {
      mode: modeSelect.value || null,
      model: modelInput.value.trim() || null,
      systemPrompt: promptInput.value.trim() || null,
      autoRun: replyMode === "inherit" ? null : replyMode !== "manual",
      autoSend: replyMode === "inherit" || replyMode === "manual" ? null : replyMode === "auto",
      triggerMode,
      ...(scoped ? { listStatus: membership.value || null } : {}),
      ...(ignored ? { ignoredSenderIds: ignored.value.trim() || null } : {}),
      triggerKeywords: needsWords() ? (editingGroupRules ? ov.triggerKeywords || null : triggerKeywords || null) : null,
      ...(supportsRedPackets ? {
        autoReceiveRedPackets: redPacket === "on" ? true : redPacket === "off" ? false : null,
      } : {}),
    };
    if (editingGroupRules) {
      const groupTriggerRules = {};
      if (chosenTriggerMode !== initialTriggerMode || chosenTriggerMode === "keyword" && triggerKeywords !== initialKeywords) {
        groupTriggerRules.triggerMode = chosenTriggerMode;
        groupTriggerRules.triggerKeywords = chosenTriggerMode === "keyword" ? triggerKeywords : "";
      }
      const values = {
        batchWindowMs: Math.round(Number(groupInputs.batchWindowMs.value) * 1000),
        ignoreAcknowledgements: groupInputs.ignoreAcknowledgements.checked,
        mentionOnlySenderIds: groupInputs.mentionOnlySenderIds.value.trim(),
        ignoredSenderIds: groupInputs.ignoredSenderIds.value.trim(),
      };
      for (const [key, value] of Object.entries(values)) {
        const saved = groupRules[key];
        if (value !== (Array.isArray(saved) ? saved.join("\n") : saved)) groupTriggerRules[key] = value;
      }
      if (Object.keys(groupTriggerRules).length) change.groupTriggerRules = groupTriggerRules;
    }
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
        el("label", { text: isGroup ? "群聊触发方式" : "私聊触发方式" }),
        triggerModeSelect,
        scoped ? triggerHint : null,
        editingGroupRules ? el("span", {
          className: "drawer-field-note",
          text: "优先级：会话配置 > 账号配置 > 全局配置。选择全部消息后无需 @；下方本群消息过滤仍生效。",
        }) : null,
        !groupRules && isGroup && eff.groupHasMentionOnlySenders
          ? el("span", { className: "drawer-field-note", text: "群里指定的发送人仍需 @ 机器人才能发起新任务。" })
          : null,
      ),
      triggerKeywordsField,
      ignored ? el("div", { className: "drawer-field" },
        el("label", { text: "本群忽略的人" }), ignored,
        el("span", { className: "drawer-field-note", text: "这些成员即使 @ 机器人或使用召唤词也不会触发回复。仅对本群生效。" }),
      ) : null,
      scoped ? el("div", { className: "drawer-field" },
        el("label", { text: "会话名单" }), membership,
      ) : null,
    ),
    redPacketSelect ? el("div", { className: "drawer-group" },
      el("div", { className: "drawer-group-title", text: "附加功能" }),
      el("div", { className: "drawer-field" }, el("label", { text: "自动领取红包" }), redPacketSelect),
    ) : null,
    ...(groupRulesSection ? [groupRulesSection] : []),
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
