import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { ASSISTANT_PROMPTS, assistantPrompts } from "../src/assistant-prompts.js";

const html = fs.readFileSync(
  new URL("../ui/admin.html", import.meta.url),
  "utf8",
);
const javascript = fs.readFileSync(
  new URL("../ui/admin.js", import.meta.url),
  "utf8",
);
const css = fs.readFileSync(
  new URL("../ui/admin.css", import.meta.url),
  "utf8",
);

test("account picker exposes scoped rename and copy controls with escaped names", () => {
  const source = javascript.slice(javascript.indexOf("function renderHeaderAccountSwitcher("),
    javascript.indexOf("function renderRuntimeIdentity("));
  const host = { dataset: {}, innerHTML: "", firstChild: null };
  const context = vm.createContext({
    document: { querySelector: () => host }, icons() {},
    activeChatAccountKey: "pad:fixture",
    status: { padSources: [{ id: "fixture", enabled: true, websocket: { connected: false } }] },
    chatAccounts: [{ key: "pad:fixture", name: 'A "quoted" <account>', transport: "pad", enabled: true, connected: true }],
    escapeHtml: (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  });
  vm.runInContext(`${source}; renderHeaderAccountSwitcher()`, context);
  assert.match(host.innerHTML, /微信 · 离线/);
  context.status.padSources[0].websocket.connected = true;
  vm.runInContext("renderHeaderAccountSwitcher()", context);
  assert.match(host.innerHTML, /微信 · 在线/);
  assert.match(host.innerHTML, /data-account-action="rename" data-account-key="pad:fixture"/);
  assert.match(host.innerHTML, /data-account-action="copy" data-account-name="A &quot;quoted&quot; &lt;account&gt;"/);
  assert.match(host.innerHTML, /aria-label="修改账号名称"/);
  assert.match(host.innerHTML, /aria-label="复制账号名称"/);
  assert.match(html, /id="account-name-input"[^>]*required maxlength="100"/);
  assert.match(javascript, /webot:refresh-accounts/);
});

test("channel prompt editors show effective defaults and save edits including explicit empty values", () => {
  const fields = new Map();
  const settings = { assistant: { prompts: { delivery: "" } } };
  const context = vm.createContext({
    ASSISTANT_PROMPTS, assistantPrompts, settings, status: {},
    settingsFoldOpen: new Set(), agentDocument: null, agentDirty: false,
    escapeHtml: String, codexConfigFile: () => "", toggle: () => "",
    field(_label, id, value) { fields.set(`#${id}`, { value: value ?? "" }); return ""; },
    document: { querySelector: (id) => fields.get(id) || { value: "", checked: false } },
    codexHomeFromConfigFile: () => "",
  });
  const render = javascript.slice(javascript.indexOf("function assistantMarkup("), javascript.indexOf("function knowledgeSettingsMarkup("));
  vm.runInContext(`${render}; assistantMarkup()`, context);
  for (const [key, spec] of Object.entries(ASSISTANT_PROMPTS)) {
    assert.equal(fields.get(`#assistant-protocol-${key}`).value, key === "delivery" ? "" : spec.default);
  }
  fields.get("#assistant-protocol-requester").value = "Configured identity policy";
  const save = javascript.slice(javascript.indexOf("function readAssistantForm("), javascript.indexOf("function readKnowledgeForm("));
  vm.runInContext(`${save}; readAssistantForm()`, context);
  assert.equal(settings.assistant.prompts.requester, "Configured identity policy");
  assert.equal(settings.assistant.prompts.delivery, "");
});

test("case detail distinguishes next model from past model and gates Clear while running", () => {
  const source = javascript.slice(javascript.indexOf("function renderCaseDetail("), javascript.indexOf("function renderCases("));
  const render = vm.runInNewContext(`${source}; renderCaseDetail`, {
    escapeHtml: (value) => String(value || ""), countText: String,
    costText: () => "0", panelOpen: () => false, badge: () => "", time: String,
  });
  const item = { case_id: "case", workerSession: { model: "company-gpt-6.1-sol" },
    nextRuntime: { model: "gpt-6.1-sol", modelSource: "session" } };
  const idle = render(item);
  assert.match(idle, /下次使用模型 · 会话覆盖<\/span>\s*<strong>gpt-6\.1-sol<\/strong>/);
  assert.match(idle, /上次运行模型<\/span>\s*<strong>company-gpt-6\.1-sol<\/strong>/);
  assert.match(idle, /data-action="clear-case"[^>]*><i/);
  const running = render({ ...item, workerSession: { ...item.workerSession, status: "running" } });
  assert.match(running, /data-action="clear-case"[^>]*disabled title="请先停止 Worker"/);
  const waiting = render({ ...item, status: "waiting", scheduledRunAt: 120_000 });
  assert.match(waiting, /自动运行：120000/);
  assert.match(waiting, /data-action="run-case"[^>]*>[\s\S]*?立即运行/);
  assert.match(waiting, /data-action="discard-case"/);
  const pending = render({ ...item, status: "new", workerSession: { status: "stopped" } });
  assert.match(pending, /data-action="discard-case"/);
  assert.notEqual(pending.match(/data-run-state="([^"]+)"/)[1], idle.match(/data-run-state="([^"]+)"/)[1]);
  assert.doesNotMatch(idle, /data-action="discard-case"/);
  assert.doesNotMatch(running, /data-action="discard-case"/);
});

test("Codex config file setting round-trips through the existing home setting", () => {
  const source = javascript.slice(javascript.indexOf("function codexConfigFile("), javascript.indexOf("function readAssistantForm("));
  const helpers = vm.runInNewContext(`${source}; ({codexConfigFile, codexHomeFromConfigFile})`);
  for (const home of ["/tmp/bot home", "/", "C:/bot", "C:/"]) {
    assert.equal(helpers.codexHomeFromConfigFile(helpers.codexConfigFile(home)), home);
  }
  assert.equal(helpers.codexHomeFromConfigFile(""), "");
  assert.throws(() => helpers.codexHomeFromConfigFile("config.toml"), /config.toml/);
  assert.throws(() => helpers.codexHomeFromConfigFile("/tmp/auth.json"), /config.toml/);
  assert.match(javascript, /assistant-codex-config-file/);
  assert.match(javascript, /escapeHtml\(codex\.configFile/);
});

test("connection detection preserves settings edits made while the request is in flight", async () => {
  const source = javascript.slice(javascript.indexOf('} else if (action === "test-source") {') + '} else if (action === "test-source") {'.length,
    javascript.indexOf('} else if (action === "directory-search") {'));
  let release;
  const settings = { pad: { sources: [{ id: "fixture", wsUrl: "wss://saved.invalid/ws/bot" }] } };
  const context = vm.createContext({ settings, selectedSource: 0, dirty: false,
    accountSources: () => settings.pad.sources, isTelegram: () => false,
    event: { target: { closest: () => ({ querySelector: () => ({}) }) } },
    refreshConnections() {}, showNotice() {}, status: {},
    load() { assert.fail("probe must not reload saved settings over local edits"); },
    api: async route => route.endsWith("/test") ? new Promise(resolve => { release = resolve; }) : { ok: true },
  });
  const operation = vm.runInContext(`(async () => {${source}})()`, context);
  settings.pad.sources[0].wsUrl = "wss://edited.invalid/ws/bot";
  context.dirty = true;
  release({ source: { ready: true } });
  await operation;
  assert.equal(settings.pad.sources[0].wsUrl, "wss://edited.invalid/ws/bot");
  assert.equal(context.dirty, true);
});

test("global Discard shows pending count and requires paused workers", () => {
  assert.match(html, /id="discard-worker-queue" data-action="discard-queue"/);
  const source = javascript.slice(javascript.indexOf("function renderHeaderControls("), javascript.indexOf("function render()"));
  const elements = new Map();
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, { classList: { toggle() {} } });
    return elements.get(selector);
  };
  const context = vm.createContext({ settings: {}, workers: { paused: false, autoReply: false, discardable: 2 }, document: { querySelector: get } });
  vm.runInContext(`${source}; renderHeaderControls()`, context);
  assert.equal(get("#auto-reply-toggle").checked, false);
  assert.equal(get("#worker-toggle").checked, true);
  assert.equal(get("#discard-worker-queue").textContent, "Discard (2)");
  assert.equal(get("#discard-worker-queue").disabled, true);
  context.workers.paused = true;
  vm.runInContext("renderHeaderControls()", context);
  assert.equal(get("#discard-worker-queue").disabled, false);
  context.workers.discardable = 0;
  vm.runInContext("renderHeaderControls()", context);
  assert.equal(get("#discard-worker-queue").disabled, true);
});

function adminRequest(status, body) {
  const source = javascript.slice(
    javascript.indexOf("async function api("),
    javascript.indexOf("function sourceStatus("),
  );
  return vm.runInNewContext(`${source}; api`, {
    fetch: async () => new Response(JSON.stringify(body), { status }),
  });
}

function caseRefreshContext(api, focused = false) {
  const source = javascript.slice(
    javascript.indexOf("function caseSessionSelectFocused("),
    javascript.indexOf("async function reloadForRuntimeRevisionChange("),
  );
  const context = vm.createContext({
    api, caseSelectionRequest: 0, caseSelectionLoading: 0,
    selectedCase: { case_id: "old" }, cases: [], caseTotal: 0,
    caseHasMore: false, workers: {}, casePage: 0, casePageSize: 50,
    caseHistoryExpanded: new Map(), caseListResizing: false, casePointerSelecting: false, renders: 0, patches: 0,
    caseRootId: (item) => item?.case_id,
    caseSessionSummary: (item, id) => item.caseSessionOptions?.find((option) => option.targetCaseId === id) || null,
    captureCaseViewState() {},
    document: { activeElement: { matches: () => focused } },
  });
  vm.runInContext(`${source}; function render() { renders++; } function patchCasePanels() { patches++; }`, context);
  return context;
}

test("polling does not replace an open session dropdown", async () => {
  const context = caseRefreshContext(async () => ({ cases: [] }), true);
  await vm.runInContext("refreshCases()", context);
  assert.equal(context.renders, 0);
});

test("polling preserves dragging and selected case text, then resumes after the selection is cleared", async () => {
  let calls = 0;
  const context = caseRefreshContext(async () => { calls++; return { cases: [] }; });
  context.casePointerSelecting = true;
  await vm.runInContext("refreshCases()", context);
  assert.equal(calls, 0);
  context.casePointerSelecting = false;
  const textNode = { parentElement: { closest: (selector) => selector === ".case-workspace" } };
  context.document.getSelection = () => ({ isCollapsed: false, anchorNode: textNode, focusNode: textNode });
  await vm.runInContext("refreshCases()", context);
  assert.equal(calls, 0);
  context.document.getSelection = () => ({ isCollapsed: true });
  await vm.runInContext("refreshCases()", context);
  assert.equal(calls, 1);
  assert.equal(context.renders, 1);
});

test("a selection created during an in-flight poll prevents its redraw", async () => {
  let resolveList;
  const context = caseRefreshContext(() => new Promise((resolve) => { resolveList = resolve; }));
  const pending = vm.runInContext("refreshCases()", context);
  context.document.getSelection = () => ({ isCollapsed: false,
    anchorNode: { nodeType: 1, closest: () => true } });
  resolveList({ cases: [] });
  await pending;
  assert.equal(context.renders, 0);
});

test("idle case polling skips detail retrieval and redraw, but running and completed turns patch data", async () => {
  let state = "replied";
  let detailRequests = 0;
  const item = () => ({ case_id: "case", worker_status: state });
  const detail = () => ({ case_id: "case", workerSession: { status: state } });
  const context = caseRefreshContext(async (path) => {
    if (path.startsWith("/api/admin/cases?")) return { cases: [item()], total: 1, workers: {} };
    detailRequests++;
    return { case: detail() };
  });
  context.cases = [item()];
  context.caseTotal = 1;
  context.selectedCase = detail();
  await vm.runInContext("refreshCases(true, true)", context);
  assert.equal(detailRequests, 0);
  assert.equal(context.patches, 0);
  state = "running";
  context.document.getSelection = () => ({ isCollapsed: false,
    anchorNode: { nodeType: 1, closest: (selector) => selector === ".case-workspace" } });
  await vm.runInContext("refreshCases(true, true)", context);
  assert.equal(detailRequests, 1);
  assert.equal(context.patches, 1);
  state = "replied";
  await vm.runInContext("refreshCases(true, true)", context);
  assert.equal(detailRequests, 2);
  assert.equal(context.patches, 2);
  await vm.runInContext("refreshCases(true, true)", context);
  assert.equal(detailRequests, 2);
  assert.equal(context.patches, 2);
  assert.equal(context.renders, 0);
});

test("incremental case updates retain header and session ID nodes while replacing lower data", () => {
  const source = javascript.slice(javascript.indexOf("function patchCasePanels("), javascript.indexOf("async function refreshCases("));
  let replacements = 0;
  let idWrites = 0;
  const id = { get textContent() { return "session-id"; }, set textContent(value) { idWrites++; }, title: "session-id" };
  const tokens = { textContent: "10", title: "" };
  const actions = { dataset: { runState: "true:0" }, replaceChildren() { assert.fail("unchanged header actions must be retained"); } };
  const schedule = { hidden: true, textContent: "" };
  const scroll = { replaceChildren(...nodes) { replacements++; assert.deepEqual(nodes, ["updated progress"]); } };
  const pane = {
    querySelectorAll: () => [id, tokens],
    querySelector: (selector) => ({ ".inline-actions": actions, ".case-run-schedule": schedule, ".case-detail-scroll": scroll })[selector],
  };
  const next = {
    querySelectorAll: () => [{ textContent: "session-id", title: "session-id" }, { textContent: "20", title: "" }],
    querySelector: (selector) => ({ ".inline-actions": { dataset: { runState: "true:0" } }, ".case-run-schedule": schedule,
      ".case-detail-scroll": { childNodes: ["updated progress"] } })[selector],
  };
  const context = vm.createContext({
    selectedCase: { case_id: "case" }, caseWorkspaceHtml: () => "html",
    document: { createElement: () => ({ content: { querySelector: () => next } }), querySelector: () => pane },
    restoreCaseViewState() {}, renderHeaderControls() {}, icons() {},
  });
  vm.runInContext(`${source}; patchCasePanels(false, true)`, context);
  assert.equal(idWrites, 0);
  assert.equal(tokens.textContent, "20");
  assert.equal(replacements, 1);
});

test("an old polling detail response cannot overwrite a newer session selection", async () => {
  let resolveDetail;
  const context = caseRefreshContext(async (path) => {
    if (path.startsWith("/api/admin/cases?")) return { cases: [] };
    return new Promise((resolve) => { resolveDetail = resolve; });
  });
  const pending = vm.runInContext("refreshCases(true)", context);
  await new Promise((resolve) => setImmediate(resolve));
  context.caseSelectionRequest++;
  context.selectedCase = { case_id: "qw3" };
  resolveDetail({ case: { case_id: "old" } });
  await pending;
  assert.equal(context.selectedCase.case_id, "qw3");
  assert.equal(context.renders, 0);
});

test("an old polling list response cannot re-render during session selection", async () => {
  let resolveList;
  const context = caseRefreshContext(() => new Promise((resolve) => {
    resolveList = resolve;
  }));
  const pending = vm.runInContext("refreshCases()", context);
  context.caseSelectionRequest++;
  resolveList({ cases: [{ case_id: "old" }] });
  await pending;
  assert.equal(context.cases.length, 0);
  assert.equal(context.renders, 0);
});

test("offline channel status remains readable by admin initialization and polling", async () => {
  const snapshot = {
    ok: false,
    service: "webot",
    padSources: [{ id: "fixture", ready: false }],
  };
  const request = adminRequest(200, snapshot);
  const result = await request("/api/admin/status");
  assert.equal(result.ok, false);
  assert.equal(result.padSources[0].ready, false);
  assert.equal(result.service, "webot");
});

test("admin status exceptions do not suppress HTTP or other API errors", async () => {
  await assert.rejects(
    adminRequest(503, { ok: false, error: "unavailable" })("/api/admin/status"),
    /unavailable/,
  );
  await assert.rejects(
    adminRequest(200, { ok: false, error: "invalid settings" })("/api/admin/settings"),
    /invalid settings/,
  );
  assert.equal((await adminRequest(200, { ok: true })("/api/admin/status")).ok, true);
});

test("admin navigation exposes streamlined chat, captured, knowledge, settings, and top-bar account switcher", () => {
  assert.match(html, /id="header-account-switcher"/);
  assert.match(html, /data-view="chat"/);
  assert.match(html, /data-view="captured"/);
  assert.match(html, /data-view="knowledge"/);
  assert.match(html, /data-view="settings"/);
  assert.doesNotMatch(html, /data-view="cases"/);
  assert.doesNotMatch(html, /data-view="overview"/);
  assert.doesNotMatch(html, /data-view="release"/);
});

test("captured monitor exposes all Pad messages with filters and pagination", () => {
  assert.match(javascript, /function renderCaptured\(\)/);
  assert.match(javascript, /\/api\/admin\/captured/);
  assert.match(javascript, /全部结果/);
  assert.match(javascript, /已进入 Case/);
  assert.match(javascript, /data-action="captured-prev"/);
  assert.match(javascript, /data-action="captured-next"/);
  assert.match(css, /\.captured-toolbar/);
  assert.match(css, /\.captured-table/);
});

function capturedReplayContext(overrides = {}) {
  const source = javascript.slice(
    javascript.indexOf("async function replayCaptured("),
    javascript.indexOf("async function loadCaptured("),
  );
  return vm.createContext({
    message: { id: 1, source_id: "small", message_id: "6415032614165678096", accepted: false },
    capturedReplaying: new Set(),
    activeView: "captured",
    confirms: 0,
    requests: [],
    notices: [],
    renders: 0,
    confirm() { this.confirms++; return true; },
    render() {},
    loadCaptured: async () => {},
    showNotice() {},
    ...overrides,
    replaySource: source,
  });
}

test("captured replay controls render at the end of each row with duplicate protection", () => {
  assert.match(javascript, /data-action="captured-replay"/);
  assert.match(javascript, /data-lucide="rotate-ccw"/);
  assert.match(javascript, /data-captured-id/);
  assert.match(javascript, /message.accepted === true \|\| capturedReplaying.has\(message.id\)/);
  assert.match(javascript, /colspan="7"/);
  assert.match(css, /\.captured-actions button \{ width: 30px; height: 30px;/);
});

test("captured replay confirms and posts exact IDs while blocking double clicks", async () => {
  let finish;
  let confirmations = 0;
  const requests = [];
  const notices = [];
  const context = capturedReplayContext({
    confirm: () => { confirmations++; return true; },
    api: async (path, options) => {
      requests.push({ path, body: JSON.parse(options.body) });
      return new Promise((resolve) => { finish = resolve; });
    },
    showNotice: (message) => notices.push(message),
  });
  vm.runInContext(context.replaySource, context);
  const pending = vm.runInContext("replayCaptured(message)", context);
  assert.equal(context.capturedReplaying.has(1), true);
  await vm.runInContext("replayCaptured(message)", context);
  assert.equal(confirmations, 1);
  assert.deepEqual(requests, [{
    path: "/api/admin/captured/replay",
    body: { sourceId: "small", messageId: "6415032614165678096" },
  }]);
  finish({ accepted: true, queued: true });
  await pending;
  assert.equal(context.capturedReplaying.size, 0);
  assert.equal(context.message.accepted, true);
  assert.match(notices[0], /处理队列/);
});

test("cancelled, accepted, filtered, and failed replay controls retain usable state", async () => {
  for (const mode of ["cancelled", "accepted", "filtered", "failed"]) {
    let requests = 0;
    const notices = [];
    const context = capturedReplayContext({
      confirm: () => mode !== "cancelled",
      api: async () => {
        requests++;
        if (mode === "failed") throw new Error("offline");
        return { accepted: false, reason: "chat-not-allowed" };
      },
      showNotice: (...notice) => notices.push(notice),
    });
    if (mode === "accepted") context.message.accepted = true;
    vm.runInContext(context.replaySource, context);
    const result = vm.runInContext("replayCaptured(message)", context);
    if (mode === "failed") await assert.rejects(result, /offline/);
    else await result;
    assert.equal(context.capturedReplaying.size, 0);
    assert.equal(requests, ["cancelled", "accepted"].includes(mode) ? 0 : 1);
    if (mode === "filtered") {
      assert.equal(context.message.decision, "chat-not-allowed");
      assert.match(notices[0][0], /仍被过滤/);
      assert.equal(notices[0][1], true);
    }
  }
});

test("account settings expose source blacklists and a searchable ID directory", () => {
  assert.match(javascript, /屏蔽用户 wxid/);
  assert.match(javascript, /屏蔽群聊 ID/);
  assert.match(javascript, /source-blocked-senders/);
  assert.match(javascript, /source-blocked-groups/);
  assert.match(javascript, /function renderDirectory\(\)/);
  assert.match(javascript, /名称或 wxid/);
  assert.match(javascript, /data-action="sync-directory"/);
  assert.match(javascript, /directorySyncing/);
  assert.match(javascript, /通讯录同步已开始/);
  assert.match(javascript, /同步完成：发现/);
  assert.match(javascript, /role="status" aria-live="polite"/);
  assert.match(javascript, /data-action="copy-directory-id"/);
  assert.match(css, /\.directory-toolbar/);
  assert.match(css, /\.directory-sync-status/);
  assert.match(css, /@keyframes directory-spin/);
});

test("header has independent auto reply and worker controls alongside account defaults", () => {
  assert.match(html, /id="worker-toggle"/);
  assert.match(html, /data-action="workers-toggle"/);
  assert.match(html, /data-view="settings"/);
  assert.match(html, /id="auto-reply-toggle"/);
  assert.match(javascript, /\/api\/admin\/auto-reply/);
  assert.doesNotMatch(javascript, /data-action="workers-paused"/);
  assert.match(javascript, /toggle\("自动发送 AI 回复", "case-auto-send"/);
  assert.match(javascript, /function renderSettings\(\)[\s\S]*\$\{assistantMarkup\(\)\}/);
  assert.doesNotMatch(javascript, /发送控制/);
  assert.doesNotMatch(javascript, /data-action="outbound-mode"/);
});

test("version area exposes an idle auto-update restart control", () => {
  assert.match(html, /id="runtime-build"[\s\S]*id="auto-update-button"/);
  assert.match(html, /自动更新重启/);
  assert.match(javascript, /requestConsoleRestart\("idle"\)/);
  assert.match(javascript, /body: JSON\.stringify\(\{ confirm: true, mode \}\)/);
  assert.match(javascript, /任务空闲后自动更新并重启 Webot/);
});

test("account settings expose an allowlist bypass that keeps group triggers", () => {
  assert.match(javascript, /id="\$\{id\}"/);
  assert.match(javascript, /忽略白名单/);
  assert.match(javascript, /source-ignore-allowlist/);
  assert.match(javascript, /系统账号、公众号和黑名单仍过滤/);
});

test("account settings expose a saved channel activation command and keyword-only policy", () => {
  assert.match(javascript, /data-action="toggle-source"/);
  assert.match(javascript, /data-lucide="power"/);
  assert.match(javascript, /\/api\/admin\/opt\/enabled/);
  assert.match(javascript, /body: JSON\.stringify\(\{ sourceId: source\.id, enabled: !source\.enabled \}\)/);
  assert.match(javascript, /停用立即生效，连接将在空闲时更新/);
  assert.match(javascript, /nextStatus\.restart\?\.error/);
  assert.match(javascript, /source-keyword-only/);
  assert.match(javascript, /keywordOnly: document\.querySelector\("#source-keyword-only"\)\.checked/);
  assert.match(javascript, /source-self-without-prefix/);
  assert.match(javascript, /selfChatWithoutPrefix: document\.querySelector\("#source-self-without-prefix"\)\.checked/);
});

test("case workspace groups named sessions and reloads on runtime revision changes", () => {
  assert.match(html, /name="webot-runtime-revision"/);
  assert.match(javascript, /caseSessionOptions/);
  assert.match(javascript, /data-case-session/);
  assert.match(javascript, /class="case-session-select"/);
  assert.match(javascript, /reloadForRuntimeRevisionChange/);
  assert.match(javascript, /window\.location\.reload\(\)/);
  assert.match(javascript, /webot-case-session-selections/);
  assert.match(javascript, /window\.localStorage\.setItem/);
  assert.match(javascript, /caseSelectionLoading/);
  assert.match(javascript, /!caseSelectionLoading/);
});

test("a reloaded revision refreshes the console even while an unrelated account is offline", async () => {
  const source = javascript.slice(
    javascript.indexOf("async function reloadForRuntimeRevisionChange("),
    javascript.indexOf("window.setInterval(", javascript.indexOf("async function reloadForRuntimeRevisionChange(")),
  );
  for (const [revision, startedAt, service, expected] of [
    ["new", 2, "webot", 1],
    ["old", 2, "webot", 0],
    ["new", 1, "webot", 0],
    ["new", 2, "other", 0],
  ]) {
    let reloads = 0;
    const context = vm.createContext({
      api: async () => ({
        ok: false, service, runtime: { sourceRevision: revision, startedAt },
        restart: {}, workers: { paused: true, discardable: 6 }, ingress: { degradedSourceIds: ["pad:offline"] },
      }),
      restartStartedAt: 1, restartExpectedRevision: "new",
      dirty: false, knowledgeDirty: false, agentDirty: false,
      status: {}, pageRuntimeRevision: "old", runtimeUpdateNoticeRevision: "",
      window: { location: { reload() { reloads++; } } },
      showNotice() {}, renderRuntimeIdentity() {}, workers: {}, renderHeaderControls() {}, refreshConnections() {},
    });
    await vm.runInContext(`${source}; reloadForRuntimeRevisionChange()`, context);
    assert.equal(context.workers.discardable, 6);
    assert.equal(reloads, expected);
  }
});

test("case detail keeps Codex session usage above live progress", () => {
  assert.match(javascript, /Codex Live Progress/);
  assert.match(javascript, /waiting for first update/);
  assert.match(javascript, /codex-progress-item/);
  assert.match(javascript, /codex-session-summary/);
  assert.match(javascript, /Session Token/);
  assert.match(javascript, /估算消费/);
  assert.match(javascript, /reasoning_effort/);
  assert.match(css, /\.codex-progress-panel/);
  assert.match(css, /\.case-detail-head \{[^}]*flex: 0 0 auto/);
  assert.match(css, /\.case-detail-scroll \{[^}]*overflow-anchor: none/);
});

test("completed drafts are explicitly marked apart from live progress", () => {
  assert.match(javascript, /class="draft-done-marker">\[done\]<\/span>/);
  assert.match(css, /\.draft-done-marker/);
});

test("owner intermediate replies are described as private self conversations only", () => {
  assert.match(javascript, /本人私聊接收中间回复/);
  assert.match(javascript, /群聊及其他私聊不发送/);
});

test("assistant settings split Codex defaults between self chat and others", () => {
  assert.match(javascript, /自聊默认模型/);
  assert.match(javascript, /assistant-self-codex-model/);
  assert.match(javascript, /assistant-self-reasoning-effort/);
  assert.match(javascript, /其他人默认模型/);
  assert.match(javascript, /assistant-other-codex-model/);
  assert.match(javascript, /assistant-other-reasoning-effort/);
});

test("case list width is narrower, draggable, persistent, and mobile-safe", () => {
  assert.match(javascript, /caseListDefaultWidth = 300/);
  assert.match(javascript, /data-case-resizer/);
  assert.match(javascript, /setPointerCapture/);
  assert.match(javascript, /caseListWidthStorageKey/);
  assert.match(javascript, /window\.localStorage\.setItem/);
  assert.match(javascript, /event\.key === "ArrowLeft"/);
  assert.match(javascript, /event\.key === "ArrowRight"/);
  assert.match(css, /--case-list-width: 300px/);
  assert.match(css, /\.case-resizer \{[^}]*cursor: col-resize/);
  assert.match(css, /@media \(max-width: 680px\)[\s\S]*\.case-resizer \{ display: none; \}/);
});

test("knowledge editing is independent and knowledge configuration lives in settings", () => {
  assert.match(javascript, /function renderKnowledge\(\)/);
  assert.match(javascript, /function knowledgeSettingsMarkup\(\)/);
  assert.match(javascript, /KB 路径与同步/);
  assert.match(javascript, /data-settings-fold="knowledge"/);
  assert.match(javascript, /\$\{knowledgeSettingsMarkup\(\)\}/);
  const knowledgeView = javascript.slice(
    javascript.indexOf("function renderKnowledge()"),
    javascript.indexOf("function renderSettings()"),
  );
  assert.doesNotMatch(knowledgeView, /KB 路径与同步/);
  assert.match(knowledgeView, /data-action="new-kb"/);
  assert.match(javascript, /data-settings-fold="accounts"/);
  assert.match(javascript, /data-settings-fold="agents"/);
  assert.match(javascript, /data-settings-fold="assistant"/);
  assert.doesNotMatch(
    javascript,
    /data-settings-fold="(?:accounts|knowledge|agents|assistant)"\s+open/,
  );
});
