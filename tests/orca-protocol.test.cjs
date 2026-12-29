// Orca's wire: pairing, the encrypted channel, the relay, and where credentials are kept. Vectors were sealed by Orca's own code.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Channel, sessionKeys, handshake } = require("../.test-build/app/apps/orca/protocol/channel");
const { fingerprint, parseOffer } = require("../.test-build/app/apps/orca/protocol/pairing");
const bytes = n => new Uint8Array(32).fill(n);
const b64 = n => Buffer.from(bytes(n)).toString("base64");
const hex = b => Buffer.from(b).toString("hex");
const ctx = { protocol: "orca-mobile-e2ee", initiator: "mobile", responder: "desktop", transport: "relay", relayHostId: "AbCdEf0123_-xyZ9" };

test("Orca 0a77c0762a7 shared mobile-e2ee-v2-fixtures transcript and HKDF", () => {
  const keys = sessionKeys(bytes(5), bytes(1), bytes(3), bytes(2), bytes(4), ctx);
  assert.equal(hex(Buffer.from(keys.hash, "base64")), "ca6385f8bbf64a223fdd59587bfb67e2373891ce9e6d85ab41df8b7a20a168e3");
  assert.equal(hex(keys.outgoing), "df17ff534df77fd3a30999f4e6200c8fcedefbb15d369301ca62c3cdfea9559a");
  assert.equal(hex(keys.incoming), "71365fcf8212a6d63caf909ee28de3c8f689682ef298a374136055e0ab1cde4a");
  assert.equal(hex(keys.id), "339ae1f2bdff63481857d2813c2f19dd1f5aa4824705d5e5daeb25dae7b9196e");
  const channel = new Channel(keys);
  assert.throws(() => channel.open(channel.seal("echo")), /Unexpected Orca frame/);
});
test("ready must echo the offer pin, nonce and transport context", () => {
  const h = handshake(b64(3), () => bytes(1));
  const ready = { type: "e2ee_ready", v: 2, desktopPublicKeyB64: b64(3), clientNonceB64: h.hello.clientNonceB64,
    desktopNonceB64: b64(4), selection: { framing: 2, payloadKinds: ["text", "binary"] }, context: h.hello.context };
  for (const change of [{ desktopPublicKeyB64: b64(4) }, { clientNonceB64: "" }, { context: ctx }, { v: 1 }])
    assert.throws(() => h.accept({ ...ready, ...change }));
  assert.ok(h.accept(ready));
});
test("pairing parser rejects runtime offers, embedded credentials and malformed keys", () => {
  const offer = { v: 2, scope: "mobile", endpoint: "ws://desk:6768", publicKeyB64: b64(3), deviceToken: "fixture" };
  const encode = v => Buffer.from(JSON.stringify(v)).toString("base64url");
  assert.equal(parseOffer("orca://pair?code=" + encode(offer)).endpoint, offer.endpoint);
  for (const change of [{ scope: "runtime" }, { publicKeyB64: "invalid" }, { endpoint: "ws://key@desk" }])
    assert.throws(() => parseOffer(encode({ ...offer, ...change })), /Invalid Orca mobile/);
});
// Sealed by mobile-e2ee-v2-framing.ts at 0a77c0762a7 using synthetic keys.
test("golden frames share a receive counter across binary and text", () => {
  const channel = new Channel({ id: bytes(3), outgoing: bytes(1), incoming: bytes(2) });
  assert.equal(channel.seal({ text: "ping" }), "AwMDAwMDAwMDAwMDAgAAAAAAAAAAAAAAOrNKNYTU+BC4mvEcRLvFxNtvhHD1pL386QV1mtejrPL2eGtaCTxo8+tcoxjfvDkEWclwOlcfEb+XyRDx5oLTeTA08SGlsCIWhw==");
  const binary = Buffer.from("AwMDAwMDAwMDAwMDAgEBAAAAAAAAAAAAXnWCR6q4soOfKNVge8GS3h+3R6DWgWGueNE+eEeU6Gnhx7ClF/dqbosPvExAahWD5Y2pv1VPOtee/QeE2rs=", "base64");
  const next = "AwMDAwMDAwMDAwMDAgEAAAAAAAAAAAABqrNfIJvSnoGGCCRlIBxEr564VQ+uIqWUMCz+N2HR7QLqvXFhQRfPDHFi3tKph6wkcyJRiwt1g9w7Mi3DjXo=";
  assert.throws(() => channel.open(next));
  const damaged = Buffer.from(binary);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => channel.open(damaged));
  assert.equal(Buffer.from(channel.open(binary)).toString(), "data");
  assert.throws(() => channel.open(binary));
  assert.equal(Buffer.from(channel.open(next)).toString(), "next");
});

const { createHash } = require("node:crypto");
const { relayOffer, relaySocket, installRelay, confirmRelay } = require("../.test-build/app/apps/orca/protocol/relay");
const pin = Buffer.alloc(32, 2);
const hostId = createHash("sha256").update(pin).digest("base64url").slice(0, 16);
const inviteToken = Buffer.alloc(32, 3).toString("base64url");
function relayInvite() {
  return { v: 1, directorUrl: "https://director.example", cellUrl: "https://one.example", relayHostId: hostId,
    assignmentEpoch: 5, e2eeFraming: 2, inviteToken, inviteExpiresAt: Date.now() + 300000 };
}
const parse = raw => relayOffer(raw, pin.toString("base64"), Date.now());
function harness(relay, resolve) {
  const sockets = [], messages = [];
  const open = (url, listener) => {
    const socket = { url, listener, sent: [], sendText(text) { this.sent.push(text); return true; }, close() {} };
    sockets.push(socket);
    return socket;
  };
  let opened = 0, errors = 0;
  const logical = relaySocket(open, relay, resolve)("", { onOpen: () => opened++, onFailure: () => errors++,
    onClosed() {}, onTextMessage: value => messages.push(value) });
  return { logical, sockets, messages, opened: () => opened, errors: () => errors };
}
const relayHello = (kind, version) => JSON.stringify({ type: "relay-hello", ok: true, credentialKind: kind,
  leaseExpiresAt: Date.now() + 60000, acceptedCredentialVersion: version });
test("relay offer binds the desktop key and validates assignment, expiry and TLS origins", () => {
  assert.equal(parse(relayInvite()).relayHostId, hostId);
  for (const change of [{ relayHostId: "wrong" }, { inviteExpiresAt: Date.now() - 1 }, { e2eeFraming: 1 },
    { assignmentEpoch: -1 }, { cellUrl: "http://one.example" }, { directorUrl: "https://user:a@director.example" }])
    assert.throws(() => parse({ ...relayInvite(), ...change }));
});
test("invite moves through the paired director, then the cell authenticates before inner E2EE opens", () => {
  const h = harness(parse(relayInvite()));
  const first = h.sockets[0]; first.listener.onFailure();
  const director = h.sockets[1]; director.listener.onOpen();
  assert.equal(director.url, "wss://director.example/v1/connect/" + hostId);
  assert.deepEqual(JSON.parse(director.sent[0]), { type: "relay-auth", v: 1, mode: "connect", credential: inviteToken });
  director.listener.onTextMessage(JSON.stringify({ type: "relay-moved", v: 1, cellUrl: "https://two.example", assignmentEpoch: 6 }));
  const moved = h.sockets[2]; assert.equal(moved.url, "wss://two.example/v1/connect/" + hostId);
  moved.listener.onOpen(); first.listener.onClosed();
  assert.equal(h.opened(), 0); moved.listener.onTextMessage(relayHello("invite")); assert.equal(h.opened(), 1);
  h.logical.sendText("sealed"); assert.equal(moved.sent[1], "sealed");
  moved.listener.onTextMessage("encrypted result"); assert.deepEqual(h.messages, ["encrypted result"]);
  h.logical.close(); moved.listener.onFailure(); assert.equal(h.errors(), 0);
});
test("a resume lookup cannot resurrect a cancelled socket or accept a different credential version", async () => {
  const relay = { ...parse(relayInvite()), credential: { kind: "resume", token: inviteToken, version: 3 } };
  let answer;
  const h = harness(relay, () => new Promise(ok => { answer = ok; }));
  h.sockets[0].listener.onFailure(); h.logical.close();
  answer({ cellUrl: "https://two.example", assignmentEpoch: 6 }); await new Promise(setImmediate);
  assert.equal(h.sockets.length, 1);
  const other = harness(relay, async () => ({ cellUrl: "https://two.example", assignmentEpoch: 6 }));
  other.sockets[0].listener.onTextMessage(relayHello("resume", 1)); await new Promise(setImmediate);
  other.sockets[1].listener.onTextMessage(relayHello("resume", 1));
  assert.equal(other.opened(), 0); assert.equal(other.errors(), 1);
});
test("lost provisioning reply recovers the committed version using the same secret", async () => {
  const relay = parse(relayInvite()), install = { reqId: "install-a", token: Buffer.alloc(32, 4).toString("base64url") };
  let installs = 0, committed = false;
  const receipt = { reqId: install.reqId, currentVersion: 2, resumeExpiresAt: Date.now() + 600000 };
  const rpc = { async call(method, params) {
    if (method === "pairing.getEndpoints") {
      assert.equal(params.installReqId, install.reqId);
      return { relay, installStatus: committed ? { state: "committed", result: receipt } : { state: "not-found" } };
    }
    assert.equal(method, "pairing.provisionRelay");
    assert.equal(params.newResumeTokenHash, createHash("sha256").update(install.token).digest("base64url"));
    installs++; committed = true; throw Error("Socket lost");
  } };
  await assert.rejects(installRelay(rpc, relay, install));
  const resumed = await installRelay(rpc, relay, install);
  assert.equal(installs, 1); assert.deepEqual(resumed.credential, { kind: "resume", token: install.token, version: 2, expires: receipt.resumeExpiresAt });
  await confirmRelay({ call: async (_, { resumeConfirmReqId }) => ({ relay, resumeConfirmation: { ...receipt, reqId: resumeConfirmReqId } }) }, resumed);
  await assert.rejects(confirmRelay({ call: async () => ({}) }, resumed), /unconfirmed/);
});

const { loader } = require("./helpers/load-typescript.cjs");

test("repair replaces one desktop credential and forgetting it preserves the other host", () => {
  const secrets = new Map(), settings = new Map();
  let writable = true;
  const store = loader({ crypto }, {
    "../../native/secure-random": { secureRandom: require("node:crypto").randomBytes },
    "../../native/ssh": {
      getSshSecret: k => secrets.get(k), setSshSecret: (k, v) => { if (writable) secrets.set(k, v); },
      removeSshSecret: k => secrets.delete(k),
    },
    "../../native/settings-store": { getStringSetting: (k, fallback) => settings.get(k) ?? fallback, setStringSetting: (k, v) => settings.set(k, v) },
    "@scure/base": require("@scure/base"), "@noble/hashes/sha256": require("@noble/hashes/sha256"),
    "./protocol/pairing": { fingerprint },
  })("app/apps/orca/hosts.ts");
  const first = { endpoint: "ws://desk", publicKeyB64: Buffer.alloc(32, 1).toString("base64"), deviceToken: "test-first-token" };
  const other = { ...first, publicKeyB64: Buffer.alloc(32, 2).toString("base64"), deviceToken: "test-second-token" };
  const old = store.saveHost(first);
  const second = store.saveHost(other);
  writable = false;
  assert.throws(() => store.saveHost(first), /save Orca credential/);
  assert.equal(store.credential(old).deviceToken, first.deviceToken);
  writable = true;
  const repaired = store.saveHost({ ...first, deviceToken: "test-repaired-token" });
  assert.equal(store.hosts().length, 2);
  assert.throws(() => store.credential(old), /unavailable/);
  assert.doesNotMatch(settings.get(store.HOSTS_KEY), /token/);
  store.forgetHost(repaired);
  assert.equal(store.hosts()[0].id, second.id);
  assert.equal(secrets.size, 1);
});
