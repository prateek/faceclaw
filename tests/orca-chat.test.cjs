// The transcript reader: folding, holding a place, unread counts and the control bar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Conversation } = require('../.test-build/app/apps/orca/conversation.js');
const { Chat, BAR } = require('../.test-build/app/apps/orca/chat.js');
const { DEFAULT_PREFERENCES } = require('../.test-build/app/apps/orca/preferences.js');
const { surface, frame, capture } = require('./orca/screens.cjs');

const SESSION = 'session-1';
const message = (id, sequence, role, text, revision = 1) => ({ itemId: id, sequence, revision, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } });
const tool = (id, sequence, command, output, extra = {}) => ({ itemId: id, sequence, revision: 1, body: { kind: 'tool-call', name: 'shell', input: { command }, state: 'completed', exitCode: 0,
  output: { head: output, byteLength: output.length, truncated: false }, ...extra } });
const page = (items, extra = {}) => ({ sessionId: SESSION, epoch: 'e1', fence: 1, items, submissions: [], hasOlder: false, queuedMessages: [], ...extra });
const rows = Array.from({ length: 40 }, (_, index) => `row ${index} of the plan`).join('\n');
const BASE = [
  message('u1', 1, 'user', 'Use staging only.'),
  message('t1', 2, 'reasoning', 'Checking which flags the deploy script takes.'),
  tool('x1', 3, 'deploy --dry-run', 'writes disabled'),
  tool('x2', 4, 'explain analyze', rows, { output: { head: rows, byteLength: 22972, truncated: true } }),
  message('a1', 5, 'assistant', 'The dry run finished with writes disabled.'),
];

function reader(items = BASE, { preferences = {}, writes = [], notice } = {}) {
  const conversation = new Conversation('mini', SESSION);
  conversation.replace(page(items));
  const calls = [];
  const note = (name) => (...args) => { calls.push([name, ...args]); };
  const settings = { ...DEFAULT_PREFERENCES, ...preferences };
  const chat = new Chat({ conversation, heading: () => ({ title: 'Checkout QA', context: 'mini / checkout' }), speaker: () => 'Qwen', preferences: () => settings, writes: () => writes,
    notice: () => notice, replyLabel: () => 'Reply', backLabel: 'Back', reply: note('reply'), more: note('more'), request: note('request'), older: note('older'), load: note('load'), inspect: note('inspect'), closed: note('closed') });
  const at = surface();
  const press = (...inputs) => inputs.map((input) => chat.input(input, 0, at));
  const add = (...added) => conversation.apply({ batch: { items: added } });
  return { conversation, chat, calls, settings, press, add, paint: (view = at) => frame(chat, view), focus: () => chat.focused(at) };
}
const top = (painted) => painted.drawn[2].text;

test('from the end, Down then Select replies, and three Downs then Select opens More', () => {
  const { press, calls } = reader();
  press('down', 'select');
  assert.deepEqual(calls, [['reply']]);
  const other = reader();
  other.press('down', 'down', 'down', 'select');
  assert.deepEqual(other.calls, [['more']]);
});

test('Back leaves the bar first, then the chat', () => {
  const { press, chat } = reader();
  assert.deepEqual(press('down', 'back', 'back'), [true, true, false]);
  assert.equal(chat.bar, undefined);
});

test('tools arrive folded, open alone, and never fetch by themselves', () => {
  const { chat, press, paint, calls, add, focus } = reader();
  assert.match(paint().text, /\+ deploy --dry-run · writes disabled/);
  assert.doesNotMatch(paint().text, /row 3 of the plan/);
  press('up', 'up');
  assert.equal(focus(), 'x2');
  press('select');
  assert.match(paint().text, /row 3 of the plan/);
  add(tool('x3', 6, 'npm test', 'ok'));
  assert.equal(chat.options.conversation.isOpen('x3'), false);
  assert.equal(chat.options.conversation.isOpen('x1'), false);
  assert.deepEqual(calls, []);
  capture('chat-tool-open', paint());
});

test('Always expand opens tools the wearer has not closed', () => {
  const { conversation, settings, press } = reader(BASE, { preferences: { alwaysExpand: true } });
  assert.equal(conversation.isOpen('x1', settings.alwaysExpand), true);
  press('up', 'up');
  conversation.toggle('x1', settings.alwaysExpand);
  assert.equal(conversation.isOpen('x1', settings.alwaysExpand), false);
});

test('a held view keeps its line while events arrive, and counts only new visible ones', () => {
  const { conversation, chat, press, paint, add } = reader();
  press('up', 'up', 'select', 'down', 'down');
  const before = top(paint());
  assert.equal(conversation.position.following, false);
  add(message('a2', 6, 'assistant', 'Next'), tool('x3', 7, 'npm test', 'ok'));
  add(message('a2', 6, 'assistant', 'Next, with more words streamed in', 2));
  assert.equal(top(paint()), before);
  assert.equal(chat.labels()[BAR.Latest], '2 new ↓');
  add(message('t2', 8, 'reasoning', 'Hmm'));
  assert.equal(conversation.unread(false), 2);
});

test('older pages, replays and text size leave the held words and the count alone', () => {
  const { conversation, chat, press, paint, add } = reader();
  press('up', 'up', 'select', 'down', 'down');
  add(message('a2', 6, 'assistant', 'Next'));
  const before = top(paint());
  const older = Array.from({ length: 5 }, (_, index) => message(`o${index}`, index - 10, 'user', `Older ${index}`));
  for (let replay = 0; replay < 2; replay++) conversation.older(page(older, { hasOlder: true }));
  assert.equal(conversation.rows().length, BASE.length + 1 + older.length);
  assert.equal(top(paint()), before);
  assert.equal(chat.labels()[BAR.Latest], '1 new ↓');
  const large = paint(surface('large'));
  assert.equal(top(large), before);
  assert.deepEqual(large.out, []);
  capture('chat-large', large);
});

test('Latest returns to the end, clears the count and follows again', () => {
  const { conversation, chat, press, add } = reader();
  press('up', 'up', 'select');
  add(message('a2', 6, 'assistant', 'Next'));
  chat.bar = BAR.Latest;
  press('select');
  assert.equal(conversation.position.following, true);
  assert.equal(chat.labels()[BAR.Latest], 'Following ↓');
});

test('reading down to the end resumes following; a restored view does not', () => {
  const { conversation, press, paint } = reader();
  press('up', 'up');
  conversation.position = JSON.parse(JSON.stringify(conversation.position));
  paint();
  assert.equal(conversation.position.following, false);
  press('down', 'down');
  assert.equal(conversation.position.following, true);
});

test('a failed output read keeps the summary and leaves Retry focused in place', () => {
  const { conversation, press, paint, calls, focus } = reader();
  press('up', 'up', 'select');
  while (focus() !== 'x2/load') press('down');
  press('select');
  assert.deepEqual(calls, [['load', 'x2']]);
  conversation.full.set('x2', { state: 'failed', error: 'No answer from this computer' });
  conversation.version++;
  assert.match(paint().text, /Retry · No answer/);
  assert.equal(focus(), 'x2/load');
  capture('chat-retry', paint());
  conversation.full.set('x2', { state: 'ready', text: rows + '\nlast row' });
  conversation.version++;
  assert.equal(focus(), 'x2');
  assert.equal(conversation.position.following, false);
});

test('an unconfirmed reply stays one row and says not to resend', () => {
  const write = { id: 'op', hostId: 'mini', target: SESSION, kind: 'message', text: 'Ship it', sentAt: 0, state: 'unconfirmed', doubted: true, checking: true };
  const { conversation, paint, press } = reader(BASE, { writes: [write], notice: 'Checking delivery… Don’t resend.' });
  assert.equal(paint().text.match(/Ship it/g).length, 1);
  assert.match(paint().text, /Don’t resend/);
  capture('chat-unconfirmed', paint());
  write.state = 'received';
  conversation.apply({ batch: { items: [message('orca:op', 6, 'user', 'Ship it')], submissions: [{ clientMessageId: 'op', dispatchState: 'accepted' }] } });
  assert.equal(paint().text.match(/Ship it/g).length, 1);
  assert.match(paint().text, /Received once/);
  press('up');
});

test('hidden thinking leaves no row, and history that lost the held row says so', () => {
  const { conversation, paint } = reader(BASE, { preferences: { thinking: false } });
  assert.doesNotMatch(paint().text, /Thinking/);
  conversation.hold();
  conversation.position = { ...conversation.position, anchor: { id: 'gone', at: 0 } };
  conversation.replace(page([message('n1', 90, 'user', 'New start')], { epoch: 'e2' }));
  assert.match(paint().text, /no longer in the saved history/);
});

test('every control fits at every size', () => {
  for (const size of ['compact', 'standard', 'large']) {
    const { conversation, paint, chat, press } = reader();
    press('up', 'up');
    conversation.apply({ batch: { items: Array.from({ length: 120 }, (_, index) => message(`n${index}`, 10 + index, 'assistant', 'Neuer Eintrag mit einer ziemlich langen deutschen Beschreibung')) } });
    const painted = paint(surface(size));
    assert.deepEqual(painted.out, [], size);
    for (const label of chat.labels()) assert.ok(painted.drawn.some((entry) => entry.text === label), `${size}: ${label}`);
    capture(`chat-${size}`, painted);
  }
});
