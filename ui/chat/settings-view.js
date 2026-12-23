import {
  aiStateMeta,
  channelBadge,
  portalTriggerSelect,
  portalTriggers,
  el,
  icon,
  MODE_META,
  PROMPT_TEMPLATES,
  PROVIDER_PRESETS,
} from "./utils.js";

export function renderAccountSettingsView(container, {
  account,
  state,
  saving,
  testing,
  testResult,
  kbBusy,
  onSave,
  onTest,
  onSaveKbNote,
  onDeleteKbNote,
  onLoadKbNote,
  onBack,
  onOpenDefaults,
  onRefreshIcons,
}) {
  if (!account) {
    container.replaceChildren(
      el(
        "div",
        { className: "pane-empty" },
        el("div", { className: "pane-empty-icon" }, icon("bot")),
        el("h2", { text: "请先选择账号实例" }),
        el("p", { text: "选择左侧已登录的微信 / 企微或 Telegram 实例后，即可配置专属 AI 自动客服。" }),
      ),
    );
    return;
  }

  if (!state) {
    container.replaceChildren(
      el(
        "div",
        { className: "pane-empty" },
        el("p", { text: "正在加载 AI 客服配置…" }),
      ),
    );
    return;
  }

  const {
    scoped,
    overrides = {},
    effective = {},
    globalDefaults = {},
    trial = {},
    rules = null,
    knowledge = null,
    agentPolicy = "",
    modes = [],
  } = state;
  const effState = !effective.autoRun ? "manual" : effective.autoSend ? "auto" : "draft";
  const badge = channelBadge(account);

  // Local mutable form state inside this render
  let replyMode = overrides.autoRun === false
    ? "manual"
    : overrides.autoRun === true && overrides.autoSend === true
      ? "auto"
      : overrides.autoRun === true && overrides.autoSend === false
        ? "draft"
        : scoped && overrides.autoRun == null && overrides.autoSend == null ? "inherit" : effState;
  let selectedMode = overrides.mode || effective.mode || modes[0] || "antigravity";
  if (!modes.includes(selectedMode) && modes.length) selectedMode = modes[0];
  let clearApiKey = false;
  let showKey = false;

  const baseUrlInput = el("input", {
    className: "input",
    type: "url",
    value: overrides.llmBaseUrl || "",
    placeholder: globalDefaults.llmBaseUrl || "https://api.openai.com/v1",
  });
  const apiKeyInput = el("input", {
    className: "input",
    type: "password",
    value: "",
    autocomplete: "new-password",
    placeholder: overrides.llmApiKeyConfigured
      ? `已配置自有 Key（${overrides.llmApiKeyMask}），留空保持不变`
      : globalDefaults.llmApiKeyConfigured && !scoped
        ? "留空继承 Webot 全局 API Key，或填写独立 Key"
        : "请输入您的 API Key",
  });
  const modelInput = el("input", {
    className: "input",
    value: overrides.model || "",
    placeholder: selectedMode === "openai-compatible"
      ? (globalDefaults.llmModel || "例如 gpt-4o-mini / deepseek-chat")
      : selectedMode === "antigravity"
        ? (trial.model || globalDefaults.agyModel || "默认基础模型")
        : "留空继承默认模型",
  });
  const promptInput = el("textarea", {
    className: "input textarea",
    rows: 5,
    value: overrides.systemPrompt || "",
    maxLength: 12000,
    placeholder: scoped ? globalDefaults.systemPrompt || "留空继承 Webot 的 AGENTS.md" : "定义该账号的 AI 客服角色、语气、业务知识和回复边界。留空将使用默认人设。",
  });

  const feedbackEl = el("div", { className: "settings-feedback" });
  const backendDetailEl = el("div", { className: "backend-detail" });
  const replyCardsWrap = el("div", { className: scoped ? "choice-grid four" : "choice-grid three" });
  const backendCardsWrap = el("div", { className: "backend-grid" });

  function buildReplyCards() {
    const items = [
      {
        id: "auto",
        iconName: "zap",
        title: "AI 自动回复",
        desc: "收到客户消息后自动生成回复并直接发出，适合 7×24 无人值守客服",
      },
      {
        id: "draft",
        iconName: "file-edit",
        title: "AI 草稿审核",
        desc: "AI 预先生成建议回复并浮现在输入框上方，人工一键确认或修改发送",
      },
      {
        id: "manual",
        iconName: "user-check",
        title: "仅人工回复",
        desc: "普通消息由人工处理，召唤词触发 AI 草稿，确认后发送",
      },
    ];
    if (scoped) {
      const mode = !globalDefaults.autoRun ? "manual" : globalDefaults.autoSend ? "auto" : "draft";
      items.unshift({ id: "inherit", title: "跟随全局配置", iconName: "settings", desc: aiStateMeta(mode).label });
    }
    replyCardsWrap.replaceChildren(
      ...items.map((item) =>
        el(
          "button",
          {
            type: "button",
            className: `choice-card${replyMode === item.id ? " is-selected" : ""}`,
            onClick: () => {
              replyMode = item.id;
              buildReplyCards();
              onRefreshIcons?.();
            },
          },
          el(
            "div",
            { className: "choice-card-head" },
            el("span", { className: "choice-ico" }, icon(item.iconName)),
            el("strong", { text: item.title }),
            el("span", { className: "choice-check" }, replyMode === item.id ? icon("check") : null),
          ),
          el("p", { text: item.desc }),
        ),
      ),
    );
  }

  function buildTrialBanner() {
    const exhausted = Boolean(trial.exhausted);
    const tone = exhausted ? "danger" : "ok";

    return el(
      "div",
      { className: `trial-card tone-${tone}` },
      el(
        "div",
        { className: "trial-top" },
        el(
          "div",
          { className: "trial-title" },
          icon("sparkles"),
          el("strong", { text: "内置 AI 客服引擎 · 免费试用" }),
          el("span", { className: `pill ${exhausted ? "red" : "blue"}`, text: exhausted ? "免费次数已用完" : "开箱可用" }),
        ),
      ),
      el(
        "div",
        { className: "trial-foot" },
        el("p", {
          text: exhausted
            ? trial.rechargeHint
            : "免费试用即可体验智能回复、多模式触发与个性化知识库；随时可切换自有 API Key 接入 GPT / Claude / DeepSeek / Gemini 等各类高级模型。",
        }),
        el(
          "div",
          { className: "trial-actions" },
          el(
            "button",
            {
              type: "button",
              className: "btn btn-secondary btn-sm",
              onClick: () => {
                selectedMode = "openai-compatible";
                buildBackendCards();
                buildBackendDetail();
                onRefreshIcons?.();
              },
            },
            icon("key-round"),
            el("span", { text: "接入自有高级模型 Key" }),
          ),
          trial.rechargeUrl
            ? el(
              "a",
              {
                className: "btn btn-primary btn-sm",
                href: trial.rechargeUrl,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              icon("credit-card"),
              el("span", { text: "升级方案" }),
            )
            : null,
        ),
      ),
    );
  }

  function buildBackendDetail() {
    backendDetailEl.replaceChildren();
    if (selectedMode === "antigravity") {
      if (scoped || trial.active) {
        backendDetailEl.append(buildTrialBanner());
      } else {
        backendDetailEl.append(
          el(
            "div",
            { className: "info-callout" },
            icon("terminal"),
            el(
              "div",
              {},
              el("strong", { text: "本机 Antigravity CLI" }),
              el("p", { text: "调用本机已登录的 headless agy 进程；对外客户会话默认运行在 strict 沙箱权限下，安全隔离工作区外访问。" }),
            ),
          ),
          el(
            "div",
            { className: "form-row" },
            el("label", { text: "指定模型（可选）" }),
            modelInput,
          ),
        );
      }
      return;
    }

    if (selectedMode === "openai-compatible") {
      modelInput.placeholder = globalDefaults.llmModel || "例如 gpt-4o-mini / deepseek-chat / qwen-plus";
      const keyToggleBtn = el(
        "button",
        {
          type: "button",
          className: "btn btn-ghost btn-sm",
          onClick: () => {
            showKey = !showKey;
            apiKeyInput.type = showKey ? "text" : "password";
            keyToggleBtn.textContent = showKey ? "隐藏" : "显示";
          },
          text: "显示",
        },
      );
      const clearBtn = overrides.llmApiKeyConfigured
        ? el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost btn-sm danger-text",
            onClick: () => {
              clearApiKey = !clearApiKey;
              clearBtn.textContent = clearApiKey ? "撤销清除" : "清除账号 Key";
              apiKeyInput.placeholder = clearApiKey
                ? "保存后将清除当前账号独立 API Key"
                : `已配置自有 Key（${overrides.llmApiKeyMask}），留空保持不变`;
            },
            text: "清除账号 Key",
          },
        )
        : null;

      backendDetailEl.append(
        el(
          "div",
          { className: "preset-strip" },
          el("span", { className: "preset-label", text: "快速填入厂商预设：" }),
          ...PROVIDER_PRESETS.map((preset) =>
            el("button", {
              type: "button",
              className: "chip-btn",
              text: preset.name,
              onClick: () => {
                baseUrlInput.value = preset.baseUrl;
                if (!modelInput.value.trim()) modelInput.value = preset.model;
                apiKeyInput.focus();
              },
            }),
          ),
        ),
        el(
          "div",
          { className: "form-grid two" },
          el("div", { className: "form-row" }, el("label", { text: "API Base URL" }), baseUrlInput),
          el("div", { className: "form-row" }, el("label", { text: "模型名称" }), modelInput),
        ),
        el(
          "div",
          { className: "form-row" },
          el(
            "div",
            { className: "label-row" },
            el("label", { text: "API Key" }),
            el(
              "span",
              { className: "key-status" },
              overrides.llmApiKeyConfigured
                ? `当前已保存独立 Key（${overrides.llmApiKeyMask}）`
                : effective.llmApiKeySource === "global" && !scoped
                  ? "当前继承全局 API Key"
                  : "尚未配置 Key",
            ),
          ),
          el("div", { className: "input-group" }, apiKeyInput, keyToggleBtn, clearBtn),
          el("p", { className: "field-hint", text: "API Key 仅保存在服务端运行库，不会回传明文至浏览器。" }),
        ),
      );
      return;
    }

    if (selectedMode === "codex") {
      modelInput.placeholder = "留空使用 Codex 默认模型";
      backendDetailEl.append(
        el(
          "div",
          { className: "info-callout" },
          icon("cpu"),
          el(
            "div",
            {},
            el("strong", { text: "本机 Codex CLI" }),
            el("p", { text: "复用 Webot 持久会话、工具调用与知识库能力；可在「聊天设置」中配置全局 Codex 路径、工作目录与默认模型。" }),
          ),
        ),
        el("div", { className: "form-row" }, el("label", { text: "此账号覆盖模型（可选）" }), modelInput),
      );
      return;
    }

    backendDetailEl.append(
      el(
        "div",
        { className: "info-callout" },
        icon("globe"),
        el(
          "div",
          {},
          el("strong", { text: MODE_META[selectedMode]?.label || selectedMode }),
          el("p", { text: MODE_META[selectedMode]?.desc || "" }),
        ),
      ),
    );
  }

  function buildBackendCards() {
    backendCardsWrap.replaceChildren(
      ...modes.map((mode) => {
        const meta = MODE_META[mode] || { label: mode, portalLabel: mode, desc: "", badge: "" };
        const selected = selectedMode === mode;
        return el(
          "button",
          {
            type: "button",
            className: `backend-card${selected ? " is-selected" : ""}`,
            onClick: () => {
              selectedMode = mode;
              buildBackendCards();
              buildBackendDetail();
              onRefreshIcons?.();
            },
          },
          el(
            "div",
            { className: "backend-card-top" },
            el("strong", { text: scoped ? meta.portalLabel : meta.label }),
            meta.badge ? el("span", { className: `mini-pill ${selected ? "blue" : "muted"}`, text: meta.badge }) : null,
          ),
          el("p", { text: meta.desc }),
        );
      }),
    );
  }

  buildReplyCards();
  buildBackendCards();
  buildBackendDetail();

  // Trigger & filtering rules inputs (account-scoped)
  const makeSwitch = (label, desc, checked) => {
    const input = el("input", { type: "checkbox", checked });
    const row = el(
      "label",
      { className: "rule-switch-row" },
      el("span", { className: "rule-switch-copy" }, el("strong", { text: label }), el("small", { text: desc })),
      el("span", { className: "rule-switch" }, input, el("i")),
    );
    return { input, row };
  };
  const inherited = portalTriggers[globalDefaults.triggerMode]?.[0] || "原准入规则";
  const trigger = portalTriggerSelect(overrides.triggerMode, `跟随全局配置（${inherited}）`);
  const triggerHint = el("p", { className: "settings-note" });
  const serviceScope = el("select", { name: "serviceScope", className: "input" },
    el("option", { value: "inherit", text: globalDefaults.serviceGroupCount
      ? `跟随全局配置（${globalDefaults.serviceGroupCount} 个客服群）` : "跟随全局配置（全部群聊）" }),
    el("option", { value: "all", text: "全部群聊" }),
    el("option", { value: "selected", text: "指定客服群" }),
  );
  serviceScope.value = overrides.serviceChatIds?.length ? "selected" : overrides.serviceChatIds ? "all" : "inherit";
  const serviceIds = el("textarea", {
    name: "serviceChatIds", className: "input textarea", rows: 3,
    value: (overrides.serviceChatIds || []).join("\n"), placeholder: "每行一个客服群 ID",
  });
  const serviceRow = el("div", { className: "form-row" },
    el("label", { text: "客服群范围" }), serviceScope, serviceIds,
    el("small", { text: "客服群名单独立于白名单。未选中的群仍需 @ 或召唤词。" }),
  );
  function describeTrigger() {
    const mode = trigger.value || globalDefaults.triggerMode;
    const selected = portalTriggers[mode];
    serviceRow.hidden = mode !== "all";
    serviceIds.hidden = serviceScope.value !== "selected";
    serviceIds.required = !serviceRow.hidden && !serviceIds.hidden;
    triggerHint.textContent = (selected?.[1] || "保留当前账号的准入设置。") + " 黑名单始终拦截。";
  }
  trigger.addEventListener("change", describeTrigger);
  serviceScope.addEventListener("change", describeTrigger);
  describeTrigger();
  const ruleIgnoreAllowlist = makeSwitch(
    "跳过私聊和群聊白名单",
    "消息可从白名单外进入触发判断，黑名单仍生效。",
    rules ? Boolean(rules.ignoreAllowlist) : true,
  );
  const ruleGroupMention = makeSwitch(
    "允许白名单外的群 @ 机器人",
    "未屏蔽的群可以通过 @ 机器人进入触发判断。",
    rules ? Boolean(rules.groupMentionAnywhere) : true,
  );
  const ruleKeywordOnly = makeSwitch(
    "账号默认仅触发词",
    "开启后默认要求触发词。关闭时，准入的私聊默认接收普通消息，群聊默认需要 @ 或触发词。",
    rules ? Boolean(rules.keywordOnly) : false,
  );
  const ruleAllowlistOnly = makeSwitch(
    "白名单外的私聊不可用机器人称呼唤起",
    "启用白名单时，白名单外的私聊无法通过称呼或触发指令进入处理。",
    rules ? Boolean(rules.allowlistOnly) : false,
  );
  const ruleAutoFriends = makeSwitch(
    "自动通过好友申请",
    "收到新好友验证时自动通过并发送自然欢迎语",
    rules ? Boolean(rules.autoAcceptFriends) : false,
  );
  const showRedPacketRule = rules?.supportsRedPackets === true;
  const ruleAutoRedPackets = showRedPacketRule
    ? makeSwitch(
      "自动抢红包",
      "自动领取私聊和群聊红包。会话单独设置优先，开启自动回复后可自动致谢。",
      Boolean(rules.autoReceiveRedPackets),
    )
    : null;
  const triggersInput = el("input", {
    className: "input",
    value: ((scoped ? overrides.triggerKeywords : rules?.triggerKeywords) || []).join(", "),
    placeholder: scoped ? `沿用：${(globalDefaults.triggerKeywords || rules?.triggerKeywords || []).join(", ")}` : "例如：客服, 咨询, 报价, webot（逗号分隔）",
  });
  const botNamesInput = el("input", {
    className: "input",
    value: (rules?.botNames || []).join(", "),
    placeholder: "例如：小助手, 售后客服（群内称呼触发）",
  });
  const allowedSendersInput = el("textarea", {
    className: "input textarea",
    rows: 2,
    value: (rules?.allowedSenderIds || []).join("\n"),
    placeholder: "每行一个 wxid",
  });
  const allowedGroupsInput = el("textarea", {
    className: "input textarea",
    rows: 2,
    value: (rules?.allowedChatIds || []).join("\n"),
    placeholder: "每行一个群聊 ID（@chatroom）",
  });
  const blockedSendersInput = el("textarea", {
    className: "input textarea",
    rows: 2,
    value: (rules?.blockedSenderIds || []).join("\n"),
    placeholder: "屏蔽用户 wxid，每行一个",
  });
  const blockedGroupsInput = el("textarea", {
    className: "input textarea",
    rows: 2,
    value: (rules?.blockedChatIds || []).join("\n"),
    placeholder: "屏蔽群聊 ID，每行一个",
  });
  const agentPolicyInput = el("textarea", {
    className: "input textarea",
    rows: 4,
    value: agentPolicy || "",
    maxLength: 64000,
    placeholder: "可选：为当前实例编写专属 AGENTS.md 业务规范（例如：销售报价口径、研发排查流程、转人工规则）。留空则使用默认策略。",
  });
  const kbEnabledSwitch = makeSwitch(
    "启用当前实例个性化知识库",
    "AI 生成回复前自动检索下方文档，精准回答价格、产品参数与售后政策",
    knowledge ? Boolean(knowledge.enabled) : true,
  );
  const kbTitleInput = el("input", {
    className: "input",
    placeholder: "文档标题，例如：产品套餐与报价说明",
  });
  const kbContentInput = el("textarea", {
    className: "input textarea",
    rows: 4,
    placeholder: "填写 Markdown 或纯文本业务资料、常见 FAQ、话术规范…",
  });
  let editingKbFile = "";
  const kbEditorWrap = el("div", { className: "kb-inline-editor", hidden: true });
  const kbSaveBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn-primary btn-sm",
      disabled: Boolean(kbBusy),
      onClick: async () => {
        if (!kbContentInput.value.trim()) {
          feedbackEl.className = "settings-feedback is-error";
          feedbackEl.textContent = "请填写知识库文档内容";
          return;
        }
        feedbackEl.textContent = "";
        await onSaveKbNote?.({
          file: editingKbFile,
          title: kbTitleInput.value.trim(),
          content: kbContentInput.value.trim(),
        });
      },
    },
    icon("save"),
    el("span", { text: kbBusy ? "保存中…" : "保存知识文档" }),
  );
  const kbCancelBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn-ghost btn-sm",
      onClick: () => {
        editingKbFile = "";
        kbTitleInput.value = "";
        kbContentInput.value = "";
        kbEditorWrap.hidden = true;
      },
      text: "取消",
    },
  );
  kbEditorWrap.append(
    el("div", { className: "form-row" }, el("label", { text: "知识标题" }), kbTitleInput),
    el("div", { className: "form-row" }, el("label", { text: "知识正文（支持 Markdown）" }), kbContentInput),
    el("div", { className: "kb-editor-actions" }, kbCancelBtn, kbSaveBtn),
  );

  const kbNotesList = el(
    "div",
    { className: "kb-notes-list" },
    ...(knowledge?.notes?.length
      ? knowledge.notes.map((note) =>
        el(
          "div",
          { className: "kb-note-row" },
          el(
            "div",
            { className: "kb-note-copy" },
            el("strong", { text: note.title || note.file }),
            el("small", { text: note.excerpt || note.file }),
          ),
          el(
            "div",
            { className: "kb-note-actions" },
            el(
              "button",
              {
                type: "button",
                className: "btn btn-ghost btn-xs",
                onClick: async () => {
                  const full = await onLoadKbNote?.(note.file);
                  editingKbFile = note.file;
                  kbTitleInput.value = full?.title || note.title || "";
                  kbContentInput.value = String(full?.content || "").replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "");
                  kbEditorWrap.hidden = false;
                  kbContentInput.focus();
                },
                text: "编辑",
              },
            ),
            el(
              "button",
              {
                type: "button",
                className: "btn btn-ghost btn-xs danger-text",
                onClick: async () => {
                  if (!window.confirm(`确定删除知识文档「${note.title || note.file}」吗？`)) return;
                  await onDeleteKbNote?.(note.file);
                },
                text: "删除",
              },
            ),
          ),
        ),
      )
      : [el("p", { className: "field-hint", text: "当前实例尚未添加知识文档，点击「新建知识条」即可录入专属 FAQ 或产品资料。" })]),
  );

  const submitSave = async (event) => {
    event?.preventDefault();
    const change = {
      mode: selectedMode,
      autoRun: replyMode === "inherit" ? null : replyMode !== "manual",
      autoSend: replyMode === "inherit" ? null : replyMode === "auto",
      model: modelInput.value.trim() || null,
      systemPrompt: promptInput.value.trim() || null,
    };
    if (selectedMode === "openai-compatible") {
      change.llmBaseUrl = baseUrlInput.value.trim() || null;
      if (apiKeyInput.value.trim()) change.llmApiKey = apiKeyInput.value.trim();
      if (clearApiKey) change.clearLlmApiKey = true;
    }
    if (rules) {
      if (scoped) {
        change.triggerMode = trigger.value || null;
        const ids = serviceIds.value.split(/[,，;；\n]+/).map((id) => id.trim()).filter(Boolean);
        if (serviceIds.required && !ids.length) {
          feedbackEl.className = "settings-feedback is-error";
          feedbackEl.textContent = "请至少填写一个客服群 ID。";
          return;
        }
        change.serviceChatIds = serviceScope.value === "inherit" ? null :
          serviceScope.value === "all" ? [] : ids.length ? ids : null;
        change.triggerKeywords = triggersInput.value.trim() || null;
      }
      change.rules = {
        ...(!scoped ? {
          ignoreAllowlist: ruleIgnoreAllowlist.input.checked,
          groupMentionAnywhere: ruleGroupMention.input.checked,
          keywordOnly: ruleKeywordOnly.input.checked,
          allowlistOnly: ruleAllowlistOnly.input.checked,
          triggerKeywords: triggersInput.value,
        } : {}),
        autoAcceptFriends: ruleAutoFriends.input.checked,
        ...(ruleAutoRedPackets ? { autoReceiveRedPackets: ruleAutoRedPackets.input.checked } : {}),
        botNames: botNamesInput.value,
        allowedSenderIds: allowedSendersInput.value,
        allowedChatIds: allowedGroupsInput.value,
        blockedSenderIds: blockedSendersInput.value,
        blockedChatIds: blockedGroupsInput.value,
      };
    }
    if (knowledge) {
      if (agentPolicyInput.value !== agentPolicy) change.agentPolicy = agentPolicyInput.value;
      if (kbEnabledSwitch.input.checked !== knowledge.enabled) change.kbEnabled = kbEnabledSwitch.input.checked;
    }
    feedbackEl.textContent = "";
    try {
      await onSave(change);
    } catch (error) {
      feedbackEl.className = "settings-feedback is-error";
      feedbackEl.textContent = error.message;
    }
  };

  const form = el(
    "form",
    { className: "settings-page", onSubmit: submitSave },
    el(
      "div",
      { className: "settings-header" },
      el(
        "div",
        { className: "settings-header-title" },
        onBack
          ? el(
            "button",
            { type: "button", className: "btn btn-ghost btn-sm mobile-only", onClick: () => onBack() },
            icon("arrow-left"),
            el("span", { text: "返回消息" }),
          )
          : null,
        el("h1", { text: "AI 设置" }),
        el(
          "div",
          { className: "settings-header-meta" },
          el("span", { className: "pill blue", text: `${badge.label} · ${account.name}` }),
          el("span", { className: `pill ${aiStateMeta(effState).tone}`, text: `当前生效：${aiStateMeta(effState).label}` }),
        ),
      ),
      el(
        "div",
        { className: "settings-header-actions" },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-secondary",
            disabled: testing || saving,
            onClick: () => onTest(),
          },
          icon("activity"),
          el("span", { text: testing ? "测试中…" : "测试连接" }),
        ),
        el(
          "button",
          { type: "submit", className: "btn btn-primary", disabled: saving },
          icon("save"),
          el("span", { text: saving ? "保存中…" : "保存配置" }),
        ),
      ),
    ),
    testResult
      ? el(
        "div",
        { className: `test-banner ${testResult.ok ? "is-ok" : "is-error"}` },
        icon(testResult.ok ? "check-circle-2" : "alert-circle"),
        el("span", { text: testResult.message }),
      )
      : null,
    feedbackEl,
    el(
      "section",
      { className: "settings-section" },
      el(
        "div",
        { className: "settings-section-head" },
        el("h2", { text: "1. 客服响应模式" }),
        el("p", { text: "选择当前账号的回复方式。单个聊天可在会话设置中单独调整。" }),
      ),
      replyCardsWrap,
      onOpenDefaults ? el("details", { className: "rules-advanced-fold" },
        el("summary", { text: "高级选项" }),
        el("div", { className: "rules-advanced-body kb-head-row" },
          el("span", { className: "settings-note", text: "为多个账号设置默认回复方式、触发规则和提示词。" }),
          el("button", { type: "button", className: "btn btn-secondary btn-sm", disabled: saving || testing,
            onClick: onOpenDefaults, text: "全局配置" }),
        ),
      ) : null,
    ),
    el(
      "section",
      { className: "settings-section" },
      el(
        "div",
        { className: "settings-section-head" },
        el("h2", { text: "2. AI 后端与高级模型" }),
        el("p", {
          text: scoped
            ? "支持免费试用开箱即用，也可随时切换自有 API Key 接入 GPT、Claude、DeepSeek、Gemini 等各类高级模型。"
            : "为当前账号选择独立的 AI 驱动引擎，支持本机 Codex、Antigravity CLI 或任意 OpenAI 兼容高级模型。",
        }),
      ),
      backendCardsWrap,
      backendDetailEl,
    ),
    rules
      ? el(
        "section",
        { className: "settings-section" },
        el(
          "div",
          { className: "settings-section-head" },
          el("h2", { text: "3. 触发规则" }),
          scoped ? null : el("p", { text: "白名单决定哪些消息进入触发判断。单个群的触发方式和成员过滤在群会话设置中配置。" }),
        ),
        scoped ? el("div", { className: "form-row" }, trigger, triggerHint, serviceRow) : el("div", { className: "rules-switch-grid" },
          ruleIgnoreAllowlist.row, ruleGroupMention.row, ruleAllowlistOnly.row, ruleKeywordOnly.row,
        ),
        el(
          "div",
          { className: "form-grid two" },
          el("div", { className: "form-row" }, el("label", { text: "召唤词（多个词用逗号分隔）" }), triggersInput),
          el("div", { className: "form-row" }, el("label", { text: "机器人称呼" }), botNamesInput),
        ),
        el(
          "details",
          { className: "rules-advanced-fold" },
          el("summary", { text: "白名单与黑名单" }),
          scoped ? el("p", { className: "settings-note", text: "账号名单和全局名单合并。黑名单优先，单个会话不能绕过。" +
            (globalDefaults.hasGlobalAllowlist ? " 已有全局白名单。" : "") +
            (globalDefaults.hasGlobalBlocklist ? " 已有全局黑名单。" : "") }) : null,
          el(
            "div",
            { className: "form-grid two rules-advanced-body" },
            el("div", { className: "form-row" }, el("label", { text: "私聊白名单 wxid" }), allowedSendersInput),
            el("div", { className: "form-row" }, el("label", { text: "群聊白名单 ID" }), allowedGroupsInput),
            el("div", { className: "form-row" }, el("label", { text: "屏蔽用户 wxid" }), blockedSendersInput),
            el("div", { className: "form-row" }, el("label", { text: "屏蔽群聊 ID" }), blockedGroupsInput),
          ),
        ),
      )
      : null,
    el(
      "section",
      { className: "settings-section" },
      el(
        "div",
        { className: "settings-section-head" },
        el("h2", { text: `${rules ? 4 : 3}. 客服人设与专属规则（AGENTS.md）` }),
        el("p", { text: "定义角色身份、话术语气与转人工规范，不同账号可独立配置（如销售顾问 / 售后支持）。" }),
      ),
      el(
        "div",
        { className: "preset-strip" },
        el("span", { className: "preset-label", text: "常用模板：" }),
        ...PROMPT_TEMPLATES.map((tpl) =>
          el("button", {
            type: "button",
            className: "chip-btn",
            text: tpl.name,
            onClick: () => {
              promptInput.value = tpl.prompt;
              promptInput.focus();
            },
          }),
        ),
        el("button", {
          type: "button",
          className: "chip-btn ghost",
          text: "清空",
          onClick: () => { promptInput.value = ""; },
        }),
      ),
      promptInput,
      scoped ? el("p", { className: "settings-note", text: "留空跟随全局提示词。" }) : null,
      !scoped ? el("p", {
        className: "settings-note",
        text: "模型通道协议提示词在全局「聊天设置 → 助手后端 → 模型通道提示词」中统一查看和编辑。账号人设、会话覆盖和 AGENTS.md 仍分别生效。",
      }) : null,
      knowledge
        ? el(
          "div",
          { className: "form-row" },
          el("label", { text: "账号专属业务策略（AGENTS.md，可选）" }),
          agentPolicyInput,
        )
        : null,
    ),
    knowledge
      ? el(
        "section",
        { className: "settings-section" },
        el(
          "div",
          { className: "settings-section-head kb-head-row" },
          el(
            "div",
            {},
            el("h2", { text: `${rules ? 5 : 4}. 个性化知识库` }),
            el("p", { text: "上传或录入该账号专属的产品资料、报价与常见问答，AI 自动检索精准回复，与其他账号完全隔离。" }),
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-secondary btn-sm",
              onClick: () => {
                editingKbFile = "";
                kbTitleInput.value = "";
                kbContentInput.value = "";
                kbEditorWrap.hidden = false;
                kbTitleInput.focus();
              },
            },
            icon("plus"),
            el("span", { text: "新建知识条" }),
          ),
        ),
        kbEnabledSwitch.row,
        kbEditorWrap,
        kbNotesList,
      )
      : null,
    rules ? el("section", { className: "settings-section" },
      el("div", { className: "settings-section-head" },
        el("h2", { text: "附加功能" }),
        el("p", { text: "单独设置，不影响 AI 消息触发规则。" }),
      ),
      el("div", { className: "rules-switch-grid" }, ruleAutoFriends.row, ruleAutoRedPackets?.row),
      scoped ? el("div", { className: "rule-switch-row" },
        el("span", { className: "rule-switch-copy" },
          el("strong", { text: "自动 @所有人机器人" }),
          el("small", { text: "由脚本执行，不调用 AI。暂未开放，可联系平台定制。" }),
        ),
        el("span", { className: "pill", text: "可定制" }),
      ) : null,
    ) : null,
  );

  // Refresh inherited values after editing defaults without replacing unsaved account edits.
  if (onOpenDefaults) {
    form.addEventListener("input", () => { form.dataset.edited = "1"; });
    form.addEventListener("click", (event) => {
      if (event.target.closest(".settings-section button") && !event.target.closest("details")) {
        form.dataset.edited = "1";
      }
    }, true);
  }
  container.replaceChildren(el("div", { className: "settings-scroll" }, form));
}
