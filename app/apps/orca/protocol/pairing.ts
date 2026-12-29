import { relayOffer, type Relay } from "./relay";
import type { DeviceKey } from "./device-key";
import { base64, base64urlnopad, hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";

export interface Offer {
  endpoint: string;
  relay?: Relay;
  publicKeyB64: string;
  deviceToken?: string;
  deviceKey?: DeviceKey;
  pairedDeviceId?: string;
}

export function fingerprint(key: string): string {
  return hex.encode(sha256(base64.decode(key)));
}

// Orca mobile-pairing-protocol-limits.ts. Parse without URLSearchParams in workers.
export function parseOffer(input: string): Offer {
  try {
    const raw = input.trim();
    const code = raw.replace(/^orca:\/\/pair\?code=/, "");
    if (code.length > 128 * 1024 || !/^[A-Za-z0-9_-]+$/.test(code)) throw Error();
    const v = JSON.parse(new TextDecoder().decode(base64urlnopad.decode(code)));
    if (v.v !== 2 || (v.scope !== undefined && v.scope !== "mobile") ||
        typeof v.endpoint !== "string" || v.endpoint.length > 16384 ||
        !/^wss?:\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::\d{1,5})?(?:\/[\w./~-]*)?$/i.test(v.endpoint) ||
        typeof v.deviceToken !== "string" || !v.deviceToken.length || v.deviceToken.length > 65536 ||
        typeof v.publicKeyB64 !== "string" || base64.decode(v.publicKeyB64).length !== 32 ||
        (v.pairedDeviceId !== undefined && (typeof v.pairedDeviceId !== "string" || !v.pairedDeviceId.length || v.pairedDeviceId.length > 128))) throw Error();
    return { ...(v.relay === undefined ? {} : { relay: relayOffer(v.relay, v.publicKeyB64, Date.now()) }), endpoint: v.endpoint, publicKeyB64: v.publicKeyB64, deviceToken: v.deviceToken, pairedDeviceId: v.pairedDeviceId };
  } catch {
    throw new Error("Invalid Orca mobile pairing offer");
  }
}
