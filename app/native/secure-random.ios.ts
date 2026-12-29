import { base64urlnopad } from "@scure/base";

declare const FaceclawCrypto: any;
export function secureRandom(length: number): Uint8Array {
  const bytes = base64urlnopad.decode(String(FaceclawCrypto.randomBase64Url(length)));
  if (bytes.length !== length) throw Error("Secure random source unavailable");
  return bytes;
}
