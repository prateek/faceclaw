import { base64, base64urlnopad } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import type { OpenSocket, OrcaRpc } from "./rpc";

// Orca mobile-relay-credential-contract.ts and mobile-relay-phone-protocol.ts.
export type Relay = { directorUrl: string; cellUrl: string; relayHostId: string; assignmentEpoch: number;
  credential: { kind: "invite"; token: string; expires: number } | { kind: "resume"; token: string; version: number; expires: number } };
export type ResolveCell = (relay: Relay) => Promise<{ cellUrl: string; assignmentEpoch: number }>;
const TEN_MINUTES_WITH_SKEW = 630000;
const origin = (s: unknown): s is string => typeof s === "string" && s.length <= 2048 &&
  /^https:\/\/(?:[a-z0-9]+(?:[.-][a-z0-9]+)*|\[[\da-f:]+\])(?::\d{1,5})?$/.test(s);
const opaque = (s: unknown) => typeof s === "string" && /^[a-zA-Z\d_-]{43}$/.test(s);
export function relayOffer(v: any, pin: string, now: number): Relay {
  const id = base64urlnopad.encode(sha256(base64.decode(pin))).slice(0, 16);
  if (v?.v !== 1 || v.e2eeFraming !== 2 || !origin(v.directorUrl) || !origin(v.cellUrl) ||
      v.relayHostId !== id || !opaque(v.inviteToken) || !Number.isSafeInteger(v.assignmentEpoch) || v.assignmentEpoch < 0 ||
      !Number.isSafeInteger(v.inviteExpiresAt) || v.inviteExpiresAt <= now || v.inviteExpiresAt > now + TEN_MINUTES_WITH_SKEW)
    throw Error("Invalid relay invite");
  return { directorUrl: v.directorUrl, cellUrl: v.cellUrl, relayHostId: id, assignmentEpoch: v.assignmentEpoch,
    credential: { kind: "invite", token: v.inviteToken, expires: v.inviteExpiresAt } };
}

function checkedMove(relay: Relay, value: any): string {
  if (!origin(value?.cellUrl) || !Number.isSafeInteger(value.assignmentEpoch) || value.assignmentEpoch < relay.assignmentEpoch)
    throw Error("Invalid relay assignment");
  return value.cellUrl;
}

export function relaySocket(open: OpenSocket, relay: Relay, resolve: ResolveCell): OpenSocket {
  return (_, listener) => {
    let live: ReturnType<OpenSocket> | undefined;
    let generation = 0, ended = false, attached = false, lookedUp = false;
    const close = () => {
      ended = true; generation++;
      live?.close(1000, "Closed");
    };
    const fail = () => { if (!ended) { close(); listener.onFailure(); } };
    const dial = (cell: string, director = false) => {
      const ticket = ++generation;
      live?.close(1000, "Changing route");
      const current = () => !ended && ticket === generation;
      const lost = () => {
        if (!current()) return;
        if (attached || lookedUp) { fail(); return; }
        lookedUp = true;
        if (relay.credential.kind === "invite") dial(relay.directorUrl, true);
        else {
          const pending = ++generation;
          live?.close(1000, "Looking up relay");
          void resolve(relay).then(move => {
            if (!ended && generation === pending) dial(checkedMove(relay, move));
          }).catch(fail);
        }
      };
      try {
        live = open(cell.replace(/^https:/, "wss:") + "/v1/connect/" + relay.relayHostId, {
          onOpen() {
            if (current() && !live?.sendText(JSON.stringify({ type: "relay-auth", v: 1, mode: "connect", credential: relay.credential.token }))) lost();
          },
          onBinaryMessage(data) {
            if (current() && attached) listener.onBinaryMessage?.(data);
            else if (current()) fail();
          },
          onTextMessage(text) {
            if (!current()) return;
            if (attached) { listener.onTextMessage(text); return; }
            try {
              const msg = JSON.parse(text);
              if (director && msg.type === "relay-moved" && msg.v === 1 && msg.assignmentEpoch > relay.assignmentEpoch) {
                dial(checkedMove(relay, msg)); return;
              }
              if (director || msg.type !== "relay-hello" || msg.ok !== true || msg.credentialKind !== relay.credential.kind ||
                  !Number.isSafeInteger(msg.leaseExpiresAt) || msg.leaseExpiresAt <= Date.now() ||
                  (relay.credential.kind === "resume" && msg.acceptedCredentialVersion !== relay.credential.version)) { lost(); return; }
              attached = true; listener.onOpen();
            } catch { fail(); }
          },
          onClosed: lost, onFailure: lost,
        });
      } catch { lost(); }
    };
    dial(relay.cellUrl);
    return { sendText: text => attached && !ended && !!live?.sendText(text), close };
  };
}

export type Install = { reqId: string; token: string };
export async function installRelay(rpc: Pick<OrcaRpc, "call">, relay: Relay, install: Install): Promise<Relay> {
  const query = () => rpc.call("pairing.getEndpoints", { installReqId: install.reqId });
  let state = await query();
  if (state.installStatus?.state !== "committed") {
    await rpc.call("pairing.provisionRelay", { reqId: install.reqId,
      newResumeTokenHash: base64urlnopad.encode(sha256(new TextEncoder().encode(install.token))),
      ...(relay.credential.kind === "resume" ? { expectedCurrentHash: base64urlnopad.encode(sha256(new TextEncoder().encode(relay.credential.token))) } : {}) });
    state = await query();
  }
  const receipt = state.installStatus?.result;
  if (state.relay?.relayHostId !== relay.relayHostId || state.installStatus?.state !== "committed" ||
      receipt?.reqId !== install.reqId || !Number.isSafeInteger(receipt.currentVersion) || receipt.currentVersion < 1 ||
      !Number.isSafeInteger(receipt.resumeExpiresAt) || receipt.resumeExpiresAt <= Date.now()) throw Error("Relay installation unconfirmed");
  return { ...relay, cellUrl: checkedMove(relay, state.relay), assignmentEpoch: state.relay.assignmentEpoch,
    credential: { kind: "resume", token: install.token, version: receipt.currentVersion, expires: receipt.resumeExpiresAt } };
}

export async function confirmRelay(rpc: Pick<OrcaRpc, "call">, relay: Relay): Promise<void> {
  if (relay.credential.kind !== "resume") return;
  const reqId = "confirm-" + crypto.randomUUID();
  const result = await rpc.call("pairing.getEndpoints", { resumeConfirmReqId: reqId });
  const receipt = result.resumeConfirmation;
  if (!Number.isSafeInteger(receipt?.resumeExpiresAt) || result.relay?.relayHostId !== relay.relayHostId || receipt?.reqId !== reqId ||
      receipt.currentVersion !== relay.credential.version || receipt.resumeExpiresAt <= Date.now())
    throw Error("Relay resume unconfirmed");
}
