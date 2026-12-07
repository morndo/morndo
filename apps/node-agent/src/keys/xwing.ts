// X-Wing (draft-connolly-cfrg-xwing-kem-11, 23 September 2026). Node's generateKeyPairSync ignores a seed, so the
// ML-KEM-768 half is the PKCS#8 seed: SHAKE256(sk, 96) gives d || z (64 bytes) and the X25519 scalar (32 bytes).
// The combiner is SHA3-256(ss_M || ss_X || ct_X || pk_X || XWingLabel). XWingLabel is the six bytes 5c2e2f2f5e5c.
import {
  createHash, createPrivateKey, createPublicKey, decapsulate, diffieHellman,
  type KeyObject,
} from "node:crypto";

const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex");
const PKCS8_MLKEM = Buffer.from("3054020100300b060960864801650304040204428040", "hex");
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

function der(key: KeyObject): Buffer {
  const exported = key.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(exported)) throw new Error("expected a DER public key");
  return exported;
}

function shake256(data: Uint8Array, bytes: number): Buffer {
  return createHash("shake256", { outputLength: bytes }).update(data).digest();
}

function x25519Private(raw: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
}

function x25519Public(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
}

// The 1216-byte encapsulation key, pk_M || pk_X, from the 32-byte seed.
export function xwingPublic(seed: Uint8Array): Buffer {
  if (seed.length !== 32) throw new Error("X-Wing seed is 32 bytes");
  const expanded = shake256(seed, 96);
  try {
    const mlkem = createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM, expanded.subarray(0, 64)]), format: "der", type: "pkcs8" });
    const pkM = der(createPublicKey(mlkem)).subarray(-1184);
    const pkX = der(createPublicKey(x25519Private(expanded.subarray(64, 96)))).subarray(-32);
    return Buffer.concat([pkM, pkX]);
  } finally {
    expanded.fill(0);
  }
}

// Decapsulate an X-Wing ciphertext (1088-byte ML-KEM ciphertext || 32-byte X25519 ephemeral public key).
export function xwingDecapsulate(seed: Uint8Array, ciphertext: Uint8Array): Buffer {
  if (seed.length !== 32) throw new Error("X-Wing seed is 32 bytes");
  if (ciphertext.length !== 1120) throw new Error("X-Wing ciphertext is 1120 bytes");
  const expanded = shake256(seed, 96);
  try {
    const mlkem = createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM, expanded.subarray(0, 64)]), format: "der", type: "pkcs8" });
    const pkX = der(createPublicKey(x25519Private(expanded.subarray(64, 96)))).subarray(-32);
    const ctX = ciphertext.subarray(1088);
    const ssM = decapsulate(mlkem, ciphertext.subarray(0, 1088));
    const ssX = diffieHellman({ privateKey: x25519Private(expanded.subarray(64, 96)), publicKey: x25519Public(ctX) });
    try {
      return createHash("sha3-256").update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL])).digest();
    } finally {
      ssM.fill(0);
      ssX.fill(0);
    }
  } finally {
    expanded.fill(0);
  }
}

// First 160 bits of SHA-256, five groups of eight hex digits (ADR-0052 decision 2).
export function groupedFingerprint(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest().subarray(0, 20).toString("hex");
  const groups = hex.match(/.{8}/g);
  if (!groups || groups.length !== 5) throw new Error("fingerprint");
  return groups.join(" ");
}
