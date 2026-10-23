import { createHash, getDiffieHellman } from "node:crypto";
import { expect } from "vitest";
import { decodeTlv, encodeTlv } from "../../src/codec/tlv.js";
import {
  hkdf,
  open,
  publicFromSeed,
  seal,
  signEd25519,
  verifyEd25519,
} from "../../src/protocol/crypto.js";

export const seed = Buffer.alloc(32, 42);
export const accessoryKey = publicFromSeed("ed25519", seed);
export const accessoryId = Buffer.from("independent-accessory");
const hash = (...parts: Buffer[]) => {
  const digest = createHash("sha512");
  for (const part of parts) digest.update(part);
  return digest.digest();
};
// Independent server-side SRP arithmetic. It derives S from the verifier, not the client formula.
export function setupPeer(
  corruptSignature = false,
  onController?: (identifier: Buffer, publicKey: Buffer) => void,
) {
  const prime = getDiffieHellman("modp15").getPrime();
  const N = BigInt(`0x${prime.toString("hex")}`);
  const bytes = (value: bigint) => Buffer.from(value.toString(16).padStart(768, "0"), "hex");
  const number = (value: Buffer) => BigInt(`0x${value.toString("hex")}`);
  const power = (base: bigint, exponent: bigint) => {
    let result = 1n;
    while (exponent) {
      if (exponent % 2n) result = (result * base) % N;
      base = (base * base) % N;
      exponent /= 2n;
    }
    return result;
  };
  const salt = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const x = number(hash(salt, hash(Buffer.from("Pair-Setup:1234"))));
  const verifier = power(5n, x);
  const b = number(Buffer.alloc(32, 19));
  const k = number(hash(prime, bytes(5n)));
  const B = bytes((k * verifier + power(5n, b)) % N);
  let sessionKey: Buffer;
  return async (payload: Buffer) => {
    const request = decodeTlv(payload);
    const state = request.get(6)![0];
    if (state === 1) return encodeTlv({ 6: 2, 2: salt, 3: B });
    if (state === 3) {
      const A = request.get(3)!;
      const u = number(hash(A, B));
      const S = power((number(A) * power(verifier, u)) % N, b);
      sessionKey = hash(bytes(S));
      const xor = hash(prime);
      const hG = hash(Buffer.from([5]));
      for (let index = 0; index < xor.length; index++) xor[index] = xor[index]! ^ hG[index]!;
      const expectedProof = hash(xor, hash(Buffer.from("Pair-Setup")), salt, A, B, sessionKey);
      if (!request.get(4)?.equals(expectedProof)) return encodeTlv({ 6: 4, 7: 2 });
      return encodeTlv({ 6: 4, 4: hash(A, expectedProof, sessionKey) });
    }
    expect(state).toBe(5);
    const encryptionKey = hkdf(sessionKey, "Pair-Setup-Encrypt-Salt", "Pair-Setup-Encrypt-Info");
    const identity = decodeTlv(open(encryptionKey, Buffer.from("PS-Msg05"), request.get(5)!));
    const controllerX = hkdf(
      sessionKey,
      "Pair-Setup-Controller-Sign-Salt",
      "Pair-Setup-Controller-Sign-Info",
    );
    verifyEd25519(
      identity.get(3)!,
      Buffer.concat([controllerX, identity.get(1)!, identity.get(3)!]),
      identity.get(10)!,
    );
    onController?.(identity.get(1)!, identity.get(3)!);
    const accessoryX = hkdf(
      sessionKey,
      "Pair-Setup-Accessory-Sign-Salt",
      "Pair-Setup-Accessory-Sign-Info",
    );
    const signature = signEd25519(seed, Buffer.concat([accessoryX, accessoryId, accessoryKey]));
    if (corruptSignature) signature[0] = signature[0]! ^ 1;
    return encodeTlv({
      6: 6,
      5: seal(
        encryptionKey,
        Buffer.from("PS-Msg06"),
        encodeTlv({ 1: accessoryId, 3: accessoryKey, 10: signature }),
      ),
    });
  };
}
