/**
 * The production client against a real Orca host built from ORCA_CHECKOUT.
 * Orca, its transport and its records are real; the agent is scripted, the
 * inputs are simulated and the glasses are a frame buffer. See README.md.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, sleep, until } = require('./trunk-setup.cjs');
const { wearer } = require('./wearer.cjs');

const STEPS_MAX = 60;

/** Cases that share a host. The groups are independent, so they run side by side. */
const GROUPS = {
  turns: ['L01', 'O16', 'O18', 'G03'],
  requests: ['O13', 'O15', 'O14'],
  losses: ['G04', 'X01'],
  places: ['O03', 'O09', 'O11'],
};
const group = process.env.ORCA_GROUP;
if (group && !GROUPS[group]) throw Error(`ORCA_GROUP is one of ${Object.keys(GROUPS).join(', ')}`);

test(`Orca trunk${group ? ': ' + group : ''}`, { timeout: 90_000 }, async (t) => {
  const { orca, as, other, link, store, ledger, hosts, host } = await connected(t, { starting: false });
  const feed = [], applyStatus = host.applyStatus.bind(host);
  host.applyStatus = (event) => { feed.push(JSON.stringify(event).slice(0, 260)); applyStatus(event); };
  host.start();
  await until('the first connection', () => host.online && host.inventory.workspaces.length);
  const me = wearer({ hosts, ledger });
  const prompts = (text) => orca.ledger('prompt').filter((entry) => JSON.stringify(entry).includes(text)).length;
  const seen = (match) => until(`${match} on the glasses`, () => me.read().match(match));
  const walk = (direction, done) => { for (let steps = 0; !done(); steps++) { if (steps > STEPS_MAX) throw Error('Focus never got there:\n' + me.read()); me.press(direction); } };
  const home = () => { if (me.client.depth > 1) walk('back', () => me.client.depth === 1); };
  const section = (name) => { home(); me.client.home.show(name); };
  const enter = () => { section('active'); me.client.home.show('active', `mini/session/${session}`); me.press('select'); };
  const chats = async () => (await other.call('session.tabs.listAll', {})).snapshots.flatMap((entry) => entry.tabs).filter((tab) => tab.type === 'agent-session');
  const live = (session) => host.inventory.agents.find((row) => row.session === session);
  let session;

  /** The chat on screen has its history. Sending sooner is refused, with the draft kept. */
  const loaded = () => until('the chat to load', () => me.client.top.conversation?.fence > 0);
  const reply = async (text, { choose = /^Send$/ } = {}) => { await loaded(); me.bar('Reply'); me.say(text); me.to(choose); me.press('select'); };

  let started = false;
  const run = (name, body) => {
    if (!started && !name.startsWith('O20')) return t.test(name, { skip: 'no chat was started' }, () => {});
    if (group && !name.startsWith('O20') && !GROUPS[group].some((id) => name.startsWith(id))) return undefined;
    return t.test(name, { timeout: 30_000 }, async () => { try { await body(); } catch (error) { t.diagnostic(`${name}\n${me.read()}\nfocus: ${me.focused()}\nstatus feed:\n${feed.slice(-6).join('\n')}`); throw error; } });
  };

  await run('O20 a chat starts once, in the chosen workspace', async () => {
    section('projects');
    me.press('down');
    me.press('select');
    me.capture('trunk-workspace');
    me.pick(/^Start a chat/);
    me.pick(/^Qwen/);
    assert.equal(me.focused(), 'Go back');
    me.pick(/^Start chat/);
    me.bounce('select');
    await seen(/No messages yet|Loading/);
    await until('the chat in Active', () => host.inventory.agents.length === 1);
    session = host.inventory.agents[0].session;
    started = true;
    await until('it in Threads and Projects', () => { me.client.home.show('threads'); return me.client.home.rows().some((row) => row.key.includes(session)); }).finally(() => me.client.home.show('projects'));
    assert.equal((await chats()).length, 1);
  });

  await run('L01 a turn is read, a tool opened and its full output fetched', async () => {
    await reply('tools');
    await seen(/\+ /);
    await until('the turn to end', () => !host.open(session).working);
    host.release(session);
    assert.equal(prompts('tools'), 1);
    me.capture('trunk-chat');
    me.press('back', 'up');
    const conversation = host.open(session); host.release(session);
    const big = conversation.rows().find((row) => row.output?.truncated);
    walk('up', () => me.focused() === big.id);
    me.press('select');
    walk('down', () => String(me.focused()).endsWith('/load'));
    me.press('select');
    await until('the full output', () => conversation.full.get(big.id)?.state === 'ready');
    assert.ok(conversation.full.get(big.id).text.length > 20_000);
    me.capture('trunk-tool');
  });

  await run('O16 a queued follow-up is accepted once and shown once', async () => {
    // One Select folds the long result, which puts the controls a few presses away again.
    if (/index scan/.test(me.read())) { me.press('back'); enter(); me.press('select'); }
    enter();
    await reply('work alpha');
    await until('a running turn', () => host.open(session).turn);
    await reply('after alpha', { choose: /^Queue for after/ });
    await until('the queue receipt', () => ledger.for('mini', session).some((write) => write.text === 'after alpha' && write.state === 'queued'));
    assert.match(me.read(), /Queued once/);
    me.capture('trunk-queued');
    assert.equal(prompts('after alpha'), 0);
    orca.release('alpha');
    await until('the queued prompt to run', () => prompts('after alpha') === 1);
    await until('one row', () => host.open(session).rows().filter((row) => row.text === 'after alpha').length === 1 && !host.open(session).working);
    assert.equal(me.read().match(/^after alpha$/gm)?.length, 1);
  });

  await run('O16 steering says it ends this agent’s turn, then does so once', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    await reply('work delta');
    const turn = await until('a running turn', () => host.open(session).turn);
    await loaded(); me.bar('Reply'); me.say('after steer'); me.pick(/^Steer instead/);
    me.press('back'); me.bar('Reply');
    assert.match(me.read(), /after steer[^]*This agent ends its current turn to read it[^]*Steer this turn/);
    const cancels = orca.ledger('cancel').length;
    me.pick(/^Steer this turn/);
    await until('proof from the host', () => ledger.settled('mini').some((write) => write.text === 'after steer' && write.timing === 'steer'));
    await until('the prompt', () => prompts('after steer') === 1 && !host.open(session).working);
    assert.equal(orca.ledger('cancel').length, cancels + 1);
    assert.notEqual(host.open(session).turn?.turnId, turn.turnId);
    orca.release('delta');
  });

  await run('O18 Stop ends one turn, once', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    const before = orca.ledger('cancel').length;
    await reply('work beta');
    await until('a running turn', () => host.open(session).turn);
    me.bar('More');
    me.pick(/^Stop$/);
    assert.equal(me.focused(), 'Keep it running');
    me.press('select');
    assert.equal(orca.ledger('cancel').length, before);
    me.pick(/^Stop$/);
    me.to(/^Stop this turn/);
    me.press('select'); me.bounce('select');
    await until('the cancel', () => orca.ledger('cancel').length > before);
    await sleep(500);
    assert.equal(orca.ledger('cancel').length, before + 1);
  });

  await run('G03 O05 a focused Stop that expires stays in place and does nothing', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    await reply('work gamma');
    await until('a running turn', () => host.open(session).turn);
    me.bar('More'); me.to(/^Stop$/);
    const depth = me.client.depth, cancels = orca.ledger('cancel').length, sent = orca.ledger('prompt').length;
    orca.release('gamma');
    await until('the turn to end', () => !host.open(session).turn);
    assert.match(me.read(), /Stop · Unavailable/);
    me.press('select', 'select');
    assert.match(me.read(), /That turn has ended/);
    me.capture('trunk-stop-retired');
    assert.equal(me.client.depth, depth);
    assert.deepEqual([orca.ledger('cancel').length, orca.ledger('prompt').length], [cancels, sent]);
    me.press('back');
  });

  await run('O13 G05 an approval is read, checked and given once', async () => {
    await other.call('agentSession.setOption', require('../../.test-build/app/apps/orca/protocol/wire.js').mutationParams('agentSession.setOption', session, host.open(session).fence, { key: 'permissionMode', value: 'ask' }, host.newId()));
    enter();
    await reply('approve rm -rf build');
    await until('Needs You', () => live(session)?.state === 'waiting' && host.requests(session).length);
    section('needs'); me.capture('trunk-needs-you'); me.press('select');
    assert.match(me.read(), /rm -rf build/);
    me.capture('trunk-request');
    const before = orca.ledger('decision').length;
    me.pick(/^Full chat/); me.press('back');
    assert.equal(orca.ledger('decision').length, before);
    me.pick(/^Allow once/);
    assert.equal(me.focused(), 'Go back');
    me.capture('trunk-approval-review');
    me.to(/^Allow once/); me.press('select'); me.bounce('select');
    await until('the decision', () => orca.ledger('decision').length > before);
    await sleep(400);
    assert.equal(orca.ledger('decision').length, before + 1);
  });

  await run('O15 an answer from another device wins, and ours is not sent', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    await reply('approve git push');
    const item = await until('the request', () => host.requests(session)[0]);
    section('needs'); await until('the row', () => live(session)?.state === 'waiting'); me.press('select');
    me.pick(/^Allow once/); me.to(/^Allow once/);
    const before = orca.ledger('decision').length, option = item.body.options.find((entry) => entry.intent === 'reject_once') ?? item.body.options[0];
    await other.call('agentSession.respondToApproval', require('../../.test-build/app/apps/orca/protocol/wire.js').mutationParams('agentSession.respondTo:approval', session, host.open(session).fence, { itemId: item.itemId, expectedRevision: item.revision, optionId: option.id }, host.newId()));
    await until('the other answer', () => !host.requests(session).length);
    me.press('select');
    assert.match(me.read(), /Already handled|not waiting/);
    me.capture('trunk-handled-elsewhere');
    await sleep(300);
    assert.equal(orca.ledger('decision').length, before + 1);
  });

  await run('O14 two questions are answered together', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    await reply('ask');
    const item = await until('the questions', () => host.requests(session)[0]);
    section('needs'); await until('the row', () => live(session)?.state === 'waiting'); me.press('select');
    const [first, second] = item.body.questions;
    const label = (question) => new RegExp('^' + (question.header || question.question).replace(/[^\w ]/g, '.'));
    me.pick(label(first)); me.pick(new RegExp('^' + first.options[0].label)); me.pick(/^Done/);
    me.pick(label(second)); for (const option of second.options.slice(0, 2)) me.pick(new RegExp('^' + option.label)); me.capture('trunk-question'); me.pick(/^Done/);
    me.pick(/^Review answers/); me.capture('trunk-answers-review'); me.pick(/^Send these answers/);
    await until('no more questions', () => !host.requests(session).length);
    const body = await until('the resolution', () => { const found = host.open(session).item(item.itemId)?.body; return found?.resolution.state === 'resolved' && found; });
    assert.equal(body.resolution.state, 'resolved');
    assert.deepEqual(orca.ledger('answers').map((entry) => entry.answers), [{ 0: first.options[0].label, 1: second.options.slice(0, 2).map((option) => option.label).join(', ') }]);
  });

  await run('G04 L05 a lost receipt locks the chat, is checked alone, and was one message', async () => {
    enter();
    await until('idle', () => !host.open(session).working);
    link.loseNextReply();
    await reply('hello lost receipt');
    await until('the unconfirmed row', () => ledger.blocking('mini', session)?.state === 'unconfirmed');
    assert.match(me.read(), /Don’t resend/);
    me.capture('trunk-lost-receipt');
    assert.equal(me.client.top.labels()[0], 'Status');
    await until('proof after reconnecting', () => !ledger.blocking('mini', session));
    assert.match(me.read(), /Received once/);
    await sleep(400);
    assert.equal(prompts('hello lost receipt'), 1);
    me.capture('trunk-receipt-found');
  });

  await run('X01 a launch whose answer is lost is matched to the one chat it made', async () => {
    const before = (await chats()).length;
    section('projects'); me.pick(/project|main/); if (me.client.depth === 1) { me.press('select', 'down', 'select'); }
    me.pick(/^Start a chat/); me.pick(/^Qwen/); me.to(/^Start chat/);
    link.loseNextReply(); me.press('select');
    const write = await until('the unconfirmed launch', () => ledger.unconfirmed('mini').find((entry) => entry.kind === 'launch'));
    assert.match(me.read(), /Don’t start another/);
    await until('the match', () => ledger.settled('mini').some((entry) => entry.id === write.id));
    assert.equal((await chats()).length, before + 1);
  });

  await run('O03 a closed chat reopens with its history, and a missing one says so', async () => {
    enter();
    await reply('hello again');
    await until('the answer', () => host.open(session).rows().some((row) => /Echo: hello again/.test(row.text)) && !host.open(session).working);
    await other.call('session.tabs.close', { worktree: 'id:' + host.inventory.workspaces[0].id, tabId: 'agent-session:' + session });
    await until('it to close', async () => { await host.refresh(); return !live(session); });
    home(); me.client.home.show('threads', `mini/thread/${session}`); me.press('select');
    await seen(/hello again/);
    me.bar('More'); me.pick(/^Reopen/);
    await until('it to reopen', async () => { await host.refresh(); return live(session); });
    home(); me.client.open({ kind: 'thread', hostId: 'mini', session: '00000000-0000-4000-8000-000000000000' });
    await seen(/no longer on this computer/);
  });

  await run('O09 a reply to a bot goes to its Home Chat only', async () => {
    const { bot } = await other.call('bots.create', { name: 'Release bot', agent: 'qwen-code' });
    await until('its Home Chat', async () => { await host.refresh(); return host.inventory.bots.find((entry) => entry.id === bot.id)?.chats.find((chat) => chat.home && chat.preview); });
    section('bots'); me.capture('trunk-bots'); me.press('select'); me.pick(/^Home Chat/);
    await seen(/first-run/);
    await reply('hello bot');
    await until('delivery', () => prompts('hello bot') === 1);
    await until('the receipt', () => ledger.settled('mini').some((entry) => entry.text === 'hello bot' && entry.state === 'received'));
  });

  await run('O11 reading, commenting and finishing a bot item are three different things', async () => {
    const [bot] = host.inventory.bots, home = bot.chats.find((chat) => chat.home).id;
    as(home, 'bot', 'item', 'add', '--title', 'Check the copy');
    const read = async () => { await host.refresh(); return host.inventory.bots[0].items.find((entry) => entry.title === 'Check the copy'); };
    const number = String((await until('the item', read)).number);
    as(home, 'bot', 'item', 'set', number, '--status', 'needs-you', '--comment', 'The copy is ready.', '--ask', 'Ship this copy?', '--option', 'Yes', '--option', 'No');
    const item = await until('the question', async () => { const now = await read(); return now.ask && now; });
    const open = () => { me.client.close(); me.client.open({ kind: 'item', hostId: 'mini', botId: bot.id, uid: item.uid }); };
    open(); me.capture('trunk-bot-item');
    assert.match(me.read(), /Ship this copy/);
    me.pick(/^Mark read/);
    await seen(/Marked read/);
    const marked = await read();
    assert.deepEqual([marked.status, marked.ask, marked.unread], ['needs_you', item.ask, false]);
    open(); me.pick(/^Answer in a comment/); me.say('Yes, ship it'); me.pick(/^Post comment/);
    await seen(/Comment posted/);
    assert.match(JSON.stringify(await other.call('bots.items.owner.show', { item: item.uid, botId: bot.id })), /Yes, ship it/);
    const answered = await read();
    assert.equal(answered.ask, undefined);
    assert.notEqual(answered.status, 'done');
    open(); me.pick(/^Snooze for a day/); me.pick(/^Snooze$/);
    await seen(/Snoozed/);
    const snoozed = await read();
    assert.ok(snoozed.snoozedUntil > Date.now());
    assert.equal(snoozed.status, answered.status);
    open(); me.pick(/^Mark done/); me.pick(/^Mark done/);
    await seen(/Marked done/);
    const { items } = await other.call('bots.items.owner.show', { item: item.uid, botId: bot.id }).then((reply) => ({ items: JSON.stringify(reply) }));
    assert.match(items, /"status":"done"/);
  });

  assert.equal(JSON.parse(store.value).filter((write) => write.state === 'unconfirmed').length, 0);
});
