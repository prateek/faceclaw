import { fetchTextWithUserAgent } from "../../util/http";
import { relaySocket, type ResolveCell } from "./protocol/relay";
import { openSocket } from "../../native/socket";
import { secureRandom } from "../../native/secure-random";
import { OrcaRpc } from "./protocol/rpc";
import type { Offer } from "./protocol/pairing";

const resolveCell: ResolveCell = async relay => {
  const response = await fetchTextWithUserAgent(relay.directorUrl + "/v1/resolve", {
    method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 5000, dontFollowRedirects: true,
    body: JSON.stringify({ v: 1, relayHostId: relay.relayHostId, resumeToken: relay.credential.token }),
  });
  if (!response.ok) throw Error("Relay director unavailable");
  const text = await response.text();
  if (text.length > 16384) throw Error("Invalid relay assignment");
  const result = JSON.parse(text);
  if (result.v !== 1 || !Number.isSafeInteger(result.leaseExpiresAt) || result.leaseExpiresAt <= Date.now()) throw Error("Expired relay assignment");
  return result;
};

export const connectHost = (offer: Offer, closed?: (error: Error) => void, useRelay = false) => {
  const relay = useRelay ? offer.relay : undefined;
  return new OrcaRpc(offer, relay ? relaySocket(openSocket, relay, resolveCell) : openSocket,
    secureRandom, closed, relay);
};
