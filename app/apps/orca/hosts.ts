import { base64urlnopad } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import type { Install } from "./protocol/relay";
import { getSshSecret, removeSshSecret, setSshSecret } from "../../native/ssh";
import { secureRandom } from "../../native/secure-random";
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { fingerprint, type Offer } from "./protocol/pairing";

export const HOSTS_KEY = "orca.hosts";
export interface Host { id: string; label: string; revision: string }
export function hosts(): Host[] {
  return JSON.parse(getStringSetting(HOSTS_KEY, "[]"));
}
export function credential(host: Host): Offer {
  const value = getSshSecret("orca:" + host.revision);
  if (!value) throw Error("Orca credential unavailable. Pair again.");
  return JSON.parse(value);
}

export function saveHost(offer: Offer, name?: string): Host {
  const id = fingerprint(offer.publicKeyB64);
  const revision = crypto.randomUUID();
  const host = { id, revision, label: name?.trim() || offer.endpoint.replace(/^wss?:\/\//, "").split("/")[0] };
  const previous = hosts();
  const encoded = JSON.stringify(offer);
  setSshSecret("orca:" + revision, encoded);
  try {
    if (getSshSecret("orca:" + revision) !== encoded) throw Error("Could not save Orca credential");
    setStringSetting(HOSTS_KEY, JSON.stringify([...previous.filter(h => h.id !== id), host]));
  } catch (error) {
    removeSshSecret("orca:" + revision);
    throw error;
  }
  for (const old of previous.filter(h => h.id === id)) removeSshSecret("orca:" + old.revision);
  return host;
}
export function forgetHost(host: Host): void {
  setStringSetting(HOSTS_KEY, JSON.stringify(hosts().filter(h => h.revision !== host.revision)));
  removeSshSecret("orca:" + host.revision);
}

// Replaying a lost provision reply must use the original token and request id.
function installKey(offer: Offer): string { return "orca:install:" + fingerprint(offer.publicKeyB64); }
export function relayInstall(offer: Offer): Install {
  const key = installKey(offer);
  const digest = base64urlnopad.encode(sha256(new TextEncoder().encode(offer.deviceToken)));
  const raw = getSshSecret(key);
  const existing = raw && JSON.parse(raw);
  if (existing?.digest === digest) return existing.install;
  const install = { reqId: "install-" + crypto.randomUUID(), token: base64urlnopad.encode(secureRandom(32)) };
  const encoded = JSON.stringify({ digest, install });
  setSshSecret(key, encoded);
  if (getSshSecret(key) !== encoded) throw Error("Could not save relay credential");
  return install;
}
export function finishInstall(offer: Offer): void { if (offer.relay) removeSshSecret(installKey(offer)); }
