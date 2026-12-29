import nacl from "tweetnacl";
import { base64 } from "@scure/base";
import { concatBytes } from "@noble/hashes/utils";
import { sha256 } from "@noble/hashes/sha256";
import { hkdf } from "@noble/hashes/hkdf";

const PROTOCOL = "orca-mobile-e2ee";
const VERSION = 2;
const KEY_BYTES = 32;
const utf8 = (s: string) => new TextEncoder().encode(s);
const u32 = (n: number) => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
const sized = (bytes: Uint8Array) => concatBytes(u32(bytes.length), bytes);
const kinds = ["text", "binary"];
type Context = { protocol: string; initiator: string; responder: string; transport: string; relayHostId?: string };

export function sessionKeys(shared: Uint8Array, clientKey: Uint8Array, desktopKey: Uint8Array,
  clientNonce: Uint8Array, desktopNonce: Uint8Array, context: Context) {
  // Field order and list lengths are part of mobile-e2ee-v2-contract.ts.
  const fields: Uint8Array[] = [];
  const field = (name: string, value: Uint8Array | string) => {
    fields.push(sized(utf8(name)), sized(typeof value === "string" ? utf8(value) : value));
  };
  const kindList = concatBytes(u32(kinds.length), ...kinds.map(k => sized(utf8(k))));
  field("domain", PROTOCOL + "/v2/transcript");
  for (const side of ["mobile-to-desktop", "desktop-to-mobile"]) {
    const mobile = side === "mobile-to-desktop";
    const put = (name: string, value: Uint8Array | string) => field(side + "." + name, value);
    put("type", mobile ? "e2ee_hello" : "e2ee_ready");
    put("version", u32(VERSION));
    if (mobile) {
      put("client-public-key", clientKey);
      put("client-nonce", clientNonce);
      put("capabilities.framing", concatBytes(u32(1), u32(VERSION)));
      put("capabilities.payload-kinds", kindList);
    } else {
      put("desktop-public-key", desktopKey);
      put("client-nonce-echo", clientNonce);
      put("desktop-nonce", desktopNonce);
      put("selection.framing", u32(VERSION));
      put("selection.payload-kinds", kindList);
    }
    put("context.protocol", context.protocol);
    put("context.initiator", context.initiator);
    put("context.responder", context.responder);
    put("context.transport", context.transport);
    put("context.relay-host-id", context.relayHostId ?? "");
  }
  const hash = sha256(concatBytes(...fields));
  const salt = sha256(concatBytes(utf8(PROTOCOL + "/v2/salt\0"), clientNonce, desktopNonce));
  const keys = hkdf(sha256, shared, salt, concatBytes(utf8(PROTOCOL + "/v2/session\0"), hash), 3 * KEY_BYTES);
  return { hash: base64.encode(hash), outgoing: keys.slice(0, 32), incoming: keys.slice(32, 64), id: keys.slice(64) };
}

function framePrefix(id: Uint8Array, direction: number, kind: number, counter: bigint) {
  if (counter >= 1n << 64n) throw Error("Orca frame counter exhausted");
  const count = new Uint8Array(8);
  new DataView(count.buffer).setBigUint64(0, counter);
  return {
    nonce: concatBytes(id.subarray(0, 12), Uint8Array.of(VERSION, direction, kind, 0), count),
    header: concatBytes(id, Uint8Array.of(direction, kind), count),
  };
}

export class Channel {
  private sent = 0n;
  private received = 0n;
  constructor(readonly keys: ReturnType<typeof sessionKeys>) {}

  seal(message: unknown): string {
    const { nonce, header } = framePrefix(this.keys.id, 0, 0, this.sent++);
    const box = nacl.secretbox(concatBytes(header, utf8(JSON.stringify(message))), nonce, this.keys.outgoing);
    return base64.encode(concatBytes(nonce, box));
  }

  open(data: string | Uint8Array): Uint8Array {
    const binary = typeof data !== "string";
    const frame = binary ? data : base64.decode(data);
    const { nonce, header } = framePrefix(this.keys.id, 1, Number(binary), this.received);
    if (!nacl.verify(nonce, frame.subarray(0, nonce.length))) throw Error("Unexpected Orca frame");
    const plain = nacl.secretbox.open(frame.subarray(nonce.length), nonce, this.keys.incoming);
    if (!plain || !nacl.verify(header, plain.subarray(0, header.length))) throw Error("Invalid Orca frame");
    this.received++;
    // NativeScript TextDecoder reads the whole backing buffer of a view.
    return plain.slice(header.length);
  }
}

export function handshake(pin: string, random: (n: number) => Uint8Array, relayHostId?: string) {
  const pair = nacl.box.keyPair.fromSecretKey(random(KEY_BYTES));
  const clientNonce = random(KEY_BYTES);
  const context: Context = { protocol: PROTOCOL, initiator: "mobile", responder: "desktop",
    transport: relayHostId ? "relay" : "direct", ...(relayHostId ? { relayHostId } : {}) };
  const hello = { type: "e2ee_hello", v: VERSION, clientPublicKeyB64: base64.encode(pair.publicKey),
    clientNonceB64: base64.encode(clientNonce), capabilities: { framing: [VERSION], payloadKinds: kinds }, context };
  return { hello, accept(ready: any) {
    if (ready?.type !== "e2ee_ready" || ready.v !== VERSION || ready.desktopPublicKeyB64 !== pin ||
        ready.clientNonceB64 !== hello.clientNonceB64 || ready.selection?.framing !== VERSION ||
        Object.keys(ready.selection).length !== 2 || JSON.stringify(ready.selection.payloadKinds) !== JSON.stringify(kinds) ||
        !ready.context || Object.keys(ready.context).length !== Object.keys(context).length ||
        Object.entries(context).some(([key, value]) => ready.context[key] !== value)) throw Error("Orca handshake or pinned key mismatch");
    const desktopKey = base64.decode(pin);
    const desktopNonce = base64.decode(ready.desktopNonceB64);
    if (desktopNonce.length !== KEY_BYTES || nacl.scalarMult(pair.secretKey, desktopKey).every(b => b === 0)) throw Error("Invalid Orca handshake key or nonce");
    return new Channel(sessionKeys(nacl.box.before(desktopKey, pair.secretKey), pair.publicKey, desktopKey, clientNonce, desktopNonce, context));
  } };
}
