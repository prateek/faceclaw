import nacl from "tweetnacl";
import { base64 } from "@scure/base";
import { concatBytes } from "@noble/hashes/utils";

export interface DeviceKey { seed: string; deviceId: string }
export function deviceProof(seed: string, purpose: "register" | "auth", hash: string) {
  const pair = nacl.sign.keyPair.fromSeed(base64.decode(seed));
  const message = concatBytes(new TextEncoder().encode("orca-device-proof/v1\0" + purpose + "\0"), base64.decode(hash));
  return { devicePublicKeyB64: base64.encode(pair.publicKey),
    deviceProofB64: base64.encode(nacl.sign.detached(message, pair.secretKey)) };
}
