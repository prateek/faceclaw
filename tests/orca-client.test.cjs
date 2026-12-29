// The client's screens over scripted computers: what a press may do once the thing it was aimed at has changed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Conversation } = require('../.test-build/app/apps/orca/conversation.js');
const { DeliveryLedger } = require('../.test-build/app/apps/orca/delivery.js');
const { EMPTY_INVENTORY } = require('../.test-build/app/apps/orca/inventory.js');
const { wearer, memory } = require('./orca/wearer.cjs');

const SESSION = 'c1';
const settled = async () => { for (let turns = 0; turns < 6; turns++) await new Promise((resolve) => setImmediate(resolve)); };
const agent = (session, name, state, extra = {}) => ({ key: `mini/session/${session}`, hostId: 'mini', session, paneKey: `${session}:1`, workspaceId: 'w1', workspace: 'checkout', branch: 'main', repo: 'shop',
  name, agent: 'claude', state, preview: '', prompt: '', tool: '', updatedAt: 1, ...extra });
const approval = (detail, revision = 1) => ({ itemId: 'r1', revision, sequence: 2, body: { kind: 'approval', title: 'Run a command', detail, options: [{ id: 'yes', label: 'Allow once', intent: 'allow_once' }, { id: 'no', label: 'Deny', intent: 'reject_once' }], resolution: { state: 'pending' } } });

/** A computer whose records the test edits, and which writes down what it is asked to do. */
function scene({ inventory = {}, answer = { kind: 'done', value: {} }, ledger = new DeliveryLedger(memory()), reads = {} } = {}) {
  const conversations = new Map(), did = [];
  const conversation = (id) => {
    if (!conversations.has(id)) { const made = new Conversation('mini', id); made.replace({ sessionId: id, epoch: 'e', fence: 1, items: [{ itemId: 'u1', revision: 1, sequence: 1, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Clean the build' }] } }], submissions: [], queuedMessages: [], hasOlder: false }); conversations.set(id, made); }
    return conversations.get(id);
  };
  const host = { id: 'mini', label: 'mini', online: true, status: 'online', problem: '', epoch: 1, threads: new Map(), steering: new Map([['claude', 'inject']]), pending: [],
    inventory: { ...EMPTY_INVENTORY, workspaces: [{ id: 'w1', instance: 'i1', repoId: 'shop', repo: 'shop', name: 'checkout', branch: 'main', path: '/w', updatedAt: 0 }], agents: [agent(SESSION, 'Release', 'working')], ...inventory },
    agent(key) { return this.inventory.agents.find((row) => row.key === key); }, requests() { return this.pending; }, open: conversation, release() {}, read: async (method) => reads[method],
    respond: async (id, item, choice) => { did.push(['respond', item.itemId, item.revision, choice]); return answer; }, bot: async (method, params) => { did.push([method, params]); return answer; },
    sendMessage: async (id, text, timing) => { did.push(['send', id, text, timing]); return answer; }, cancelTurn: async (id, turn) => { did.push(['cancel', turn]); return answer; }, launch: async () => ({ outcome: answer, sessionId: 'new' }) };
  const me = wearer({ hosts: [host], ledger });
  return { host, me, did, ledger, conversation };
}

test('X03 a request whose words change under the same revision has to be read again', async () => {
  const { host, me, did } = scene();
  host.pending = [approval('rm -rf build')];
  me.client.home.show('needs'); me.client.open({ kind: 'request', hostId: 'mini', key: `mini/session/${SESSION}` });
  me.pick(/^Allow once/); me.to(/^Allow once/);
  host.pending = [approval('rm -rf /')];
  me.press('select');
  assert.deepEqual(did, []);
  assert.match(me.read(), /changed\. Go back and read it again/);
  me.press('back');
  assert.match(me.read(), /rm -rf \//);
  await settled(); assert.deepEqual(did, []);
});

test('X02 a held or bounced Select walks into no answer', () => {
  const { host, me, did } = scene();
  host.pending = [approval('rm -rf build')];
  me.client.open({ kind: 'request', hostId: 'mini', key: `mini/session/${SESSION}` });
  me.to(/^Allow once/); me.press('select');
  for (let repeats = 0; repeats < 10; repeats++) me.bounce('select');
  assert.deepEqual(did, []);
  // Even aimed at the answer, a press that follows the review's opening at once is the same gesture.
  me.client.close(); me.client.open({ kind: 'request', hostId: 'mini', key: `mini/session/${SESSION}` });
  me.to(/^Allow once/); me.press('select'); me.bounce('down'); me.bounce('select');
  assert.equal(me.focused(), 'Allow once');
  assert.deepEqual(did, []);
});

test('an answer with no receipt is not offered again on the same connection', async () => {
  const { host, me, did } = scene({ answer: { kind: 'unknown', message: '' } });
  host.pending = [approval('rm -rf build')];
  const open = () => me.client.open({ kind: 'request', hostId: 'mini', key: `mini/session/${SESSION}` });
  open(); me.pick(/^Allow once/); me.pick(/^Allow once/);
  await settled();
  assert.equal(did.length, 1);
  me.client.close(); open(); me.to(/^Allow once/); me.press('select');
  assert.match(me.read(), /answer is unconfirmed/);
  assert.equal(did.length, 1);
});

test('a chat that is still starting is not called unconfirmed until its answer is lost', async () => {
  const { host, me, ledger } = scene();
  me.client.open({ kind: 'workspace', hostId: 'mini', id: 'w1' });
  me.to(/^Start a chat/);
  ledger.begin({ id: 'op', hostId: 'mini', target: 'w1', kind: 'launch', text: 'claude\nnew', sentAt: 1 });
  assert.match(me.read(), /Starting a chat…/);
  assert.doesNotMatch(me.read(), /unconfirmed|no longer here/i);
  ledger.settle('op', { kind: 'unknown', message: 'Orca did not answer' });
  assert.match(me.read(), /Start unconfirmed/);
  assert.equal(ledger.blocking('mini', 'w1').id, 'op');
});

test('L04 a draft outlives losing the computer and is sent only by a new press', async () => {
  const { host, me, did } = scene();
  me.client.chat(host, SESSION); me.bar('Reply'); me.say('Ship it'); me.to(/^Send/);
  host.online = false; host.epoch++;
  me.press('select', 'select');
  assert.deepEqual(did, []);
  me.client.close(); host.online = true;
  me.client.chat(host, SESSION); me.bar('Reply');
  assert.match(me.read(), /Ship it/);
  assert.deepEqual(did, []);
  me.pick(/^Send/);
  await settled();
  assert.deepEqual(did, [['send', SESSION, 'Ship it', 'queue']]);
  assert.equal(me.drafts.size, 0);
});

test('a refused reply gives the words back', async () => {
  const { host, me } = scene({ answer: { kind: 'refused', code: 'busy', message: 'Busy' } });
  me.client.chat(host, SESSION); me.bar('Reply'); me.say('Ship it'); me.pick(/^Send/);
  await settled();
  assert.match(me.read(), /Refused: Busy\. Your draft is saved/);
  me.bar('Reply');
  assert.match(me.read(), /Ship it/);
});

test('O23 a chat paused by its account leads to the account, not to a reply', () => {
  const { host, me } = scene({ inventory: { agents: [agent(SESSION, 'Release', 'paused')] } });
  me.client.chat(host, SESSION);
  me.capture('client-paused');
  me.bar('Account');
  assert.match(me.read(), /Paused by a usage limit/);
  me.pick(/^Fix on phone/);
  assert.deepEqual([me.tasks.at(-1).kind, me.tasks.at(-1).session, me.tasks.at(-1).agent], ['quota', SESSION, 'claude']);
});

const item = (extra = {}) => ({ uid: 'i1', number: 4, title: 'Approve the copy', status: 'needs_you', ask: 'Is this right?', chatId: undefined, lastEventId: 'e7', othersLastEventId: 'e7', snoozedUntil: null, unread: true, ...extra });
const bot = (extra = {}) => ({ id: 'b1', name: 'Release bot', agent: 'claude', paused: false, chats: [], items: [item()], ...extra });

test('O11 marking an item read leaves its question open, and newer activity stops “done”', async () => {
  const { host, me, did } = scene({ inventory: { bots: [bot()] } });
  me.client.open({ kind: 'item', hostId: 'mini', botId: 'b1', uid: 'i1' });
  me.pick(/^Mark read/);
  await settled();
  assert.deepEqual(did[0], ['mark', { botId: 'b1', marks: { i1: { cleared: 7 } } }]);
  assert.match(me.read(), /still needs/);
  me.press('back');
  me.pick(/^Mark done/); me.to(/^Mark done/);
  host.inventory = { ...host.inventory, bots: [bot({ items: [item({ lastEventId: 'e8', othersLastEventId: 'e8' })] })] };
  me.press('select');
  assert.equal(did.length, 1);
  assert.match(me.read(), /changed\. Go back/);
});

test('O11 a comment says it answers the question, and stops if the question moves on', async () => {
  const { host, me, did } = scene({ inventory: { bots: [bot()] } });
  me.client.open({ kind: 'item', hostId: 'mini', botId: 'b1', uid: 'i1' });
  me.pick(/^Answer in a comment/); me.say('Yes');
  assert.equal(me.focused(), 'Post comment');
  host.inventory = { ...host.inventory, bots: [bot({ items: [item({ ask: 'Something else?', lastEventId: 'e8' })] })] };
  me.press('select', 'select');
  assert.deepEqual(did, []);
  me.client.close(); me.client.open({ kind: 'item', hostId: 'mini', botId: 'b1', uid: 'i1' });
  me.pick(/^Answer in a comment/); me.say('Yes'); me.press('select'); me.bounce('select');
  await settled();
  assert.deepEqual(did, [['comment', { botId: 'b1', item: 'i1', text: 'Yes' }]]);
  assert.match(me.read(), /answers its question/);
});

test('O10 a bot’s worker opens only its own chat, however alike the names', () => {
  const workers = [{ key: 'w-a', title: 'Fix tests', session: 'mine' }, { key: 'w-b', title: 'Fix tests', session: 'closed' }];
  const { me } = scene({ inventory: { agents: [agent('other', 'Fix tests', 'working'), agent('mine', 'Fix tests', 'working')], bots: [bot({ items: [], chats: [{ id: 'home', title: 'Home', home: true, closed: false, preview: '', updatedAt: 0, workers }] })] } });
  me.client.open({ kind: 'bot', hostId: 'mini', id: 'b1' });
  me.pick(/^Workers of Home Chat/);
  const depth = me.client.depth;
  me.press('down', 'select');
  assert.match(me.read(), /not open on the computer/);
  assert.equal(me.client.depth, depth);
  me.press('up', 'select');
  assert.equal(me.client.top.conversation.sessionId ?? me.client.top.conversation.id, 'mine');
});

test('L02 O05 a coordinator’s worker is followed by identity, its Stop expires in place, and Back returns', () => {
  const { host, me, did, conversation } = scene({ inventory: { agents: [agent(SESSION, 'Release', 'working'), agent('t1', 'Tests', 'working', { parentPaneKey: `${SESSION}:1` }), agent('t2', 'Tests', 'working')] } });
  me.client.chat(host, SESSION);
  const caller = me.client.top;
  me.bar('More'); me.pick(/^Workers \(1\)/); me.pick(/^Tests/);
  assert.equal(me.client.top.options.conversation, conversation('t1'));
  const worker = conversation('t1');
  worker.working = true; worker.turn = { turnId: 'turn-1', state: 'running' };
  me.bar('More'); me.to(/^Stop$/);
  worker.turn = undefined; worker.working = false; host.pending = [approval('npm publish')];
  me.press('select', 'select');
  assert.match(me.read(), /waiting for you, so there is no turn to stop/);
  assert.match(me.focused() ?? 'Stop', /Stop/);
  assert.deepEqual(did, []);
  for (let presses = 0; presses < 8 && me.client.top !== caller; presses++) me.press('back');
  assert.equal(me.client.top, caller);
});

test('G08 each opening applies once, after a restart too, and a return keeps the place', () => {
  const words = (id, sequence, role) => ({ itemId: id, revision: 1, sequence, body: { kind: 'message', role, blocks: [{ type: 'text', text: `${id} ` + 'words '.repeat(60) }] } });
  const items = [words('u1', 1, 'user'), words('a1', 2, 'assistant'), words('u2', 3, 'user'), words('a2', 4, 'assistant')];
  const held = { following: false, open: {}, anchor: { id: 'a1', at: 0 }, focus: 'a1' };
  const start = (opening) => {
    const { host, conversation } = scene(), chat = conversation(SESSION);
    chat.replace({ sessionId: SESSION, epoch: 'e2', fence: 1, items, submissions: [], queuedMessages: [], hasOlder: false });
    chat.position = { ...chat.position, ...held };
    const me = wearer({ hosts: [host], preferences: { opening: JSON.parse(JSON.stringify(opening)) } });
    me.client.chat(host, SESSION); me.read();
    return { me, chat };
  };
  assert.equal(start('resume').chat.position.anchor.id, 'a1');
  assert.equal(start('latest').chat.position.following, true);
  const { me, chat } = start('request');
  assert.equal(chat.position.anchor.id, 'u2');
  chat.position = { ...chat.position, ...held };
  me.bar('More'); me.press('back'); me.read();
  assert.notEqual(chat.position.anchor?.id, 'u2');
});

test('O12 an access request is read on the glasses and decided on the phone', () => {
  const { me, did } = scene({ inventory: { bots: [bot()], access: [{ id: 'a1', botId: 'b1', requester: 'Sam', source: 'Slack', workspace: 'Shop', expiresAt: 0 }] } });
  me.client.open({ kind: 'access', hostId: 'mini', id: 'a1' });
  assert.match(me.read(), /Sam asks to use Release bot/);
  assert.throws(() => me.to(/Grant|Allow|Decline/));
  me.pick(/^Review on phone/);
  assert.deepEqual([me.tasks.at(-1).kind, me.tasks.at(-1).access, did.length], ['access', 'a1', 0]);
});

test('O24 a run shows its record beside its worker now, and offers no rerun', async () => {
  const { me } = scene({ inventory: { automations: [{ id: 'auto', name: 'Nightly', enabled: true }] }, reads: { 'automation.runs': { runs: [{ id: 'run1', runNumber: 3, status: 'failed', error: 'Timed out', chatSessionId: SESSION }] } } });
  me.client.open({ kind: 'automation', hostId: 'mini', id: 'auto' });
  await settled();
  me.pick(/^Run 3/);
  assert.match(me.read(), /failed\. Timed out[^]*Release, working/);
  assert.throws(() => me.to(/again/i));
});

test('G07 a phone task returns to the same screen, and only its own answer counts', () => {
  const { host, me } = scene();
  me.client.chat(host, SESSION); me.bar('Reply'); me.pick(/^Type on phone/);
  const first = me.tasks.at(-1);
  me.press('select');
  assert.equal(me.tasks.at(-1), undefined);
  me.client.phoneDone(first.id, 'late words');
  assert.doesNotMatch(me.read(), /late words/);
  me.pick(/^Type on phone/);
  me.client.phoneDone(first.id, 'late words');
  assert.match(me.read(), /On your phone/);
  me.client.phoneDone(me.tasks.at(-1).id, 'Ship it');
  assert.match(me.read(), /Ship it/);
  assert.equal(me.focused(), 'Send');
});

test('every panel stays inside the display with long content, at every size', () => {
  const long = 'Rebuild the search index for every tenant and compare the results '.repeat(12);
  for (const size of ['compact', 'standard', 'large']) {
    const { host, ledger } = scene();
    host.inventory = { ...host.inventory, agents: [agent(SESSION, long, 'waiting', { workspace: long })], bots: [bot({ name: long, items: [item({ title: long, ask: long })] })] };
    host.pending = [approval(long)];
    const me = wearer({ hosts: [host], ledger, size });
    for (const target of [{ kind: 'request', key: `mini/session/${SESSION}` }, { kind: 'workspace', id: 'w1' }, { kind: 'item', botId: 'b1', uid: 'i1' }, { kind: 'bot', id: 'b1' }]) {
      me.client.open({ hostId: 'mini', ...target });
      for (let presses = 0; presses < 40; presses++) { me.read(); if (presses === 0) me.capture(`client-long-${target.kind}-${size}`); me.press('down'); }
      me.client.close();
    }
  }
});

test('a result that arrives after the wearer has moved on stays with its own chat', async () => {
  let finish;
  const { host, me } = scene({ inventory: { agents: [agent(SESSION, 'Release', 'working'), agent('c2', 'Docs', 'working')] } });
  host.sendMessage = () => new Promise((resolve) => { finish = resolve; });
  me.client.chat(host, SESSION); me.bar('Reply'); me.say('Ship it'); me.pick(/^Send/);
  me.client.close(); me.client.chat(host, 'c2');
  finish({ kind: 'refused', code: 'busy', message: 'Busy' });
  await settled();
  assert.doesNotMatch(me.read(), /Refused/);
  me.client.close();
  assert.match(me.read(), /Release: Refused: Busy/);
});
