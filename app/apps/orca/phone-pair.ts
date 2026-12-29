/** Pairing from the phone: a QR code, a pasted link, or an orca://pair link opened from elsewhere. */
import { Dialogs, inputType } from "@nativescript/core";
import { isQrScannerAvailable, scanQrCode } from "../../native/qr-scan";
import { connectHost } from "./connection";
import { finishInstall, relayInstall, saveHost } from "./hosts";
import { fingerprint, parseOffer, type Offer } from "./protocol/pairing";
import { installRelay } from "./protocol/relay";
import { PairingError } from "./protocol/rpc";

const SCAN = "Scan QR code";
const PASTE = "Paste link";
/** Enough of the fingerprint to compare by eye. */
export const FINGERPRINT_SHOWN = 12;

let showing = false;

export async function pairOrca(link?: string): Promise<void> {
  if (showing) return;
  showing = true;
  try {
    const input = link ?? await ask();
    if (input) await pair(parseOffer(input));
  } catch (error) {
    await Dialogs.alert({ title: "Not paired", message: error instanceof Error ? error.message : "Pairing failed", okButtonText: "OK" });
  } finally { showing = false; }
}

async function ask(): Promise<string | undefined> {
  const picked = isQrScannerAvailable() ? await Dialogs.action({ title: "Pair a computer", actions: [SCAN, PASTE], cancelButtonText: "Cancel" }) : PASTE;
  if (picked === SCAN) return await scanQrCode() ?? undefined;
  if (picked !== PASTE) return undefined;
  const { result, text } = await Dialogs.prompt({ title: "Pair a computer", message: "Paste the link from Orca’s Mobile settings.", inputType: inputType.password, okButtonText: "Continue", cancelButtonText: "Cancel" });
  return result ? text : undefined;
}

async function pair(offer: Offer): Promise<void> {
  const id = fingerprint(offer.publicKeyB64);
  if (!await Dialogs.confirm({ title: "Pair this computer?", message: `${offer.endpoint}\n\nFingerprint\n${id}`, okButtonText: "Pair", cancelButtonText: "Cancel" })) return;
  const { rpc, status } = await dial(offer);
  let saved = offer;
  try {
    const relay = offer.relay && await installRelay(rpc, offer.relay, relayInstall(offer));
    saved = { ...await rpc.upgradeCredential(status.capabilities ?? []), relay };
  } finally { rpc.close(); }
  // The saved credential has to work by itself, and away from this network when the offer has a relay.
  const verification = connectHost(saved, undefined, !!saved.relay);
  try { await verification.connect(); } finally { verification.close(); }
  const host = saveHost(saved, typeof status.machineName === "string" ? status.machineName : undefined);
  finishInstall(offer);
  await Dialogs.alert({ title: `Paired with ${host.label}`, message: `Fingerprint ${id.slice(0, FINGERPRINT_SHOWN)}`, okButtonText: "Done" });
}

async function dial(offer: Offer) {
  const direct = connectHost(offer);
  try { return { rpc: direct, status: await direct.connect() }; }
  catch (error) { direct.close(); if (!offer.relay || error instanceof PairingError) throw error; }
  const relay = connectHost(offer, undefined, true);
  try { return { rpc: relay, status: await relay.connect() }; }
  catch (error) { relay.close(); throw error; }
}
