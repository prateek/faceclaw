/** Faceclaw's own Orca protocol code over a Node socket. Needs `tsc -p tests/tsconfig.json`. */
const { randomBytes } = require("node:crypto");
const { OrcaRpc } = require("../../.test-build/app/apps/orca/protocol/rpc.js");
const { parseOffer } = require("../../.test-build/app/apps/orca/protocol/pairing.js");

const random = (length) => new Uint8Array(randomBytes(length));

/** The product's OpenSocket contract over the WebSocket built into Node. */
function openSocket(url, listener) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let closed = false;
  const finish = (fn) => { if (!closed) { closed = true; fn(); } };
  ws.onopen = () => listener.onOpen();
  ws.onmessage = ({ data }) => typeof data === "string" ? listener.onTextMessage(data) : listener.onBinaryMessage?.(new Uint8Array(data));
  ws.onclose = () => finish(() => listener.onClosed());
  ws.onerror = () => finish(() => listener.onFailure());
  return {
    sendText: (text) => { if (ws.readyState !== WebSocket.OPEN) return false; ws.send(text); return true; },
    close: (code, reason) => { closed = true; ws.close(code, reason); },
  };
}

module.exports = { openSocket, random, OrcaRpc, parseOffer };
