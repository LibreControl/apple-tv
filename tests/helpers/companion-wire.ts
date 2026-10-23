import { createCipheriv, createDecipheriv } from "node:crypto";
import { decodeOpack } from "../../src/codec/opack.js";

export function frame(type: number, payload: Buffer) {
  const header = Buffer.alloc(4);
  header[0] = type;
  header.writeUIntBE(payload.length, 1, 3);
  return Buffer.concat([header, payload]);
}
export function encrypted(payload: Buffer, key: Buffer, counter: bigint) {
  const header = frame(8, Buffer.alloc(payload.length + 16)).subarray(0, 4);
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(counter, 0);
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(header, { plaintextLength: payload.length });
  return Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
}
export function decrypt(packet: Buffer, key: Buffer, nonce: Buffer) {
  const cipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(packet.subarray(0, 4), { plaintextLength: packet.length - 20 });
  cipher.setAuthTag(packet.subarray(-16));
  return decodeOpack(
    Buffer.concat([cipher.update(packet.subarray(4, -16)), cipher.final()]),
  ) as Record<string, unknown>;
}
