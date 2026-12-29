// The five destinations: identity-keyed selection, sections, folding and filters.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EMPTY_INVENTORY } = require('../.test-build/app/apps/orca/inventory.js');
const { wearer } = require('./orca/wearer.cjs');

const agent = (hostId, name, state, updatedAt, extra = {}) => ({ key: `${hostId}/session/${name}`, hostId, session: name, paneKey: `${name}:1`, workspaceId: `${hostId}-w1`, workspace: 'checkout', branch: 'main', repo: 'shop',
  name, agent: 'claude', state, preview: `${name} says`, prompt: '', tool: '', updatedAt, ...extra });
const workspace = (hostId, id, name, extra = {}) => ({ id: `${hostId}-${id}`, instance: id, repoId: 'shop', repo: 'shop', name, branch: name, path: `/${name}`, updatedAt: 0, ...extra });
function computer(id, agents, extra = {}) {
  return { id, label: id, online: true, status: 'online', problem: '', epoch: 1, threads: new Map(), steering: new Map(), requests: () => [], inventory: { ...EMPTY_INVENTORY, agents, workspaces: [workspace(id, 'w1', 'checkout')], ...extra },
    agent(key) { return this.inventory.agents.find((row) => row.key === key); } };
}
const two = () => [computer('mini', [agent('mini', 'Release', 'working', 5), agent('mini', 'Docs', 'finished', 4)]), computer('studio', [agent('studio', 'Tests', 'working', 3)])];

test('selection stays with its agent through urgent rows, reordering and a lost computer', () => {
  const hosts = two(), me = wearer({ hosts });
  me.press('down');
  assert.equal(me.focused(), 'Tests');
  hosts[0].inventory = { ...hosts[0].inventory, agents: [agent('mini', 'Urgent', 'waiting', 9), ...hosts[0].inventory.agents] };
  assert.equal(me.focused(), 'Tests');
  hosts[1].online = false; hosts[1].status = 'offline'; hosts[1].problem = 'Disconnected';
  assert.equal(me.focused(), 'Tests');
  assert.match(me.read(), /studio is offline\. Last seen/);
  me.capture('home-two-hosts');
});

test('a selected row that disappears keeps its slot and opens nothing', () => {
  const hosts = two(), me = wearer({ hosts });
  me.press('down');
  hosts[1].inventory = { ...hosts[1].inventory, agents: [] };
  assert.match(me.read(), /No longer here/);
  me.press('select');
  assert.equal(me.client.depth, 1);
  me.press('up');
  assert.equal(me.focused(), 'Release');
  assert.doesNotMatch(me.read(), /No longer here/);
});

test('sections are reached from either end of the list, and each remembers its row', () => {
  const me = wearer({ hosts: two() });
  me.press('down', 'up', 'up');
  assert.equal(me.client.home.strip, 0);
  me.press('down', 'down', 'select');
  assert.equal(me.client.home.section, 'projects');
  me.press('down');
  const kept = me.focused();
  me.press('back');
  assert.equal(me.client.home.section, 'active');
  me.client.home.show('projects');
  assert.equal(me.focused(), kept);
});

test('a project folds, and a child workspace opens and returns to its row', () => {
  const hosts = [computer('mini', [], { workspaces: [workspace('mini', 'w1', 'checkout'), workspace('mini', 'w2', 'checkout-fix', { parentId: 'mini-w1' })] })], me = wearer({ hosts });
  me.client.home.show('projects');
  me.press('down', 'down');
  assert.equal(me.focused(), 'checkout-fix');
  me.press('select');
  assert.equal(me.client.depth, 2);
  me.press('back');
  assert.equal(me.focused(), 'checkout-fix');
  me.press('up', 'up', 'select');
  assert.equal(me.client.home.rows().length, 1);
});

test('Back clears a search before anything else, then returns to the first section, then leaves', () => {
  const hosts = two(), me = wearer({ hosts });
  me.client.home.show('threads');
  me.client.home.filter = { text: 'release' };
  me.press('back');
  assert.equal(me.client.home.filter.text, '');
  assert.equal(me.client.home.section, 'threads');
  me.press('back');
  assert.equal(me.client.home.section, 'active');
  assert.equal(me.client.input('back', Date.now(), require('./orca/screens.cjs').surface()), false);
});

test('one computer or a spoken search narrows every section', () => {
  const me = wearer({ hosts: two() });
  me.press('up', 'up', 'select');
  me.pick(/^Say what to find/);
  assert.equal(me.dictating(), 1);
  me.say('tests');
  assert.deepEqual(me.client.home.rows().map((row) => row.label), ['Tests']);
});

test('with no computer paired, the only thing to do is pair one on the phone', () => {
  const me = wearer({ hosts: [] });
  me.press('select');
  assert.equal(me.tasks[0].kind, 'pair');
});

test('Home stays inside the display at every size, with long names', () => {
  for (const size of ['compact', 'standard', 'large']) for (const list of ['narrow', 'balanced', 'wide']) {
    const hosts = two();
    hosts[0].inventory.agents[0].name = 'Rechtsschutzversicherungsgesellschaften migrieren';
    const me = wearer({ hosts, size, preferences: { list } });
    me.read();
    me.press('up'); me.read();
    if (list === 'balanced') me.capture(`home-${size}`);
  }
});
