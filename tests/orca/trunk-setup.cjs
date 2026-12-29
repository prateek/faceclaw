/** A scratch Orca host built from ORCA_CHECKOUT, paired with the production client. */
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startTrunkHost, sleep } = require('./trunk-host.cjs');
const { openSocket, random, OrcaRpc, parseOffer } = require('./trunk-client.cjs');
const { memory, positions } = require('./wearer.cjs');
const { HostSession } = require('../../.test-build/app/apps/orca/host-session.js');
const { DeliveryLedger } = require('../../.test-build/app/apps/orca/delivery.js');
const { CLIENT_CAPABILITIES } = require('../../.test-build/app/apps/orca/protocol/capabilities.js');

const CHECKOUT = process.env.ORCA_CHECKOUT;
if (!CHECKOUT) throw Error('Set ORCA_CHECKOUT to a built stablyai/orca checkout');
// Longer than the client's own limit for an answer, so a slow host is seen through to what the client makes of it.
const WAIT_MS = 20_000;

async function until(what, check) {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    let value;
    try { value = await check(); } catch (error) { value = undefined; if (Date.now() > end) throw error; }
    if (value) return value;
    if (Date.now() > end) throw Error(`Timed out waiting for ${what}`);
    await sleep(40);
  }
}

/** A socket whose replies can be lost after a request has left. */
function lossy() {
  const state = { armed: false, cut: false };
  const open = (url, listener) => {
    let deaf = false;
    const socket = openSocket(url, { ...listener, onTextMessage: (text) => { if (!deaf) listener.onTextMessage(text); }, onBinaryMessage: (bytes) => { if (!deaf) listener.onBinaryMessage?.(bytes); } });
    return { ...socket, sendText: (text) => {
      const sent = socket.sendText(text);
      if (state.armed) { state.armed = false; deaf = true; setTimeout(() => { state.cut = true; socket.close(1000, 'cut'); listener.onClosed(); }, 400); }
      return sent;
    } };
  };
  return { open, loseNextReply: () => { state.armed = true; state.cut = false; }, state };
}

/**
 * Boot a host, pair through the product transport, and reconnect with the
 * upgraded credential. `other` is a second device with the same access.
 * With `starting: false` the caller starts the session itself.
 */
async function connected(t, { id = 'mini', store = memory(), ledger = new DeliveryLedger(store), hosts = [], starting = true } = {}) {
  const began = Date.now(), orca = await startTrunkHost(CHECKOUT);
  t.after(() => orca.stop());
  t.diagnostic(`${id}: Orca checkout ${execFileSync('git', ['-C', CHECKOUT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()} at ${CHECKOUT}, ready after ${Date.now() - began} ms`);
  /** Orca's own CLI on the host; `as` runs it from one chat, the way that chat's agent would. */
  const run = (extra, args) => JSON.parse(execFileSync(orca.build.node, [path.join(orca.build.root, 'out/orcad/out/cli/index.js'), ...args, '--json'], { env: { ...orca.env, ...extra }, cwd: orca.project, encoding: 'utf8' }));
  const cli = (...args) => run({}, args), as = (session, ...args) => run({ ORCA_AGENT_SESSION_ID: session }, args);
  const paired = new OrcaRpc(parseOffer(orca.offer), openSocket, random, () => {});
  const status = await paired.connect();
  const offer = await paired.upgradeCredential(status.capabilities ?? []);
  paired.close();
  cli('repo', 'add', '--path', orca.project);
  const dial = async () => { const rpc = new OrcaRpc(offer, openSocket, random, () => {}); await rpc.connect(); await rpc.call('runtime.clientCapabilities.update', { clientCapabilities: CLIENT_CAPABILITIES }); return rpc; };
  const other = await dial(), link = lossy();
  const clock = { now: () => Date.now(), setTimeout, clearTimeout };
  const host = new HostSession({ id, label: id, ledger, positions: positions(), clock, changed() {}, dial: (closed) => new OrcaRpc(offer, link.open, random, closed) });
  hosts.push(host);
  t.after(() => { host.stop(); other.close(); });
  if (starting) { host.start(); await until('the first connection', () => host.online && host.inventory.workspaces.length); }
  return { orca, cli, as, offer, dial, other, link, store, ledger, hosts, host, chats: async () => (await other.call('session.tabs.listAll', {})).snapshots.flatMap((entry) => entry.tabs).filter((tab) => tab.type === 'agent-session') };
}

module.exports = { connected, sleep, until };
