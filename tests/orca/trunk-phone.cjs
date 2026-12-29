/** The phone's tasks and the glasses' terminals against a real Orca host. See README.md. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connected, sleep, until } = require('./trunk-setup.cjs');
const { phonePage } = require('./phone-page.cjs');
const { wearer } = require('./wearer.cjs');
const { mutationParams } = require('../../.test-build/app/apps/orca/protocol/wire.js');

const GROUPS = ['changes', 'preview', 'panes', 'hosts'];
const group = process.env.ORCA_GROUP;
const only = (name) => !group || group === name;

if (group && !GROUPS.includes(group)) throw Error(`ORCA_GROUP is one of ${GROUPS.join(', ')}`);

if (only('changes')) test('Orca trunk: changes and workspaces', { timeout: 90_000 }, async (t) => {
  const { orca, other, dial, host, hosts, ledger, chats } = await connected(t);
  const workspace = host.inventory.workspaces[0].id, git = (...args) => execFileSync('git', ['-C', orca.project, ...args], { encoding: 'utf8' }).trim();
  const me = wearer({ hosts, ledger });

  const { outcome } = await other.call('agent.launch', { agent: 'qwen-code', operationId: host.newId(), target: { kind: 'existing', worktree: 'id:' + workspace }, surface: 'chat', prompt: { text: 'tools', delivery: 'submit' } });
  const session = outcome.sessionId;
  await until('the chat', async () => { await host.refresh(); return host.inventory.agents.find((row) => row.session === session); });
  me.client.chat(host, session);
  const conversation = host.open(session);
  await until('its answer', () => conversation.rows().some((row) => /Dry run finished/.test(row.text)) && !conversation.working);

  await t.test('G07 X04 an open tool is held through a phone task, two events and leaving', async () => {
    const walk = (direction, match) => { for (let steps = 0; !match(String(me.focused())); steps++) { if (steps > 60) throw Error('Focus never got there:\n' + me.read()); me.press(direction); } };
    const row = conversation.rows().find((entry) => entry.output);
    walk('up', (focus) => focus === row.id);
    me.press('select');
    walk('down', (focus) => focus === row.id + '/phone');
    const held = me.read(), bar = /\d+ new ↓|Latest ↓/;
    assert.match(held, /Latest ↓/);
    me.press('select');
    const task = me.tasks.at(-1), phone = phonePage(task, { connect: dial });
    await phone.open();
    assert.deepEqual([task.kind, task.item], ['tool', row.id]);
    assert.match(phone.read(), /Output/);
    const now = (await other.call('agentSession.history', { sessionId: session, direction: 'tail', limit: 1 })).page.fence;
    await other.call('agentSession.send', mutationParams('agentSession.send', session, now, { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'hello meanwhile' }] } }, host.newId()));
    await until('two new events', () => conversation.unread(true) === 2 && !conversation.working);
    phone.page.close();
    me.client.phoneDone(task.id);
    assert.equal(me.focused(), row.id + '/phone');
    assert.match(me.read(), /2 new ↓/);
    assert.equal(me.read().replace(bar, ''), held.replace(bar, ''));
    me.capture('trunk-phone-return');
    me.press('back'); me.client.chat(host, session);
    assert.equal(me.read().replace(bar, ''), held.replace(bar, ''));
    assert.match(me.read(), /2 new ↓/);
    // One Select folds the result from anywhere inside it. Reading on to the end then follows again.
    walk('up', (focus) => focus === row.id); me.press('select');
    walk('down', (focus) => focus === 'Reply');
    assert.match(me.read(), /Following ↓/);
  });

  await t.test('O21 a diff is staged and committed only as it was read', async () => {
    fs.writeFileSync(path.join(orca.project, 'README.md'), 'fixture\nsecond line\n');
    fs.writeFileSync(path.join(orca.project, 'new.txt'), 'hello\n');
    me.bar('More'); me.pick(/^Review changes on phone/);
    const task = me.tasks.at(-1), phone = phonePage(task, { connect: dial });
    assert.equal(task.host, 'mini');
    await phone.open();
    assert.match(phone.read(), /README\.md/);
    await phone.press(/^README\.md/);
    assert.match(phone.read(), /\+ second line/);

    fs.writeFileSync(path.join(orca.project, 'README.md'), 'fixture\nchanged behind the page\n');
    await phone.press(/^Stage this file/);
    assert.match(phone.read(), /changed since you read it/);
    assert.equal(git('diff', '--cached', '--name-only'), '');
    assert.match(phone.read(), /changed behind the page/);
    await phone.press(/^Stage this file/);
    assert.equal(git('diff', '--cached', '--name-only'), 'README.md');
    await phone.press(/^README\.md  staged/); await phone.press(/^Unstage/);
    assert.equal(git('diff', '--cached', '--name-only'), '');
    await phone.press(/^README\.md  unstaged/); await phone.press(/^Stage/);

    const head = git('rev-parse', 'HEAD');
    phone.fill(/message/, 'From the phone');
    execFileSync('git', ['-C', orca.project, '-c', 'user.name=Other', '-c', 'user.email=other@localhost', 'commit', '-q', '--allow-empty', '--only', '-m', 'someone else']);
    await phone.press(/^Commit 1/);
    assert.match(phone.read(), /changed since you read it/);
    git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@localhost');
    phone.fill(/message/, 'From the phone');
    await phone.press(/^Commit 1/);
    assert.equal(git('log', '-1', '--format=%s'), 'From the phone', phone.read());
    assert.equal(git('rev-list', '--count', `${head}..HEAD`), '2');
    assert.match(phone.asked.at(-1), /Commit 1 staged file to main on mini/);
    phone.page.close();
    me.client.close();
    host.release(session);
  });

  await t.test('O19 a workspace is made from the phone, once, and a taken name is said', async () => {
    const before = host.inventory.workspaces.length, started = (await chats()).length;
    const make = async (name) => {
      const phone = phonePage({ kind: 'new-workspace', title: 'project', workspace, host: 'mini', hostId: 'mini' }, { connect: dial });
      await phone.open();
      assert.equal(phone.find(/^Start from/).value, 'main');
      phone.fill(/^Name/, name);
      await phone.press(/^Create workspace/);
      phone.page.close();
      return phone.read();
    };
    assert.match(await make('side'), /Created on mini: side\n/);
    assert.match(await make('side'), /“side” was taken.*“side-2”/s);
    await until('both in Projects', async () => { await host.refresh(); return host.inventory.workspaces.length === before + 2; });
    assert.equal((await chats()).length, started);
    assert.match(git('worktree', 'list'), /side-2/);
  });

  await t.test('O24 an automation’s record is read on both surfaces', async () => {
    const { automation } = await other.call('automation.create', { name: 'Nightly check', prompt: 'hello nightly', agentId: 'qwen-code', repo: 'id:' + workspace.split('::')[0], workspace: 'id:' + workspace, workspaceMode: 'existing', rrule: 'FREQ=DAILY', dtstart: Date.now() + 86_400_000, enabled: true });
    await other.call('automation.runNow', { id: automation.id });
    const runs = await until('a finished run', async () => { const reply = await other.call('automation.runs', { automationId: automation.id }); return reply.runs?.length && reply.runs; });
    const phone = phonePage({ kind: 'automation', title: 'Nightly check', automation: automation.id, host: 'mini', hostId: 'mini' }, { connect: dial });
    await phone.open();
    assert.match(phone.read(), /Nightly check/); assert.match(phone.read(), new RegExp(runs[0].status)); assert.match(phone.read(), /hello nightly/);
    assert.equal(phone.page.blocks().filter((block) => block.kind === 'button').length, 0);
    phone.page.close();
  });
});

if (only('preview')) test('Orca trunk: preview, account and access', { timeout: 90_000 }, async (t) => {
  const { dial, host } = await connected(t);
  const workspace = host.inventory.workspaces[0].id;

  await t.test('O22 a page on the computer is shown, resized and tapped', async () => {
    let taps = 0;
    const server = http.createServer((request, response) => {
      if (request.url === '/tap') taps++;
      response.setHeader('content-type', 'text/html');
      response.end('<meta name=viewport content="width=device-width"><title>Fixture page</title><body style="margin:0"><button style="width:100vw;height:100vh" onclick="fetch(\'/tap\')">Tap</button>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const phone = phonePage({ kind: 'preview', title: 'main', workspace, host: 'mini', hostId: 'mini' }, { connect: dial });
      await phone.open();
      assert.match(phone.read(), /No page is open/);
      phone.fill(/^Address/, `http://127.0.0.1:${server.address().port}/`);
      await phone.press(/^Open this address/);
      const picture = () => phone.page.blocks().find((block) => block.kind === 'page');
      const first = await until('a picture', picture);
      assert.deepEqual([...first.image.subarray(0, 3)], [0xff, 0xd8, 0xff]);
      assert.equal(first.width, 390);
      if (process.env.ORCA_FRAMES) fs.writeFileSync(path.join(process.env.ORCA_FRAMES, 'trunk-preview.jpg'), first.image);
      await until('the page to load and take a tap', async () => { picture()?.tap(100, 100); await sleep(200); return taps > 0; });
      await phone.pick(/^View as/, 'desktop');
      await until('the desktop picture', () => picture()?.width === 1280);
      phone.page.close();
    } finally { server.closeAllConnections(); server.close(); }
  });

  await t.test('O23 a chat that is not paused offers nothing to continue', async () => {
    const { outcome, sessionId } = await host.launch(workspace, 'qwen-code');
    assert.equal(outcome.kind, 'done');
    const phone = phonePage({ kind: 'quota', title: 'Chat', session: sessionId, workspace, agent: 'qwen-code', host: 'mini', hostId: 'mini' }, { connect: dial });
    await phone.open();
    assert.match(phone.read(), /Not paused|^$/); assert.throws(() => phone.find(/^Continue/));
    phone.page.close();
  });

  await t.test('O12 an access request that is gone can’t be decided', async () => {
    const phone = phonePage({ kind: 'access', title: 'Someone', access: 'missing', host: 'mini', hostId: 'mini' }, { connect: dial });
    await phone.open();
    assert.match(phone.read(), /decided or has expired/); assert.throws(() => phone.find(/^Grant/));
    phone.page.close();
  });
});

if (only('panes')) test('Orca trunk: panes', { timeout: 90_000 }, async (t) => {
  const { other, dial, host, hosts, ledger } = await connected(t);
  const worktree = 'id:' + host.inventory.workspaces[0].id, me = wearer({ hosts, ledger });
  const create = async () => (await other.call('terminal.create', { worktree })).terminal;
  const screen = async (handle) => (await other.call('terminal.read', { terminal: handle })).terminal.tail.join('\n');

  await t.test('O06 a shell is told apart from a chat, and only read on the phone', async () => {
    const shell = await create();
    await other.call('terminal.send', { terminal: shell.handle, text: 'echo shell-marker', enter: true });
    await until('the shell', async () => { await host.refresh(); return host.inventory.panes.some((pane) => pane.handle === shell.handle); });
    me.client.open({ kind: 'shell', hostId: 'mini', handle: shell.handle });
    me.capture('trunk-shell');
    assert.throws(() => me.to(/^Reply/));
    me.pick(/^Open on phone/);
    const phone = phonePage(me.tasks.at(-1), { connect: dial });
    await until('its text', async () => { await phone.open(); return /shell-marker/.test(phone.read()); });
    assert.deepEqual(phone.page.blocks().filter((block) => block.kind === 'button').map((block) => block.label), ['Read again']);
    phone.page.close(); me.client.close();
  });

  /** A paste that landed with its Enter unproven. The paste is real; the lost receipt is set up here. */
  const halfSent = async (word) => {
    const pane = await create();
    await until('a prompt', async () => (await screen(pane.handle)).trim());
    const text = `echo ${word}`;
    ledger.begin({ id: `lost-${word}`, hostId: 'mini', target: pane.handle, kind: 'message', text, sentAt: Date.now() });
    await other.call('terminal.send', { terminal: pane.handle, text });
    ledger.settle(`lost-${word}`, { kind: 'unknown', message: 'Enter was not confirmed' });
    await until('the paste', async () => (await screen(pane.handle)).includes(text));
    const phone = phonePage({ kind: 'terminal', title: text, terminal: pane.handle, incarnation: pane.incarnationId, write: `lost-${word}`, host: 'mini', hostId: 'mini' }, { connect: dial });
    await phone.open();
    return { pane, phone, count: async () => (await screen(pane.handle)).split('\n').filter((line) => line.trim() === word).length };
  };

  await t.test('O17 Enter alone finishes a paste once', async () => {
    const { pane, phone, count } = await halfSent('entered');
    assert.throws(() => ledger.begin({ id: 'again', hostId: 'mini', target: pane.handle, kind: 'message', text: 'x', sentAt: 0 }), /unconfirmed/);
    await phone.press(/^Press Enter only/);
    await until('one result', async () => await count() === 1);
    assert.match(phone.read(), /Pressed Enter/);
    await phone.press(/^Unlock replies/);
    assert.deepEqual(phone.answers, [{ action: 'release', write: 'lost-entered' }]);
    phone.page.close();
  });

  await t.test('O17 a cleared line never runs, and changed or closed panes take no key', async () => {
    const { pane, phone, count } = await halfSent('cleared');
    await phone.press(/^Clear the typed line/);
    await other.call('terminal.send', { terminal: pane.handle, text: '', enter: true });
    await sleep(300);
    assert.equal(await count(), 0);

    await phone.open();
    await other.call('terminal.send', { terminal: pane.handle, text: 'sleep 30', enter: true });
    await until('another process', async () => (await other.call('terminal.inspectProcess', { terminal: pane.handle })).process.foregroundProcess === 'sleep');
    await phone.press(/^Press Enter only/);
    assert.match(phone.read(), /changed since you read it/);
    await other.call('terminal.close', { terminal: pane.handle });
    await until('it to close', async () => { await phone.open(); return /has closed/.test(phone.read()); });
    assert.throws(() => phone.find(/^Press Enter/));
    phone.page.close();
  });
});

if (only('hosts')) test('Orca trunk: two computers', { timeout: 90_000 }, async (t) => {
  const first = await connected(t), { ledger, hosts, host: mini } = first;
  const second = await connected(t, { id: 'studio', ledger, hosts }), studio = second.host;
  const me = wearer({ hosts, ledger });
  const start = async ({ host }) => { const { sessionId } = await host.launch(host.inventory.workspaces[0].id, 'qwen-code'); await until('the chat', async () => { await host.refresh(); return host.agent(sessionId) ?? host.inventory.agents.find((row) => row.session === sessionId); }); return sessionId; };

  await t.test('O01 O08 like-named chats stay apart, through one computer going away', async () => {
    const [here, there] = [await start(first), await start(second)];
    me.client.home.show('active', `studio/session/${there}`);
    assert.match(me.read(), /studio/);
    me.capture('trunk-two-hosts');
    await first.other.call('agentSession.send', mutationParams('agentSession.send', here, 1, { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'approve rm -rf other' }] } }, mini.newId()));
    await until('mini to move', async () => { await mini.refresh(); return mini.inventory.agents.some((row) => row.state !== 'new'); });
    assert.equal(me.client.home.current()?.key, `studio/session/${there}`);
    me.press('select'); me.bar('Reply'); me.say('hello from the wrong moment'); me.to(/^Send$/);
    await second.orca.stop();
    await until('studio to drop', () => !studio.online);
    assert.equal(mini.online, true);
    me.press('select', 'select');
    assert.match(me.read(), /offline|Unavailable/);
    assert.equal(ledger.unconfirmed('studio').length, 0);
    assert.equal(second.orca.ledger('prompt').filter((entry) => JSON.stringify(entry).includes('wrong moment')).length, 0);
    me.capture('trunk-host-lost');
    me.client.close();
    assert.match(me.read(), /offline/);
  });

  await t.test('a revoked phone is told to pair again', async () => {
    const { devices } = first.cli('pair', 'devices').result;
    first.cli('pair', 'revoke', devices[0].deviceId);
    me.client.home.show('active');
    await until('the refusal', () => !mini.online && /pair/i.test(me.read()));
    me.capture('trunk-revoked');
  });
});
