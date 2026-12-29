/** A person at the phone's Orca page, using the production companion. Reads blocks as text and presses buttons by name. */
const { Companion } = require('../../.test-build/app/apps/orca/companion.js');
const { DEFAULT_PREFERENCES } = require('../../.test-build/app/apps/orca/preferences.js');

function phonePage(task, { connect, delivery = () => undefined, layout, computers } = {}) {
  const answers = [], asked = [];
  let left = false, saved = { ...DEFAULT_PREFERENCES }, trial;
  const page = new Companion({ task: { id: 1, from: 'Chat', ...task }, connect: connect ?? (() => Promise.reject(Error('Offline'))), changed() {}, delivery,
    answer: (answer) => answers.push(answer), leave: () => { left = true; },
    layout: layout ?? { saved: () => saved, save: (next) => { saved = next; }, trial: (next) => { trial = next; }, applied: () => saved.version },
    computers: computers ?? { list: () => [], pair() {}, forget() {} } });
  const read = () => [page.notice, ...page.blocks().map((block) => [block.label, block.text ?? block.value, block.kind === 'button' && block.disabled ? '(off)' : ''].filter(Boolean).join(': '))].filter(Boolean).join('\n');
  const find = (match, kind) => {
    const block = page.blocks().find((entry) => (kind ? entry.kind === kind : entry.kind !== 'text') && String(entry.label ?? entry.hint ?? entry.id).match(match));
    if (!block) throw Error(`No ${match} on the phone:\n${read()}`);
    return block;
  };
  const idle = async () => { while (page.busy) await new Promise((resolve) => setTimeout(resolve, 10)); };
  return { page, answers, asked, read, find, idle, get left() { return left; }, get trial() { return trial; }, get saved() { return saved; },
    open: async () => { await page.refresh(); },
    press: async (match) => { const block = find(match, 'button'); if (block.disabled) throw Error(`${block.label} is off`); if (block.confirm) asked.push(block.confirm); block.run(); await idle(); },
    fill: (match, value) => find(match, 'input').changed(value), pick: async (match, value) => { find(match, 'choice').pick(value); await idle(); } };
}

module.exports = { phonePage };
