import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { decodeTlv, encodeTlv } from "../codec/tlv.js";
import { encodeOpack } from "../codec/opack.js";
import {
  HapSrpClient,
  hkdf,
  open,
  publicFromSeed,
  requireLength,
  seal,
  sharedX25519,
  signEd25519,
  verifyEd25519,
} from "./crypto.js";

export type Credentials = { ltpk: Buffer; ltsk: Buffer; atvId: Buffer; clientId: Buffer };
export type PairingExchange = (payload: Buffer) => Promise<Buffer>;
export type PairingSession = { finish(pin: string): Promise<string>; close(): Promise<void> };

export function parseCredentials(value: string): Credentials {
  const parts = value.split(":");
  if (parts.length !== 4 || parts.some((part) => !/^(?:[a-fA-F0-9]{2})+$/.test(part))) {
    throw new Error("Invalid credentials: expected four nonempty hex fields");
  }
  const [ltpk, ltsk, atvId, clientId] = parts.map((part) => Buffer.from(part, "hex"));
  requireLength(ltpk!, 32, "credential public key");
  requireLength(ltsk!, 32, "credential private key");
  if (atvId!.length > 255 || clientId!.length > 255)
    throw new Error("Invalid credential identifier length");
  return { ltpk: ltpk!, ltsk: ltsk!, atvId: atvId!, clientId: clientId! };
}

export function serializeCredentials(value: Credentials): string {
  const serialized = [value.ltpk, value.ltsk, value.atvId, value.clientId]
    .map((part) => part.toString("hex"))
    .join(":");
  parseCredentials(serialized);
  return serialized;
}

function field(tlv: Map<number, Buffer>, type: number, length?: number): Buffer {
  const value = tlv.get(type);
  if (!value || value.length === 0) throw new Error(`Missing pairing field ${type}`);
  if (length !== undefined) requireLength(value, length, `pairing field ${type}`);
  return value;
}
function response(payload: Buffer, state: number): Map<number, Buffer> {
  const tlv = decodeTlv(payload);
  const error = tlv.get(7);
  if (error) throw new Error(`Pairing authentication failed (error ${error[0] ?? "unknown"})`);
  if (field(tlv, 6, 1)[0] !== state) throw new Error("Unexpected pairing response state");
  return tlv;
}
const nonce = (value: string) => Buffer.from(value, "ascii");

export async function startPairing(
  exchange: PairingExchange,
  close: () => Promise<void>,
  protocol: "airplay" | "companion",
  name: string,
): Promise<PairingSession> {
  let closed = false;
  let finishing = false;
  const seed = randomBytes(32);
  const clientId = Buffer.from(randomUUID());
  const publicKey = publicFromSeed("ed25519", seed);
  const closeSession = async () => {
    if (closed) return;
    closed = true;
    seed.fill(0);
    await close();
  };
  let initial: Map<number, Buffer>;
  try {
    initial = response(await exchange(encodeTlv({ 0: 0, 6: 1 })), 2);
    field(initial, 2, 16);
    field(initial, 3, 384);
  } catch (error) {
    await closeSession();
    throw error;
  }
  return {
    close: closeSession,
    async finish(pin) {
      if (closed || finishing) throw new Error("Pairing session is no longer available");
      if (!/^\d{4}$/.test(pin.trim())) throw new Error("Pairing PIN must contain four digits");
      finishing = true;
      try {
        const srp = new HapSrpClient(pin.trim(), field(initial, 2), field(initial, 3));
        const proofResponse = response(
          await exchange(encodeTlv({ 6: 3, 3: srp.publicKey, 4: srp.proof })),
          4,
        );
        srp.verifyProof(field(proofResponse, 4, 64));
        const controllerX = hkdf(
          srp.key,
          "Pair-Setup-Controller-Sign-Salt",
          "Pair-Setup-Controller-Sign-Info",
        );
        const encryptionKey = hkdf(srp.key, "Pair-Setup-Encrypt-Salt", "Pair-Setup-Encrypt-Info");
        const signature = signEd25519(seed, Buffer.concat([controllerX, clientId, publicKey]));
        const identity: Record<number, Buffer> = { 1: clientId, 3: publicKey, 10: signature };
        if (name) identity[17] = encodeOpack({ name });
        const encrypted = seal(encryptionKey, nonce("PS-Msg05"), encodeTlv(identity));
        const final = response(await exchange(encodeTlv({ 6: 5, 5: encrypted })), 6);
        const peer = decodeTlv(open(encryptionKey, nonce("PS-Msg06"), field(final, 5)));
        const atvId = field(peer, 1);
        const ltpk = field(peer, 3, 32);
        const accessoryX = hkdf(
          srp.key,
          "Pair-Setup-Accessory-Sign-Salt",
          "Pair-Setup-Accessory-Sign-Info",
        );
        verifyEd25519(ltpk, Buffer.concat([accessoryX, atvId, ltpk]), field(peer, 10, 64));
        // Both protocols use the same authenticated HAP credential layout.
        void protocol;
        return serializeCredentials({ ltpk, ltsk: seed, atvId, clientId });
      } finally {
        await closeSession();
      }
    },
  };
}

export async function verifyPairing(
  exchange: PairingExchange,
  credential: string,
  protocol: "airplay" | "companion",
): Promise<{ writeKey: Buffer; readKey: Buffer }> {
  const credentials = parseCredentials(credential);
  const seed = randomBytes(32);
  try {
    const publicKey = publicFromSeed("x25519", seed);
    const peer = response(await exchange(encodeTlv({ 6: 1, 3: publicKey })), 2);
    const peerPublic = field(peer, 3, 32);
    const shared = sharedX25519(seed, peerPublic);
    const encryptionKey = hkdf(shared, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info");
    const identity = decodeTlv(open(encryptionKey, nonce("PV-Msg02"), field(peer, 5)));
    const peerId = field(identity, 1);
    if (peerId.length !== credentials.atvId.length || !timingSafeEqual(peerId, credentials.atvId))
      throw new Error("Pair verification identifier mismatch");
    verifyEd25519(
      credentials.ltpk,
      Buffer.concat([peerPublic, peerId, publicKey]),
      field(identity, 10, 64),
    );
    const signature = signEd25519(
      credentials.ltsk,
      Buffer.concat([publicKey, credentials.clientId, peerPublic]),
    );
    const encrypted = seal(
      encryptionKey,
      nonce("PV-Msg03"),
      encodeTlv({ 1: credentials.clientId, 10: signature }),
    );
    response(await exchange(encodeTlv({ 6: 3, 5: encrypted })), 4);
    const salt = protocol === "companion" ? "" : "Control-Salt";
    return {
      writeKey: hkdf(
        shared,
        salt,
        protocol === "companion" ? "ClientEncrypt-main" : "Control-Write-Encryption-Key",
      ),
      readKey: hkdf(
        shared,
        salt,
        protocol === "companion" ? "ServerEncrypt-main" : "Control-Read-Encryption-Key",
      ),
    };
  } finally {
    seed.fill(0);
    credentials.ltsk.fill(0);
  }
}
