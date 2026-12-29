// The phone's Orca page: every write names what was read, re-reads it first, and says when its answer was lost.
const test = require('node:test');
const assert = require('node:assert/strict');
const { NotSent, LostReply } = require('../.test-build/app/apps/orca/protocol/rpc.js');
const { DEFAULT_PREFERENCES, parsePreferences } = require('../.test-build/app/apps/orca/preferences.js');
const { parseAnswer } = require('../.test-build/app/apps/orca/handoff.js');
const { diffLines, hunks } = require('../.test-build/app/apps/orca/diff.js');
const { StoredMap } = require('../.test-build/app/apps/orca/stored-map.js');
const { phonePage } = require('./orca/phone-page.cjs');

const HOST = { host: 'mini', hostId: 'mini' };
/** A computer answering from a table, which records every call. */
function computer(table) {
  const calls = [], feeds = [];
  const rpc = { call: async (method, params) => { calls.push([method, params]); const answer = table[method]; if (answer === undefined) throw Error(`No ${method}`); return structuredClone(typeof answer === 'function' ? await answer(params) : answer); },
    subscribe: (method, params, result) => { feeds.push(result); if (table[method]) result(table[method]); return () => {}; }, close() { rpc.closed = true; } };
  return { rpc, calls, feeds, connect: async () => rpc, sent: (method) => calls.filter(([name]) => name === method) };
}

const access = { requestId: 'a1', botId: 'b1', source: 'slack', requester: { id: 'U123', name: 'Sam', handle: '@sam' }, expiresAt: 1_900_000_000_000 };

test('O12 access names who and what, starts on “later”, and is decided once', async () => {
  const table = { 'bots.access.list': { value: [access] }, 'bots.list': { bots: [{ id: 'b1', name: 'Release bot' }] }, 'bots.access.decide': () => { table['bots.access.list'] = { value: [] }; return {}; } };
  const desk = computer(table), phone = phonePage({ kind: 'access', title: 'Sam', access: 'a1', ...HOST }, desk);
  await phone.open();
  assert.match(phone.read(), /Sam[^]*@sam\nU123[^]*Release bot/);
  assert.deepEqual(phone.page.blocks().filter((block) => block.primary).map((block) => block.label), ['Decide later']);
  await phone.press(/^Grant/);
  assert.deepEqual(desk.sent('bots.access.decide'), [['bots.access.decide', { requestId: 'a1', decision: 'granted' }]]);
  assert.match(phone.asked[0], /Let Sam use Release bot on mini\?/);
  assert.match(phone.read(), /Access granted[^]*has been decided/);
});

test('O12 a request that changed after it was read is not granted', async () => {
  const table = { 'bots.access.list': { value: [access] }, 'bots.list': { bots: [{ id: 'b1', name: 'Release bot' }] }, 'bots.access.decide': {} };
  const desk = computer(table), phone = phonePage({ kind: 'access', title: 'Sam', access: 'a1', ...HOST }, desk);
  await phone.open();
  table['bots.access.list'] = { value: [{ ...access, requester: { ...access.requester, id: 'U999' } }] };
  await phone.press(/^Grant/);
  assert.equal(desk.sent('bots.access.decide').length, 0);
  assert.match(phone.read(), /changed since you read it[^]*U999/);
});

test('a lost answer says so and a dropped connection before sending says nothing was sent', async () => {
  const table = { 'bots.access.list': { value: [access] }, 'bots.list': { bots: [{ id: 'b1', name: 'Release bot' }] }, 'bots.access.decide': () => { throw new LostReply('gone'); } };
  const phone = phonePage({ kind: 'access', title: 'Sam', access: 'a1', ...HOST }, computer(table));
  await phone.open(); await phone.press(/^Decline/);
  assert.match(phone.read(), /may have happened/);
  table['bots.access.decide'] = () => { throw new NotSent('offline'); };
  await phone.press(/^Decline/);
  assert.match(phone.read(), /Not sent/);
});

test('O23 a paused chat waits or moves account, each checked against the latest state', async () => {
  const paused = { sessionId: 's1', usageLimitContinue: { turnItemId: 't1', resetsAt: 1_900_000_000_000 } };
  const accounts = (active) => ({ claude: { activeAccountId: active, accounts: [{ id: 'one', email: 'one@example.com' }, { id: 'two', email: 'two@example.com' }] } });
  const table = { 'agentSession.accountUsage': { status: 'ok', account: { email: 'one@example.com' }, rateLimits: { session: { usedPercent: 100, resetsAt: 1_900_000_000_000 } } }, 'accounts.list': accounts('one'),
    'accounts.usageLimitedAgents': { switchedAt: null, agents: [] }, 'agentSession.subscribeStatus': { type: 'snapshot', sessions: [paused] }, 'agentSession.resumeUsageLimitContinue': {},
    'accounts.selectClaude': () => { table['accounts.list'] = accounts('two'); table['accounts.usageLimitedAgents'] = { switchedAt: 5, agents: [{ id: 's1', cutId: 'cut1', eligible: true }] }; return {}; }, 'accounts.continueLimitedAgents': {} };
  const desk = computer(table), phone = phonePage({ kind: 'quota', title: 'Release', session: 's1', agent: 'claude', ...HOST }, desk);
  await phone.open();
  assert.match(phone.read(), /one@example\.com[^]*100% used/);
  assert.throws(() => phone.find(/^Continue on/));

  await phone.press(/^Use two/);
  assert.match(phone.read(), /still needs to continue/);
  assert.equal(desk.sent('accounts.continueLimitedAgents').length, 0);
  await phone.press(/^Continue on the chosen account/);
  assert.deepEqual(desk.sent('accounts.continueLimitedAgents')[0][1], { provider: 'claude', accountId: 'two', switchedAt: 5, cutIds: ['cut1'] });

  desk.feeds[0]({ type: 'status', session: { sessionId: 's1', usageLimitContinue: { turnItemId: 't2', resetsAt: 1_900_000_000_000 } } });
  const wait = phone.page.blocks().find((block) => block.id === 'wait');
  wait.run(); await phone.idle();
  assert.equal(desk.sent('agentSession.resumeUsageLimitContinue').length, 0);
  assert.match(phone.read(), /changed since you read it/);
});

test('O19 an issue names the workspace, and a lost answer never retries by itself', async () => {
  const table = { 'worktree.ps': { worktrees: [{ worktreeId: 'w1', repoId: 'shop', branch: 'refs/heads/main' }] }, 'repo.baseRefDefault': { defaultBaseRef: 'main' }, 'repo.searchRefs': { refs: ['main', 'dev'] },
    'github.listWorkItems': { items: [{ type: 'issue', number: 12, title: 'Fix the cart!' }, { type: 'pr', number: 13, title: 'x' }] }, 'worktree.create': () => { throw new LostReply('gone'); } };
  const desk = computer(table), phone = phonePage({ kind: 'new-workspace', title: 'shop', workspace: 'w1', ...HOST }, desk);
  await phone.open();
  await phone.pick(/^Issue/, '12');
  assert.equal(phone.find(/^Name/).value, '12-fix-the-cart');
  await phone.press(/^Create workspace/);
  assert.deepEqual(desk.sent('worktree.create').map(([, params]) => params), [{ repo: 'id:shop', name: '12-fix-the-cart', baseBranch: 'main', linkedIssue: 12 }]);
  assert.match(phone.read(), /may have worked/);
  assert.ok(phone.find(/^Create another/).confirm);
});

test('L04 a layout is tried, saved and undone, and offline edits don’t claim to be in use', () => {
  let saved = { ...DEFAULT_PREFERENCES }, trial, applied = 0;
  const layout = { saved: () => saved, save: (next) => { saved = next; }, trial: (next) => { trial = next; }, applied: () => applied };
  const phone = phonePage({ kind: 'layout', title: 'Glasses layout' }, { layout });
  assert.match(phone.read(), /In use on the glasses/);
  phone.find(/^Text size/).pick('large');
  assert.equal(trial, undefined);
  phone.find(/^Try it/).set(true);
  assert.equal(trial.size, 'large');
  assert.equal(saved.size, 'standard');
  assert.match(phone.read(), /Not saved yet/);
  phone.find(/^Undo/).run();
  assert.equal(trial.size, 'standard');
  phone.find(/^Move Threads/).run();
  phone.find(/^Save/).run();
  assert.deepEqual([saved.order.indexOf('threads'), saved.version, trial], [3, 1, undefined]);
  assert.match(phone.read(), /Saved\. The glasses will use it when/);
  applied = 1;
  assert.match(phone.read(), /In use on the glasses/);
  phone.find(/^Back to defaults/).run();
  assert.equal(saved.order.indexOf('threads'), 3);
  phone.find(/^Try it/).set(true);
  phone.page.close();
  assert.equal(trial, undefined);
});

test('typed words go back to the glasses unsent', () => {
  const phone = phonePage({ kind: 'type', title: 'Release', text: 'Ship' });
  phone.fill(/^Reply/, 'Ship it');
  phone.find(/^Use on/).run();
  assert.deepEqual([phone.answers, phone.left], [[{ action: 'done', text: 'Ship it' }], true]);
});

test('G04 an unproven message can be looked up again or unlocked, never sent', async () => {
  const table = { 'agentSession.history': { page: { items: [{ itemId: 'u', revision: 1, sequence: 1, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Earlier' }] } }] } } };
  const desk = computer(table), phone = phonePage({ kind: 'delivery', title: 'Ship it', session: 's1', write: 'm1', text: 'Ship it', ...HOST }, { ...desk, delivery: () => ({ state: 'unconfirmed', checking: false, note: '' }) });
  await phone.open();
  assert.match(phone.read(), /Don’t resend[^]*Ship it[^]*Earlier/);
  phone.find(/^Check again/).run(); await phone.idle();
  await phone.press(/^Unlock replies/);
  assert.match(phone.asked[0], /may arrive twice/);
  assert.deepEqual(phone.answers.map((answer) => answer.action), ['check', 'release']);
  assert.deepEqual([...new Set(desk.calls.map(([method]) => method))], ['agentSession.history']);
});

test('a page closes its connection, and one that never connected says why', async () => {
  const desk = computer({ 'agentSession.item': { item: { itemId: 'x', body: { kind: 'diff', path: 'a.ts', patch: { head: '@@\n-old\n+new', truncated: true } } } } });
  const phone = phonePage({ kind: 'tool', title: 'Release', session: 's1', item: 'x', ...HOST }, desk);
  await phone.open();
  assert.deepEqual(phone.page.blocks().map((block) => block.tone), ['strong', 'code', 'removed', 'added', 'dim']);
  phone.page.close(); await phone.idle(); await Promise.resolve();
  assert.equal(desk.rpc.closed, true);
  const away = phonePage({ kind: 'tool', title: 'Release', session: 's1', item: 'x', ...HOST });
  await away.open();
  assert.match(away.read(), /Offline/);
});

test('diffs keep line order, group nearby changes and handle empty sides', () => {
  const apply = (lines, skip) => lines.filter((line) => line.kind !== skip).map((line) => line.text).join('\n');
  const before = Array.from({ length: 60 }, (_, index) => `line ${index}`), after = [...before];
  after.splice(5, 2, 'five'); after.splice(40, 0, 'extra');
  const lines = diffLines(before.join('\n'), after.join('\n'));
  assert.equal(apply(lines, 'added'), before.join('\n')); assert.equal(apply(lines, 'removed'), after.join('\n'));
  assert.equal(lines.filter((line) => line.kind !== 'same').length, 4);
  assert.equal(hunks(before.join('\n'), after.join('\n')).length, 2);
  assert.deepEqual(diffLines('', 'a\nb\n').map((line) => line.kind), ['added', 'added']);
  assert.deepEqual(hunks('same', 'same'), []);
});

test('saved settings and answers survive damage', () => {
  assert.deepEqual(parsePreferences('{oops'), DEFAULT_PREFERENCES);
  const odd = parsePreferences(JSON.stringify({ order: ['bots', 'bots', 'nope'], size: 'huge', home: 'threads' }));
  assert.deepEqual([odd.order, odd.size, odd.home], [['bots', 'active', 'needs', 'projects', 'threads'], 'standard', 'threads']);
  assert.equal(parseAnswer('{"id":1,"action":"send"}'), undefined);
  assert.equal(parseAnswer('null'), undefined);
  assert.equal(parseAnswer('{"id":1,"at":2,"action":"done"}').id, 1);
});

test('a stored map drops its oldest entries and reads back what it kept', () => {
  let value = 'not json';
  const store = { load: () => value, save: (next) => { value = next; } }, map = new StoredMap(store, 2);
  map.set('a/1', 1); map.set('b/1', 2); map.set('a/1', 3); map.set('c/1', 4);
  map.flush();
  const again = new StoredMap(store, 2);
  assert.deepEqual([again.get('a/1'), again.get('b/1'), again.get('c/1')], [3, undefined, 4]);
  again.removeWhere((key) => key.startsWith('a'));
  assert.equal(value, '[["c/1",4]]');
});
