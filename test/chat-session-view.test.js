import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../ui/chat.js', import.meta.url), 'utf8');
const element = (tag, props = {}, ...children) => ({ tag, ...props, children: children.flat().filter(Boolean) });
const all = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(all)] : [];
const text = node => all(node).map(n => n.text || '').join('\n');
function view(extra = {}) {
  const context = vm.createContext({ el: element, icon: name => element('icon', { name }),
    formatShortTime: value => String(value), recordedModel: value => value || '',
    caseStatusText: value => value, state: { sessionDraftOpen: new Map() }, ...extra });
  const start = source.indexOf('function renderCaseDetailsBlock(');
  const end = source.indexOf('function renderCaseActions(');
  vm.runInContext(source.slice(start, end), context);
  return context;
}

test('AI sessions expose the actual failure and distinct copyable native and Case IDs', async () => {
  const copied = [];
  const context = view({ copyText: async value => { copied.push(value); return true; }, showToast() {} });
  const render = vm.runInContext('renderCaseDetailsBlock', context);
  const failure = render({ status: 'failed', lastError: 'active writer: existing backend owns this thread', turns: [] });
  assert.match(text(failure), /active writer: existing backend owns this thread/);
  assert.ok(all(failure).some(node => node.role === 'alert'));
  const copy = vm.runInContext('copySessionValue', context);
  for (const [label, value] of [['Case ID', 'case-123'], ['Codex 会话 ID', 'thread-456']]) {
    const row = copy(label, value);
    assert.match(text(row), new RegExp(value));
    await all(row).find(node => node.tag === 'button').onClick();
  }
  assert.deepEqual(copied, ['case-123', 'thread-456']);
  assert.equal(copy('Codex 会话 ID', ''), null);
});

test('reply cards preserve draft status, send errors, safe text and expanded history', () => {
  const context = view();
  const render = vm.runInContext('renderSessionDrafts', context);
  const data = { drafts: [
    { id: 10, status: 'draft', text: '<img onerror=bad>\n回复正文', error: 'upload failed', model: 'model', createdAt: 1 },
    { id: 9, status: 'sent', text: 'older reply', createdAt: 0 },
  ] };
  const first = render(data);
  const cards = all(first).filter(node => node.className === 'session-draft');
  assert.equal(cards[0].open, true);
  assert.equal(cards[1].open, false);
  cards[1].onToggle({ currentTarget: { open: true } });
  assert.equal(all(render(data)).filter(node => node.className === 'session-draft')[1].open, true);
  assert.match(text(first), /upload failed/);
  assert.ok(all(first).some(node => node.className === 'session-draft-text' && node.text.startsWith('<img')));
  assert.equal(all(first).filter(node => node.text === '前往审核发送').length, 1);
  assert.match(text(render({ drafts: [] })), /还没有生成回复/);
});

test('Portal AI session view includes reply history', () => {
  const stage = { querySelector: () => null, replaceChildren(...children) { this.children = children; } };
  const context = view({
    state: { scoped: true, activeTab: 'ai-sessions', searchQuery: '', aiSessionFilter: 'all',
      aiCases: [{ conversation: 'private:peer', peer: 'peer', title: 'Peer', type: 'private', status: 'replied' }],
      selectedCaseConversation: 'private:peer', conversations: [], sessionDraftOpen: new Map(),
      selectedCaseDetail: { status: 'replied', drafts: [{ id: 3, text: 'Portal reply', status: 'sent' }] } },
    aiSessionsStage: stage, listScroll: { replaceChildren() {} }, caseStatusTone: () => 'green',
    makeAvatar: () => null, renderCaseActions: () => null, hydrateIcons() {},
  });
  vm.runInContext(source.slice(source.indexOf('function renderAiSessions('),
    source.indexOf('async function loadAiSessions(')), context);
  vm.runInContext('renderAiSessions()', context);
  assert.match(text(stage), /AI 回复记录/);
  assert.match(text(stage), /Portal reply/);
  assert.match(text(stage), /已发送/);
});

test('AI settings select the AI session instead of the last message chat', async () => {
  const context = vm.createContext({
    state: { activeTab: 'ai-sessions', activeAccountKey: 'pad:one', selectedConvId: 'private:other',
      selectedCaseConversation: 'group:selected', aiCases: [{ conversation: 'group:selected', peer: 'group-id', type: 'group', title: 'selected' }] },
    activeConversation: () => ({ id: 'private:other' }), activeAccount: () => ({ id: 'one' }),
    accountKey: account => `pad:${account.id}`, renderDrawer() {}, chatApi: async (account, action, params) => {
      assert.equal(params.conversation, 'group:selected'); return { effective: { model: 'selected-model' } };
    },
  });
  vm.runInContext(source.slice(source.indexOf('function settingsConversation('), source.indexOf('function renderDrawer(')), context);
  vm.runInContext(source.slice(source.indexOf('async function loadConversationSettings('), source.indexOf('async function loadMessages(')), context);
  await vm.runInContext('loadConversationSettings()', context);
  assert.equal(context.state.convSettings.effective.model, 'selected-model');
  assert.equal(vm.runInContext('settingsConversation().peer', context), 'group-id');
});

test('Portal limits session actions to retry, stop or discard by state', () => {
  const actions = [];
  const context = view({ state: { scoped: true, caseBusy: false },
    handleCaseAction: action => actions.push(action) });
  vm.runInContext(source.slice(source.indexOf('function renderCaseActions('),
    source.indexOf('function renderAiSessions(')), context);
  const render = vm.runInContext('renderCaseActions', context);
  const buttons = all(render({ status: 'failed', retryable: true, worker: { status: 'failed' } }))
    .filter(node => node.tag === 'button');
  assert.equal(buttons.length, 1);
  assert.match(text(buttons[0]), /重跑/);
  buttons[0].onClick();
  assert.deepEqual(actions, ['run']);
  assert.equal(render({ status: 'running', retryable: false }), null);
  for (const [status, label] of [['running', '停止运行'], ['new', '丢弃'], ['waiting', '丢弃']]) {
    const controls = all(render({ status, worker: { status } })).filter(node => node.tag === 'button');
    assert.equal(controls.length, 1);
    assert.equal(text(controls[0]).trim(), label);
    controls[0].onClick();
  }
  assert.deepEqual(actions, ['run', 'stop', 'discard', 'discard']);
  assert.equal(render({ status: 'draft_ready', retryable: false }), null);
  assert.equal(render({ status: 'failed', retryable: false }), null);
});
