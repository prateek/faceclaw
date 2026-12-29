import { confirmRelay, type Relay } from "./relay";
import { base64, hex } from "@scure/base";
import { deviceProof } from "./device-key";
import { handshake, type Channel } from "./channel";
import type { Offer } from "./pairing";
import { decodeScreencastFrame, type ScreencastFrame } from "./screencast";

export type OpenSocket = (url: string, listener: {
  onOpen(): void; onTextMessage(text: string): void; onBinaryMessage?(data: Uint8Array): void; onClosed(): void; onFailure(): void;
}) => { sendText(text: string): boolean; close(code: number, reason: string): void };

export class PairingError extends Error {}
/** The host answered and refused. `detail` is its own text: show it to the wearer, never log it. */
export class RpcError extends Error {
  constructor(readonly code: string, readonly detail = "", readonly data?: any) { super("Orca refused the request (" + code + ")"); }
}
/** No answer came back. A write that ends this way may or may not have happened. */
export class LostReply extends Error {}
/** The request never left this phone. */
export class NotSent extends Error {}
const DEADLINE_MS = 15000;
// Orca shared/remote-runtime/protocol/protocol-version.ts.
export const CLIENT_PROTOCOL = 3;
const MIN_HOST_PROTOCOL = 2;

type Pending = { result(value: any): void; fail(error: Error): void; stream: boolean; timer?: ReturnType<typeof setTimeout> };

export class OrcaRpc {
  /** Browser pictures, for the one page this connection may be watching. */
  onFrame?: (frame: ScreencastFrame) => void;
  private requests = new Map<string, Pending>();
  private sequence = 0;
  private channel?: Channel;
  private socket?: ReturnType<OpenSocket>;
  private ended = false;
  private authorized = false;
  private rejectConnect?: (err: Error) => void;
  private deadline?: ReturnType<typeof setTimeout>;
  constructor(private readonly offer: Offer, private readonly open: OpenSocket,
    private readonly random: (length: number) => Uint8Array,
    private readonly disconnected: (err: Error) => void = () => {}, private readonly relay?: Relay) {}

  async connect(): Promise<any> {
    if (this.socket || this.ended) throw Error("Orca socket already used");
    const exchange = handshake(this.offer.publicKeyB64, this.random, this.relay?.relayHostId);
    try {
      await new Promise<void>((resolve, reject) => {
        this.rejectConnect = reject;
        this.deadline = setTimeout(() => this.close(Error("Orca connection timed out")), DEADLINE_MS);
        this.socket = this.open(this.offer.endpoint, {
          onOpen: () => { if (!this.socket?.sendText(JSON.stringify(exchange.hello))) this.close(); },
          onClosed: () => this.close(), onFailure: () => this.close(),
          onBinaryMessage: data => {
            if (this.ended) return;
            try {
              if (!this.authorized || !this.channel) throw Error();
              // Always opened, wanted or not: the frame counter is shared with text.
              const frame = decodeScreencastFrame(this.channel.open(data));
              if (frame) this.onFrame?.(frame);
            } catch { this.close(Error("Unexpected Orca binary frame")); }
          },
          onTextMessage: text => {
            if (this.ended) return;
            try {
              if (!this.channel) {
                try { this.channel = exchange.accept(JSON.parse(text)); }
                catch { throw new PairingError("Desktop identity or protocol changed. Pair again."); }
                const hash = this.channel.keys.hash, key = this.offer.deviceKey;
                const auth = key ? { deviceId: key.deviceId, deviceProofB64: deviceProof(key.seed, "auth", hash).deviceProofB64 }
                  : { deviceToken: this.offer.deviceToken };
                this.send({ type: "e2ee_auth", v: 2, transcriptHashB64: hash, ...auth });
                return;
              }
              const payload = JSON.parse(new TextDecoder().decode(this.channel.open(text)));
              if (!this.authorized) {
                if (payload.type !== "e2ee_authenticated" || payload.v !== 2 || payload.transcriptHashB64 !== this.channel.keys.hash)
                  throw new PairingError("Pairing refused. Pair this desktop again.");
                this.authorized = true;
                clearTimeout(this.deadline);
                resolve();
              } else this.receive(payload);
            } catch (err) { this.close(err instanceof PairingError ? err : Error("Invalid encrypted Orca response")); }
          },
        });
      });
      if (this.relay) await confirmRelay(this, this.relay);
      const status = await this.call("status.get");
      const { runtimeProtocolVersion: host, minCompatibleRuntimeClientVersion: min } = status;
      if (!Number.isInteger(host) || !Number.isInteger(min) || min > host || min > CLIENT_PROTOCOL)
        throw new PairingError("Update Faceclaw for this desktop");
      if (host < MIN_HOST_PROTOCOL) throw new PairingError("Update Orca on this desktop");
      return status;
    } catch (err) {
      const error = err instanceof Error ? err : Error("Orca connection failed");
      this.close(error);
      throw error;
    }
  }

  async upgradeCredential(capabilities: readonly string[]): Promise<Offer> {
    if (!this.authorized || !this.channel || this.offer.deviceKey) return this.offer;
    if (capabilities.includes("pairing.device-key.v1")) {
      const seed = base64.encode(this.random(32));
      const result = await this.call("pairing.registerDeviceKey", {
        ...deviceProof(seed, "register", this.channel.keys.hash), deviceLabel: "Faceclaw",
      });
      if (typeof result?.deviceId !== "string" || !result.deviceId) throw Error("Device registration incomplete");
      return { ...this.offer, deviceToken: undefined, deviceKey: { deviceId: result.deviceId, seed } };
    }
    if (capabilities.includes("pairing.ticket-exchange.v1")) {
      const token = hex.encode(this.random(32));
      await this.call("pairing.exchangeTicket", { deviceToken: token });
      return { ...this.offer, deviceToken: token };
    }
    return this.offer;
  }

  call(method: string, params: object = {}): Promise<any> {
    return new Promise((result, fail) => this.request(method, params, { result, fail, stream: false }));
  }

  /** `ended` gets the stream's request id, which is what Orca names a subscription by. */
  subscribe(method: string, params: object, result: (value: any) => void, fail: (error: Error) => void, ended?: (id: string) => void): () => void {
    const id = this.request(method, params, { result, fail, stream: true });
    return () => { if (this.requests.delete(id)) ended?.(id); };
  }

  private request(method: string, params: object, pending: Pending): string {
    const id = String(++this.sequence);
    if (!this.authorized || this.ended) {
      pending.fail(new NotSent("Orca disconnected"));
      return id;
    }
    this.requests.set(id, pending);
    if (!pending.stream) pending.timer = setTimeout(() => {
      this.requests.delete(id);
      pending.fail(new LostReply("Orca did not answer"));
    }, DEADLINE_MS);
    this.send({ id, method, params });
    return id;
  }

  private receive(reply: any): void {
    const request = this.requests.get(reply.id);
    if (!request) return;
    clearTimeout(request.timer);
    if (!request.stream || !reply.streaming || !reply.ok) this.requests.delete(reply.id);
    if (reply.ok === true) request.result(reply.result);
    else request.fail(new RpcError(/^[\w-]{1,80}$/.test(reply.error?.code) ? reply.error.code : "unknown",
      typeof reply.error?.message === "string" ? reply.error.message : "", reply.error?.data));
  }

  private send(value: object): void {
    try {
      if (!this.channel || !this.socket?.sendText(this.channel.seal(value))) this.close();
    } catch { this.close(); }
  }

  close(error = Error("Orca disconnected")): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.deadline);
    this.socket?.close(1000, "Closed");
    this.rejectConnect?.(error);
    for (const p of this.requests.values()) { clearTimeout(p.timer); p.fail(new LostReply(error.message)); }
    this.requests.clear();
    this.channel = undefined;
    this.disconnected(error);
  }
}
