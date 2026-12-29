/**
 * A wearer with four inputs, a phone and a voice, using the production Orca
 * client. Screens are read back from what they draw and from their own focus.
 */
const { OrcaClient } = require('../../.test-build/app/apps/orca/client.js');
const { DeliveryLedger } = require('../../.test-build/app/apps/orca/delivery.js');
const { Panel, ARM_MS } = require('../../.test-build/app/apps/orca/panel.js');
const { Chat } = require('../../.test-build/app/apps/orca/chat.js');
const { DEFAULT_PREFERENCES } = require('../../.test-build/app/apps/orca/preferences.js');
const { surface, frame, capture } = require('./screens.cjs');

const PRESSES_MAX = 80;

function memory(initial = '[]') { let value = initial; return { load: () => value, save: (next) => { value = next; }, get value() { return value; } }; }
function positions() { const saved = new Map(); return { load: (host, id) => saved.get(host + id), save: (host, id, position) => saved.set(host + id, JSON.parse(JSON.stringify(position))) }; }

/** `hosts` is filled in by the caller; each needs this ledger, so build it first. */
function wearer({ hosts, ledger = new DeliveryLedger(memory()), preferences = {}, size = 'standard' }) {
  const drafts = new Map(), tasks = [], settings = { ...DEFAULT_PREFERENCES, ...preferences }, at = surface(size);
  let now = Date.now(), dictating = 0;
  const client = new OrcaClient({ hosts: () => hosts, ledger, preferences: () => settings, now: () => now, changed() {}, dictate: () => { dictating++; }, phone: (task) => tasks.push(task),
    drafts: { load: (key) => drafts.get(key) && { ...drafts.get(key) }, save: (key, draft) => draft ? drafts.set(key, draft) : drafts.delete(key) } });
  /** Separate gestures, each a little after the last. */
  const press = (...inputs) => { for (const input of inputs) { now += ARM_MS + 50; client.refresh(); client.input(input, now, at); } };
  /** The same instant again: a bounce, or a held key. */
  const bounce = (input) => client.input(input, now, at);
  const read = () => { client.refresh(); const painted = frame(client, at); if (painted.out.length) throw Error('Drawn outside the surface: ' + JSON.stringify(painted.out[0])); return painted.text; };
  const focused = () => client.top instanceof Panel ? client.top.current.actions.find((action) => action.id === client.top.focused)?.label : client.top instanceof Chat ? client.top.bar === undefined ? client.top.focused(at) : client.top.labels()[client.top.bar] : client.home.current()?.label;
  /** Move focus to a choice by its words, using Up and Down. */
  const to = (match) => {
    read();
    for (const direction of ['down', 'up']) for (let presses = 0; presses < PRESSES_MAX; presses++) { if (focused()?.match(match)) return; press(direction); }
    throw Error(`No ${match} on:\n${read()}`);
  };
  /** Reach a stop on a chat's bottom bar. */
  const bar = (label) => {
    for (let presses = 0; presses < PRESSES_MAX && focused() !== label; presses++) press(client.top.bar === undefined || client.top.labels().indexOf(label) > client.top.bar ? 'down' : 'up');
    if (focused() !== label) throw Error(`No ${label} on the bar:\n${read()}`);
    press('select');
  };
  return { client, press, bar, bounce, read, focused, to, tasks, drafts, settings, ledger, say: (text) => client.text(text), pick: (match) => { to(match); press('select'); }, dictating: () => dictating,
    advance: (ms) => { now += ms; }, capture: (name) => { client.refresh(); capture(name, frame(client, at)); } };
}

module.exports = { wearer, memory, positions };
