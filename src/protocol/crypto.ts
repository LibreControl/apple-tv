import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  getDiffieHellman,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

export function requireLength(value: Buffer, length: number, label: string): Buffer {
  if (value.length !== length) throw new Error(`Invalid ${label} length`);
  return value;
}

export function hkdf(
  secret: Buffer,
  salt: string | Buffer,
  info: string | Buffer,
  length = 32,
): Buffer {
  return Buffer.from(hkdfSync("sha512", secret, salt, info, length));
}

function nonce12(nonce: Buffer): Buffer {
  if (nonce.length === 12) return nonce;
  requireLength(nonce, 8, "nonce");
  return Buffer.concat([Buffer.alloc(4), nonce]);
}

export function seal(key: Buffer, nonce: Buffer, plaintext: Buffer, aad = Buffer.alloc(0)): Buffer {
  requireLength(key, 32, "ChaCha20 key");
  const cipher = createCipheriv("chacha20-poly1305", key, nonce12(nonce), { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function open(
  key: Buffer,
  nonce: Buffer,
  ciphertext: Buffer,
  aad = Buffer.alloc(0),
): Buffer {
  requireLength(key, 32, "ChaCha20 key");
  if (ciphertext.length < 16) throw new Error("Truncated authenticated ciphertext");
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce12(nonce), {
    authTagLength: 16,
  });
  decipher.setAuthTag(ciphertext.subarray(-16));
  decipher.setAAD(aad, { plaintextLength: ciphertext.length - 16 });
  return Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
}

const prefixes = {
  ed25519: { private: "302e020100300506032b657004220420", public: "302a300506032b6570032100" },
  x25519: { private: "302e020100300506032b656e04220420", public: "302a300506032b656e032100" },
};
type KeyType = keyof typeof prefixes;
function privateKey(type: KeyType, seed: Buffer) {
  requireLength(seed, 32, `${type} private key`);
  return createPrivateKey({
    key: Buffer.concat([Buffer.from(prefixes[type].private, "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
}
function publicKey(type: KeyType, raw: Buffer) {
  requireLength(raw, 32, `${type} public key`);
  return createPublicKey({
    key: Buffer.concat([Buffer.from(prefixes[type].public, "hex"), raw]),
    format: "der",
    type: "spki",
  });
}
export function publicFromSeed(type: KeyType, seed: Buffer): Buffer {
  return createPublicKey(privateKey(type, seed))
    .export({ format: "der", type: "spki" })
    .subarray(-32);
}
export function signEd25519(seed: Buffer, message: Buffer): Buffer {
  return sign(null, message, privateKey("ed25519", seed));
}
export function verifyEd25519(key: Buffer, message: Buffer, signature: Buffer): void {
  requireLength(signature, 64, "Ed25519 signature");
  if (!verify(null, message, publicKey("ed25519", key), signature))
    throw new Error("Peer signature verification failed");
}
export function sharedX25519(seed: Buffer, peer: Buffer): Buffer {
  const shared = diffieHellman({
    privateKey: privateKey("x25519", seed),
    publicKey: publicKey("x25519", peer),
  });
  if (shared.every((byte) => byte === 0)) throw new Error("Invalid X25519 shared secret");
  return shared;
}

// RFC 5054's 3072-bit group uses the RFC 3526 MODP prime and generator 5.
const prime = getDiffieHellman("modp15").getPrime();
const N = BigInt(`0x${prime.toString("hex")}`);
const G = 5n;
const SIZE = 384;
function integer(bytes: Buffer): bigint {
  return BigInt(`0x${bytes.toString("hex") || "0"}`);
}
function padded(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(SIZE * 2, "0"), "hex");
}
function hash(...values: Buffer[]): Buffer {
  const digest = createHash("sha512");
  for (const value of values) digest.update(value);
  return digest.digest();
}
function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  base = ((base % N) + N) % N;
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % N;
    base = (base * base) % N;
    exponent >>= 1n;
  }
  return result;
}
const multiplier = integer(hash(prime, padded(G)));
const identity = Buffer.from("Pair-Setup");

/** HAP SRP-6a with SHA-512. BigInt modular exponentiation is not constant time. */
export class HapSrpClient {
  readonly publicKey: Buffer;
  readonly proof: Buffer;
  private readonly sessionKey: Buffer;
  private readonly peerProof: Buffer;
  private authenticated = false;

  constructor(pin: string, salt: Buffer, serverPublic: Buffer, secret = randomBytes(32)) {
    requireLength(salt, 16, "SRP salt");
    requireLength(serverPublic, SIZE, "SRP server public key");
    requireLength(secret, 32, "SRP private exponent");
    const a = integer(secret);
    const B = integer(serverPublic);
    if (a === 0n || B <= 0n || B >= N)
      throw new Error("Invalid SRP public key or private exponent");
    this.publicKey = padded(pow(G, a));
    const x = integer(hash(salt, hash(Buffer.from(`Pair-Setup:${pin}`))));
    const u = integer(hash(this.publicKey, serverPublic));
    if (u === 0n) throw new Error("Invalid SRP scrambling parameter");
    const shared = pow(B - multiplier * pow(G, x), a + u * x);
    if (shared === 0n) throw new Error("Invalid SRP shared secret");
    this.sessionKey = hash(padded(shared));
    const xor = hash(prime);
    const generatorHash = hash(Buffer.from([5]));
    for (let index = 0; index < xor.length; index++)
      xor[index] = xor[index]! ^ generatorHash[index]!;
    this.proof = hash(xor, hash(identity), salt, this.publicKey, serverPublic, this.sessionKey);
    this.peerProof = hash(this.publicKey, this.proof, this.sessionKey);
  }

  verifyProof(proof: Buffer): void {
    requireLength(proof, 64, "SRP server proof");
    if (!timingSafeEqual(proof, this.peerProof))
      throw new Error("SRP server proof verification failed");
    this.authenticated = true;
  }

  get key(): Buffer {
    if (!this.authenticated) throw new Error("SRP server has not authenticated");
    return this.sessionKey;
  }
}
