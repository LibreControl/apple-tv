import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeTlv, encodeTlv } from "../src/codec/tlv.js";
import {
  parseCredentials,
  serializeCredentials,
  startPairing,
  verifyPairing,
} from "../src/protocol/auth.js";
import {
  hkdf,
  open,
  publicFromSeed,
  seal,
  sharedX25519,
  signEd25519,
  verifyEd25519,
} from "../src/protocol/crypto.js";
import { accessoryId, accessoryKey, seed, setupPeer } from "./helpers/auth-peer.js";

describe("authenticated native exchanges", () => {
  it("matches independent RFC 5869 extract/expand HMAC-SHA512 calculation", () => {
    const ikm = Buffer.alloc(22, 0x0b);
    const salt = Buffer.from("000102030405060708090a0b0c", "hex");
    const info = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");
    const prk = createHmac("sha512", salt).update(ikm).digest();
    const block1 = createHmac("sha512", prk)
      .update(info)
      .update(Buffer.from([1]))
      .digest();
    const block2 = createHmac("sha512", prk)
      .update(block1)
      .update(info)
      .update(Buffer.from([2]))
      .digest();
    expect(hkdf(ikm, salt, info, 80)).toEqual(Buffer.concat([block1, block2]).subarray(0, 80));
  });

  it("authenticates both SRP proofs and both Ed25519 setup identities", async () => {
    let closes = 0;
    const session = await startPairing(
      setupPeer(),
      async () => {
        closes++;
      },
      "companion",
      "Native controller",
    );
    const credentials = parseCredentials(await session.finish("1234"));
    expect(credentials.ltpk).toEqual(accessoryKey);
    expect(credentials.atvId).toEqual(accessoryId);
    expect(credentials.ltsk).toHaveLength(32);
    expect(closes).toBe(1);
  });

  it("rejects a setup peer whose encrypted accessory signature is forged", async () => {
    const session = await startPairing(
      setupPeer(true),
      async () => {},
      "airplay",
      "Native controller",
    );
    await expect(session.finish("1234")).rejects.toThrow("signature verification failed");
  });

  for (const failure of ["none", "signature", "identifier", "final-state"] as const) {
    it(`verifies identity and final acknowledgement (${failure})`, async () => {
      const clientSeed = Buffer.alloc(32, 13);
      const clientId = Buffer.from("controller");
      const credential = serializeCredentials({
        ltpk: accessoryKey,
        ltsk: clientSeed,
        atvId: accessoryId,
        clientId,
      });
      const ephemeral = Buffer.alloc(32, 17);
      const peerPublic = publicFromSeed("x25519", ephemeral);
      let shared: Buffer;
      let encryptionKey: Buffer;
      let clientPublic: Buffer;
      let exchanges = 0;
      const promise = verifyPairing(
        async (payload) => {
          exchanges++;
          const request = decodeTlv(payload);
          if (request.get(6)![0] === 1) {
            clientPublic = request.get(3)!;
            shared = sharedX25519(ephemeral, clientPublic);
            encryptionKey = hkdf(shared, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info");
            const id = failure === "identifier" ? Buffer.from("other-accessory") : accessoryId;
            const signature = signEd25519(seed, Buffer.concat([peerPublic, id, clientPublic]));
            if (failure === "signature") signature[0] = signature[0]! ^ 1;
            return encodeTlv({
              6: 2,
              3: peerPublic,
              5: seal(encryptionKey, Buffer.from("PV-Msg02"), encodeTlv({ 1: id, 10: signature })),
            });
          }
          const identity = decodeTlv(open(encryptionKey, Buffer.from("PV-Msg03"), request.get(5)!));
          expect(identity.get(1)).toEqual(clientId);
          verifyEd25519(
            publicFromSeed("ed25519", clientSeed),
            Buffer.concat([clientPublic, clientId, peerPublic]),
            identity.get(10)!,
          );
          return encodeTlv({ 6: failure === "final-state" ? 2 : 4 });
        },
        credential,
        "companion",
      );
      if (failure === "none") {
        await expect(promise).resolves.toEqual({
          writeKey: hkdf(shared!, "", "ClientEncrypt-main"),
          readKey: hkdf(shared!, "", "ServerEncrypt-main"),
        });
        expect(exchanges).toBe(2);
      } else {
        await expect(promise).rejects.toThrow();
        expect(exchanges).toBe(failure === "final-state" ? 2 : 1);
      }
    });
  }
});
