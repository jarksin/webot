import {
  aiStateMeta,
  channelBadge,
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
  onSave,
  onTest,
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

  const { scoped, overrides = {}, effective = {}, globalDefaults = {}, trial = {}, modes = [] } = state;
  const effState = !effective.autoRun ? "manual" : effective.autoSend ? "auto" : "draft";
  const badge = channelBadge(account);

  // Local mutable form state inside this render
  let replyMode = overrides.autoRun === false
    ? "manual"
    : overrides.autoRun === true && overrides.autoSend === true
      ? "auto"
      : overrides.autoRun === true && overrides.autoSend === false
        ? "draft"
        : effState;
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
    placeholder: "定义该账号的 AI 客服角色、语气、业务知识和回复边界。留空将使用默认人设。",
  });

  const feedbackEl = el("div", { className: "settings-feedback" });
  const backendDetailEl = el("div", { className: "backend-detail" });
  const replyCardsWrap = el("div", { className: "choice-grid three" });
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
        desc: "暂停 AI 自动响应，所有消息由客服人员在界面手动处理",
      },
    ];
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
    const used = Number(trial.used || 0);
    const limit = Number(trial.limit || 0);
    const remaining = Number(trial.remaining || 0);
    const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
    const exhausted = Boolean(trial.exhausted);
    const low = !exhausted && limit > 0 && remaining <= Math.max(5, Math.ceil(limit * 0.2));
    const tone = exhausted ? "danger" : low ? "warn" : "ok";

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
          el("strong", { text: "Antigravity 基础模型免费试用" }),
          el("span", { className: `pill ${exhausted ? "red" : low ? "amber" : "blue"}`, text: trial.model || "基础模型" }),
        ),
        el(
          "div",
          { className: "trial-numbers" },
          el("strong", { text: exhausted ? "试用额度已用尽" : `剩余 ${remaining} 次` }),
          el("span", { text: `已用 ${used} / ${limit}` }),
        ),
      ),
      el(
        "div",
        { className: "trial-bar" },
        el("div", { className: "trial-bar-fill", style: { width: `${percent}%` } }),
      ),
      el(
        "div",
        { className: "trial-foot" },
        el("p", {
          text: exhausted
            ? (trial.rechargeHint || "免费试用额度已用尽，请配置您自己的 API Key 或充值扩容后继续使用。")
            : "默认使用平台 Antigravity 基础模型免费体验 AI 客服；达到额度上限后可无缝切换自有 API Key 或充值扩容。",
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
            el("span", { text: "配置自有 API Key" }),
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
              el("span", { text: "充值扩容" }),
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

  const submitSave = async (event) => {
    event?.preventDefault();
    const change = {
      mode: selectedMode,
      autoRun: replyMode !== "manual",
      autoSend: replyMode === "auto",
      model: modelInput.value.trim() || null,
      systemPrompt: promptInput.value.trim() || null,
    };
    if (selectedMode === "openai-compatible") {
      change.llmBaseUrl = baseUrlInput.value.trim() || null;
      if (apiKeyInput.value.trim()) change.llmApiKey = apiKeyInput.value.trim();
      if (clearApiKey) change.clearLlmApiKey = true;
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
        el("h1", { text: "AI 自动客服配置" }),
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
        el("p", { text: "控制收到新消息时是否自动调用 AI 以及是否直接发出回复；单个会话可在右侧详情面板单独覆盖。" }),
      ),
      replyCardsWrap,
    ),
    el(
      "section",
      { className: "settings-section" },
      el(
        "div",
        { className: "settings-section-head" },
        el("h2", { text: "2. AI 后端与模型" }),
        el("p", {
          text: scoped
            ? "默认提供 Antigravity 基础模型免费试用；额度用尽后可随时填写自有 API Key 或充值扩容。"
            : "为当前账号选择独立的 AI 驱动引擎，支持本机 Codex、Antigravity CLI 或任意 OpenAI 兼容 API Key。",
        }),
      ),
      backendCardsWrap,
      backendDetailEl,
    ),
    el(
      "section",
      { className: "settings-section" },
      el(
        "div",
        { className: "settings-section-head" },
        el("h2", { text: "3. 客服人设与回复指令" }),
        el("p", { text: "编写角色设定、常见问答规范或转人工条件，AI 回复时会优先遵循。" }),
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
    ),
  );

  container.replaceChildren(el("div", { className: "settings-scroll" }, form));
}
