// One computer's session over a scripted connection: feeds, streams, and writes whose answers are lost.
const test = require('node:test');
const assert = require('node:assert/strict');
const { HostSession } = require('../.test-build/app/apps/orca/host-session.js');
const { DeliveryLedger } = require('../.test-build/app/apps/orca/delivery.js');
const { LostReply, NotSent, RpcError } = require('../.test-build/app/apps/orca/protocol/rpc.js');
const { memory, positions } = require('./orca/wearer.cjs');

const SESSION = 'c0000000-0000-4000-8000-000000000001';
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settled = async () => { for (let turns = 0; turns < 8; turns++) await tick(); };

/** Timers run only when a test advances them. */
function clock() {
  let now = 1_800_000_000_000, timers = [];
  return { now: () => now, setTimeout: (fn, ms) => { const timer = { fn, at: now + ms }; timers.push(timer); return timer; }, clearTimeout: (timer) => { timers = timers.filter((entry) => entry !== timer); },
    async advance(ms) { const end = now + ms; for (;;) { const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0]; if (!next) break; now = next.at; timers = timers.filter((timer) => timer !== next); next.fn(); await settled(); } now = end; await settled(); } };
}

function fixture(answers = {}) {
  const calls = [], streams = [], store = memory(), time = clock(), connections = [];
  const ledger = new DeliveryLedger(store);
  const history = { sessionId: SESSION, epoch: 'e', fence: 3, items: [], submissions: [], queuedMessages: [], hasOlder: false, working: false };
  const base = {
    'worktree.ps': () => ({ worktrees: [{ worktreeId: 'w', repoId: 'r', repo: 'shop', displayName: 'checkout', branch: 'refs/heads/main', agents: [{ paneKey: 'p:1', address: 'orca_session_id:' + SESSION, state: 'done', agentType: 'claude' }] }] }),
    'terminal.list': () => ({ terminals: [] }), 'agentSession.history': () => ({ page: history }), 'agentSession.sendRecorded': () => ({ recorded: false }), ...answers,
  };
  const host = new HostSession({ id: 'mini', label: 'mini', ledger, positions: positions(), clock: time, changed() {},
    dial: (closed) => {
      const rpc = { ended: false, connect: async () => ({ capabilities: ['agent-session.send-recorded.v1'] }), close() { rpc.ended = true; }, drop: (error = Error('gone')) => closed(error),
        call: async (method, params) => { calls.push([method, params]); if (rpc.ended) throw new NotSent('closed'); const answer = base[method]; if (!answer) return {}; return answer(params, rpc); },
        subscribe: (method, params, result, fail, ended) => { const stream = { method, params, result, fail, open: true, rpc }; streams.push(stream); return () => { stream.open = false; ended?.(String(streams.indexOf(stream))); }; } };
      connections.push(rpc);
      return rpc;
    } });
  host.start();
  const sent = (method) => calls.filter(([name]) => name === method).length;
  const snapshot = () => streams.filter((stream) => stream.method === 'agentSession.subscribe').at(-1).result({ type: 'snapshot', sessionId: SESSION, page: history, fence: 3 });
  return { host, ledger, store, time, calls, streams, sent, history, connections, base, snapshot };
}

test('the status feed is asked for again after a computer without chats refuses it', async () => {
  const { host, streams, time } = fixture();
  await settled();
  const feeds = () => streams.filter((stream) => stream.method === 'agentSession.subscribeStatus');
  assert.equal(feeds().length, 1);
  feeds()[0].fail(Error('unavailable'));
  await time.advance(20_000);
  assert.equal(feeds().length, 2);
  feeds()[1].result({ type: 'snapshot', sessions: [], conversationNames: [{ sessionId: 'closed', conversationName: 'Old work', agent: 'claude' }] });
  feeds()[1].result({ type: 'snapshot', sessions: [], conversationNames: [{ sessionId: 'next-page', conversationName: 'Older work', agent: 'claude' }] });
  feeds()[1].result({ type: 'snapshot', sessions: [] });
  assert.deepEqual([...host.threads.values()].map((thread) => thread.name), ['Old work', 'Older work']);
});

test('a chat reported removed stays in Threads unless its record is gone', async () => {
  const gone = new Set();
  const { host, streams } = fixture({ 'agentSession.history': ({ sessionId }) => { if (gone.has(sessionId)) throw new RpcError('agent_session_identity_required', '', { refusal: { code: 'agent_session_identity_required', details: { reason: 'recordMissing' } } }); return { page: {} }; } });
  await settled();
  const feed = streams.find((stream) => stream.method === 'agentSession.subscribeStatus');
  feed.result({ type: 'snapshot', sessions: [], conversationNames: [{ sessionId: 'closed', conversationName: 'Old work' }, { sessionId: 'deleted', conversationName: 'Trash' }] });
  gone.add('deleted');
  feed.result({ type: 'removed', sessionIds: ['closed', 'deleted'] });
  await settled();
  assert.deepEqual([...host.threads.keys()], ['closed']);
});

test('leaving a chat and coming straight back ends only the old stream', async () => {
  const { host, calls, streams } = fixture();
  await settled();
  host.open(SESSION); host.release(SESSION); host.open(SESSION);
  const [first, second] = streams.filter((stream) => stream.method === 'agentSession.subscribe');
  assert.deepEqual([first.open, second.open], [false, true]);
  assert.deepEqual(calls.filter(([method]) => method === 'agentSession.unsubscribe').map(([, params]) => params.subscriptionId), [String(streams.indexOf(first))]);
});

test('a lost answer locks the chat, survives a restart, and is never sent again', async () => {
  const f = fixture({ 'agentSession.send': async () => { throw new LostReply('no answer'); } });
  await settled(); f.host.open(SESSION); f.snapshot();
  await f.host.sendMessage(SESSION, 'Ship it', 'queue');
  await f.time.advance(30_000);
  assert.equal(f.ledger.blocking('mini', SESSION).state, 'unconfirmed');
  await assert.rejects(f.host.sendMessage(SESSION, 'Ship it', 'queue'), /still unconfirmed/);
  assert.equal(f.sent('agentSession.send'), 1);
  assert.equal(new DeliveryLedger(f.store).blocking('mini', SESSION).text, 'Ship it');
});

test('a reconnect during a check checks again, and only the same operation id counts as proof', async () => {
  const f = fixture({ 'agentSession.send': async () => { throw new LostReply('no answer'); } });
  await settled(); f.host.open(SESSION); f.snapshot();
  await f.host.sendMessage(SESSION, 'Ship it', 'queue');
  const { id } = f.ledger.blocking('mini', SESSION);
  f.history.submissions = [{ clientMessageId: 'someone-else', dispatchState: 'accepted' }];
  f.connections[0].drop();
  await f.time.advance(1_200);
  await f.time.advance(10_000);
  assert.equal(f.ledger.blocking('mini', SESSION)?.id, id);
  f.history.submissions = [{ clientMessageId: id, dispatchState: 'accepted' }];
  f.connections.at(-1).drop();
  await f.time.advance(20_000);
  assert.equal(f.ledger.blocking('mini', SESSION), undefined);
  assert.equal(f.ledger.settled('mini')[0].state, 'received');
  assert.equal(f.sent('agentSession.send'), 1);
});

test('a refusal and a disconnect before dispatch both leave nothing locked', async () => {
  const refused = fixture({ 'agentSession.send': async () => ({ ok: false, refusal: { code: 'agent_session_turn_active', message: 'Busy' } }) });
  await settled(); refused.host.open(SESSION); refused.snapshot();
  assert.equal((await refused.host.sendMessage(SESSION, 'a', 'queue')).kind, 'refused');
  assert.equal(refused.ledger.blocking('mini', SESSION), undefined);
  const gone = fixture();
  await settled(); gone.host.open(SESSION); gone.snapshot(); gone.connections[0].ended = true;
  assert.equal((await gone.host.sendMessage(SESSION, 'a', 'queue')).kind, 'not-sent');
  assert.equal(gone.ledger.blocking('mini', SESSION), undefined);
});

test('X01 a launch that never left locks nothing, and one that may have left blocks another', async () => {
  let answer = () => { throw new NotSent('closed'); };
  const { host, ledger, sent } = fixture({ 'agent.launch': () => answer() });
  await settled();
  assert.equal((await host.launch('w', 'claude')).outcome.kind, 'not-sent');
  assert.equal(ledger.blocking('mini', 'w'), undefined);
  answer = () => { throw new LostReply('gone'); };
  assert.equal((await host.launch('w', 'claude')).outcome.kind, 'unknown');
  await settled();
  assert.ok(ledger.blocking('mini', 'w'));
  await assert.rejects(host.launch('w', 'claude'));
  assert.equal(sent('agent.launch'), 2);
});

test('an error after a method started is not taken as proof that nothing happened', async () => {
  const f = fixture({ 'agentSession.send': async () => { throw new RpcError('runtime_error', 'boom'); } });
  await settled(); f.host.open(SESSION); f.snapshot();
  assert.equal((await f.host.sendMessage(SESSION, 'a', 'queue')).kind, 'unknown');
  assert.ok(f.ledger.blocking('mini', SESSION));
});

test('nothing is sent when the pending record cannot be saved', async () => {
  const f = fixture();
  await settled(); f.host.open(SESSION); f.snapshot();
  f.store.save = () => { throw Error('disk full'); };
  await assert.rejects(f.host.sendMessage(SESSION, 'a', 'queue'), /disk full/);
  assert.equal(f.sent('agentSession.send'), 0);
});

test('a partial terminal paste stays locked, and a reused terminal is a different process', async () => {
  const f = fixture({ 'terminal.send': async () => ({ send: { accepted: true, writeSettlement: { outcome: 'unverifiable', reason: 'partial_write', bytesHandedToTransport: true } } }) });
  await settled();
  assert.equal((await f.host.sendTerminal('term_1', 'Ship it')).kind, 'unknown');
  await f.time.advance(30_000);
  await assert.rejects(f.host.sendTerminal('term_1', 'Ship it'), /still unconfirmed/);
  assert.equal(f.sent('terminal.send'), 1);
  assert.match(f.ledger.blocking('mini', 'term_1').note, /without Enter|cannot/);
});
