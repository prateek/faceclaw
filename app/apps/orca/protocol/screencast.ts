/** One picture of a browser page. Layout: src/shared/browser/screencast/browser-screencast-protocol.ts in stablyai/orca. */
const KIND = 0x62;
const VERSION = 1;
const OPCODE_FRAME = 1;
const HEADER_BYTES = 16;
const FORMATS: Record<number, "jpeg" | "png"> = { 1: "jpeg", 2: "png" };

export type ScreencastFrame = {
  sequence: number; format: "jpeg" | "png"; image: Uint8Array;
  /** The page's size in its own pixels, which is what clicks are given in. */
  width: number; height: number;
};

export function decodeScreencastFrame(bytes: Uint8Array): ScreencastFrame | undefined {
  if (bytes.length < HEADER_BYTES || bytes[0] !== KIND || bytes[1] !== VERSION || bytes[2] !== OPCODE_FRAME) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), format = FORMATS[bytes[3]!];
  const imageStart = HEADER_BYTES + view.getUint32(8, true);
  if (!format || view.getUint32(12, true) !== 0 || imageStart > bytes.length) return undefined;
  try {
    const { deviceWidth, deviceHeight } = JSON.parse(new TextDecoder().decode(bytes.slice(HEADER_BYTES, imageStart)));
    if (!(deviceWidth > 0) || !(deviceHeight > 0)) return undefined;
    return { sequence: view.getUint32(4, true), format, image: bytes.slice(imageStart), width: deviceWidth, height: deviceHeight };
  } catch { return undefined; }
}
