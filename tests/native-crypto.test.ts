import { describe, expect, it } from "vitest";
import {
  HapSrpClient,
  open,
  publicFromSeed,
  seal,
  sharedX25519,
  signEd25519,
  verifyEd25519,
} from "../src/protocol/crypto.js";
import {
  parseCredentials,
  serializeCredentials,
  startPairing,
  verifyPairing,
} from "../src/protocol/auth.js";
import { decodeTlv, encodeTlv } from "../src/codec/tlv.js";

const hex = (value: string) => Buffer.from(value.replace(/\s/g, ""), "hex");

describe("native authentication primitives", () => {
  it("matches RFC 8032 section 7.1 Ed25519 test 1", () => {
    const seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
    const publicKey = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    const signature = hex(
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555f b8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    );
    expect(publicFromSeed("ed25519", seed)).toEqual(publicKey);
    expect(signEd25519(seed, Buffer.alloc(0))).toEqual(signature);
    expect(() => verifyEd25519(publicKey, Buffer.alloc(0), signature)).not.toThrow();
    expect(() => verifyEd25519(publicKey, Buffer.from("altered"), signature)).toThrow();
  });

  it("matches RFC 7748 section 6.1 X25519 agreement", () => {
    const alice = hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
    const bob = hex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    expect(publicFromSeed("x25519", alice)).toEqual(
      hex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"),
    );
    expect(sharedX25519(alice, bob)).toEqual(
      hex("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742"),
    );
    expect(() => sharedX25519(alice, Buffer.alloc(32))).toThrow();
  });

  it("matches RFC 8439 section 2.8.2 authenticated encryption", () => {
    const key = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const nonce = hex("070000004041424344454647");
    const aad = hex("50515253c0c1c2c3c4c5c6c7");
    const plaintext = Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const ciphertext = hex(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc3ff4def08e4b7a9de576d26586cec64b61161ae10b594f09e26a7e902ecbd0600691",
    );
    expect(seal(key, nonce, plaintext, aad)).toEqual(ciphertext);
    expect(open(key, nonce, ciphertext, aad)).toEqual(plaintext);
    const altered = Buffer.from(ciphertext);
    altered[0] = altered[0]! ^ 1;
    expect(() => open(key, nonce, altered, aad)).toThrow();
    const alteredTag = Buffer.from(ciphertext);
    alteredTag[alteredTag.length - 1] ^= 1;
    expect(() => open(key, nonce, alteredTag, aad)).toThrow();
    const alteredNonce = Buffer.from(nonce);
    alteredNonce[0] ^= 1;
    expect(() => open(key, alteredNonce, ciphertext, aad)).toThrow();
    expect(() => open(key, nonce, ciphertext, Buffer.alloc(0))).toThrow();
    expect(() => open(key, nonce, Buffer.alloc(15))).toThrow();
  });

  it("pads eight-byte pairing nonces with four leading zero bytes", () => {
    const key = Buffer.alloc(32, 0x42);
    const nonce = Buffer.from("PS-Msg05");
    const paddedNonce = Buffer.concat([Buffer.alloc(4), nonce]);
    const plaintext = Buffer.from("pairing identity");
    const ciphertext = seal(key, nonce, plaintext);
    expect(ciphertext).toEqual(seal(key, paddedNonce, plaintext));
    expect(open(key, nonce, ciphertext)).toEqual(plaintext);
    expect(() => seal(key, Buffer.alloc(7), plaintext)).toThrow("nonce");
  });

  it("gates SRP session keys on a correct server proof and rejects invalid public values", () => {
    const srp = new HapSrpClient(
      "1234",
      Buffer.alloc(16, 1),
      Buffer.alloc(384, 2),
      Buffer.alloc(32, 3),
    );
    expect(srp.publicKey).toHaveLength(384);
    expect(srp.proof).toHaveLength(64);
    expect(() => srp.key).toThrow("has not authenticated");
    expect(() => srp.verifyProof(Buffer.alloc(64))).toThrow("proof verification failed");
    expect(() => srp.key).toThrow();
    expect(() => new HapSrpClient("1234", Buffer.alloc(16), Buffer.alloc(384))).toThrow();
    expect(() => new HapSrpClient("1234", Buffer.alloc(16), Buffer.alloc(384, 255))).toThrow();
  });
});

describe("pairing input and authentication failures", () => {
  it("preserves the existing four-field credential serialization", () => {
    const value = `${"11".repeat(32)}:${"22".repeat(32)}:616263:646566`;
    expect(serializeCredentials(parseCredentials(value))).toBe(value);
    for (const invalid of [
      "",
      "a:b:c:d",
      value + ":00",
      value.replace("616263", "61zz"),
      value.replace("616263", ""),
    ]) {
      expect(() => parseCredentials(invalid)).toThrow();
    }
  });

  it("closes setup on invalid state or peer authentication error", async () => {
    let closes = 0;
    await expect(
      startPairing(
        async () => encodeTlv({ 6: 4 }),
        async () => {
          closes++;
        },
        "companion",
        "test",
      ),
    ).rejects.toThrow("state");
    await expect(
      startPairing(
        async () => encodeTlv({ 6: 2, 7: 2 }),
        async () => {
          closes++;
        },
        "airplay",
        "test",
      ),
    ).rejects.toThrow("authentication failed");
    expect(closes).toBe(2);
  });

  it("rejects a forged SRP proof before sending client identity", async () => {
    let exchanges = 0;
    let closes = 0;
    const session = await startPairing(
      async (payload) => {
        exchanges++;
        const state = decodeTlv(payload).get(6)![0];
        if (state === 1)
          return encodeTlv({ 6: 2, 2: Buffer.alloc(16, 1), 3: Buffer.alloc(384, 2) });
        expect(state).toBe(3);
        return encodeTlv({ 6: 4, 4: Buffer.alloc(64) });
      },
      async () => {
        closes++;
      },
      "companion",
      "test",
    );
    await expect(session.finish("1234")).rejects.toThrow("proof verification failed");
    expect(exchanges).toBe(2);
    expect(closes).toBe(1);
    await expect(session.finish("1234")).rejects.toThrow("no longer available");
  });

  it("rejects malformed verify public keys", async () => {
    const credential = `${"11".repeat(32)}:${"22".repeat(32)}:61:62`;
    await expect(
      verifyPairing(
        async () => encodeTlv({ 6: 2, 3: Buffer.alloc(31), 5: Buffer.alloc(16) }),
        credential,
        "companion",
      ),
    ).rejects.toThrow("length");
  });
});
