// The Mac's side of an API-key transfer (ADR-0052 decisions 2–6), built in the test from node:crypto so the node's
// opener can be checked before the Mac app exists. X-Wing is draft-connolly-cfrg-xwing-kem-11 (23 September 2026):
// SHAKE256 expands the 32-byte seed to 96 bytes, ML-KEM-768.KeyGen_internal takes the first 64 (d || z) and X25519 the
// last 32, and the combiner is SHA3-256(ss_M || ss_X || ct_X || pk_X || XWingLabel) with XWingLabel 5c2e2f2f5e5c.
// Node's generateKeyPairSync ignores a seed, so the ML-KEM half is imported as the PKCS#8 seed (OID 2.16.840.1.101.3.4.4.2).
// The seal is HPKE (RFC 9180) base mode: KEM id 0x647a, HKDF-SHA256, AES-256-GCM. The info and the AEAD associated
// data are the same context bytes. Both signatures cover the encapsulated key, the ciphertext and that context.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  decapsulate, diffieHellman, encapsulate, generateKeyPairSync, sign, verify,
  type KeyObject,
} from "node:crypto";

const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex");
const PKCS8_MLKEM = Buffer.from("3054020100300b060960864801650304040204428040", "hex");
const SPKI_MLKEM = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const SPKI_MLDSA = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

const KEM_XWING = 0x647a;
const KDF_HKDF_SHA256 = 0x0001;
const AEAD_AES_256_GCM = 0x0002;

export type SealedTransfer = {
  enc: string;
  ciphertext: string;
  context: string;
  mldsaPublic: string;
  p256Public: string;
  mldsaSignature: string;
  p256Signature: string;
};

export type MacKeys = {
  fingerprint: string;
  mldsaPublic: Buffer;
  p256Public: Buffer;
  sign(message: Buffer): { mldsa: Buffer; p256: Buffer };
};

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const der = (key: KeyObject): Buffer => {
  const exported = key.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(exported)) throw new Error("expected a DER public key");
  return exported;
};

function i2osp(value: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  let left = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = left & 0xff;
    left = Math.floor(left / 256);
  }
  return out;
}

function suiteId(kem: number, kdf: number, aead: number): Buffer {
  return Buffer.concat([Buffer.from("HPKE"), i2osp(kem, 2), i2osp(kdf, 2), i2osp(aead, 2)]);
}

// RFC 9180 LabeledExtract. An empty salt is HashLen zeros (RFC 5869).
function labeledExtract(suite: Buffer, salt: Buffer, label: string, ikm: Buffer): Buffer {
  const labeled = Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm]);
  return createHmac("sha256", salt.length === 0 ? Buffer.alloc(32) : salt).update(labeled).digest();
}

// RFC 9180 LabeledExpand: I2OSP(L, 2) comes first, then "HPKE-v1", the suite id, the label and the info.
function labeledExpand(suite: Buffer, prk: Buffer, label: string, info: Buffer, length: number): Buffer {
  const labeledInfo = Buffer.concat([i2osp(length, 2), Buffer.from("HPKE-v1"), suite, Buffer.from(label), info]);
  const blocks = Math.ceil(length / 32);
  let previous = Buffer.alloc(0);
  const out: Buffer[] = [];
  for (let i = 1; i <= blocks; i++) {
    previous = createHmac("sha256", prk).update(Buffer.concat([previous, labeledInfo, Buffer.from([i])])).digest();
    out.push(previous);
  }
  return Buffer.concat(out).subarray(0, length);
}

export function hpkeBaseKey(input: {
  kem: number; kdf: number; aead: number; sharedSecret: Buffer; info: Buffer; nk: number; nn: number;
}): { key: Buffer; baseNonce: Buffer } {
  const suite = suiteId(input.kem, input.kdf, input.aead);
  const context = Buffer.concat([
    Buffer.from([0]),
    labeledExtract(suite, Buffer.alloc(0), "psk_id_hash", Buffer.alloc(0)),
    labeledExtract(suite, Buffer.alloc(0), "info_hash", input.info),
  ]);
  const secret = labeledExtract(suite, input.sharedSecret, "secret", Buffer.alloc(0));
  return {
    key: labeledExpand(suite, secret, "key", context, input.nk),
    baseNonce: labeledExpand(suite, secret, "base_nonce", context, input.nn),
  };
}

function gcm(name: "aes-128-gcm" | "aes-256-gcm", key: Buffer, nonce: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv(name, key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function gcmOpen(name: "aes-128-gcm" | "aes-256-gcm", key: Buffer, nonce: Buffer, aad: Buffer, ciphertext: Buffer): Buffer {
  const body = ciphertext.subarray(0, -16);
  const tag = ciphertext.subarray(-16);
  const decipher = createDecipheriv(name, key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function hpkeSeal(input: {
  kem: number; kdf: number; aead: number; sharedSecret: Buffer; info: Buffer; aad: Buffer; plaintext: Buffer;
  nk: number; nn: number;
}): Buffer {
  const { key, baseNonce } = hpkeBaseKey(input);
  const name = input.nk === 32 ? "aes-256-gcm" : "aes-128-gcm";
  return gcm(name, key, baseNonce, input.aad, input.plaintext);
}

export function hpkeOpen(input: {
  kem: number; kdf: number; aead: number; sharedSecret: Buffer; info: Buffer; aad: Buffer; ciphertext: Buffer;
  nk: number; nn: number;
}): Buffer {
  const { key, baseNonce } = hpkeBaseKey(input);
  const name = input.nk === 32 ? "aes-256-gcm" : "aes-128-gcm";
  return gcmOpen(name, key, baseNonce, input.aad, input.ciphertext);
}

function x25519Private(raw: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
}

function x25519Public(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
}

function shake256(data: Uint8Array, bytes: number): Buffer {
  return createHash("shake256", { outputLength: bytes }).update(data).digest();
}

// The 32-byte seed expands to the ML-KEM private key and the 1216-byte public key (pk_M || pk_X).
export function xwingPublic(seed: Uint8Array): Buffer {
  if (seed.length !== 32) throw new Error("X-Wing seed is 32 bytes");
  const expanded = shake256(seed, 96);
  const mlkem = createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM, expanded.subarray(0, 64)]), format: "der", type: "pkcs8" });
  const pkM = der(createPublicKey(mlkem)).subarray(-1184);
  const pkX = der(createPublicKey(x25519Private(expanded.subarray(64, 96)))).subarray(-32);
  return Buffer.concat([pkM, pkX]);
}

export function xwingEncapsulate(pk: Uint8Array): { shared: Buffer; ciphertext: Buffer } {
  if (pk.length !== 1216) throw new Error("X-Wing public key is 1216 bytes");
  const pkM = pk.subarray(0, 1184);
  const pkX = pk.subarray(1184);
  const encapsulated = encapsulate(createPublicKey({ key: Buffer.concat([SPKI_MLKEM, pkM]), format: "der", type: "spki" }));
  const ephemeral = generateKeyPairSync("x25519");
  const ctX = der(ephemeral.publicKey).subarray(-32);
  const ssX = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519Public(pkX) });
  const shared = createHash("sha3-256").update(Buffer.concat([encapsulated.sharedKey, ssX, ctX, pkX, XWING_LABEL])).digest();
  return { shared, ciphertext: Buffer.concat([encapsulated.ciphertext, ctX]) };
}

export function xwingDecapsulate(sk: Uint8Array, ct: Uint8Array): Buffer {
  if (sk.length !== 32) throw new Error("X-Wing seed is 32 bytes");
  if (ct.length !== 1120) throw new Error("X-Wing ciphertext is 1120 bytes");
  const expanded = shake256(sk, 96);
  const mlkem = createPrivateKey({ key: Buffer.concat([PKCS8_MLKEM, expanded.subarray(0, 64)]), format: "der", type: "pkcs8" });
  const pkX = der(createPublicKey(x25519Private(expanded.subarray(64, 96)))).subarray(-32);
  const ctM = ct.subarray(0, 1088);
  const ctX = ct.subarray(1088);
  const ssM = decapsulate(mlkem, ctM);
  const ssX = diffieHellman({ privateKey: x25519Private(expanded.subarray(64, 96)), publicKey: x25519Public(ctX) });
  return createHash("sha3-256").update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL])).digest();
}

// First 160 bits of SHA-256, five groups of eight hex digits (ADR-0052 decision 2).
export function groupedFingerprint(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest().subarray(0, 20).toString("hex");
  const groups = hex.match(/.{8}/g);
  if (!groups || groups.length !== 5) throw new Error("fingerprint");
  return groups.join(" ");
}

function u16Bytes(body: Uint8Array): Buffer {
  if (body.length > 0xffff) throw new Error("field too long");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length);
  return Buffer.concat([len, Buffer.from(body)]);
}

function u16(text: string): Buffer {
  return u16Bytes(Buffer.from(text, "utf8"));
}

function u32(body: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

// The bytes that are both the HPKE info and the AEAD associated data (ADR-0052 decision 3).
export function transferContext(fields: {
  transferId: Buffer; nodeId: string; provider: string; pool: string;
  nodeFingerprint: string; macFingerprint: string; expiry: number;
}): Buffer {
  if (fields.transferId.length !== 16) throw new Error("transfer id is 16 bytes");
  const expiry = Buffer.alloc(8);
  expiry.writeBigUInt64BE(BigInt(fields.expiry));
  return Buffer.concat([
    Buffer.from("morndo-api-key/v1\0", "utf8"),
    fields.transferId,
    u16(fields.nodeId),
    u16(fields.provider),
    u16(fields.pool),
    u16(fields.nodeFingerprint),
    u16(fields.macFingerprint),
    expiry,
  ]);
}

// Length-prefixed, so a different split of the three fields cannot verify.
export function transferSignedBytes(enc: Buffer, ciphertext: Buffer, context: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from("morndo-api-key-sig/v1\0", "utf8"),
    u32(enc),
    u32(ciphertext),
    u32(context),
  ]);
}

export function transferPlaintext(body: {
  key: string; termsRevision: string; termsBy: string; ownAccount: boolean; cap: number;
}): Buffer {
  const cap = JSON.stringify(body.cap);
  const json = `{"v":1,"key":${JSON.stringify(body.key)},"termsRevision":${JSON.stringify(body.termsRevision)},"termsBy":${JSON.stringify(body.termsBy)},"ownAccount":${body.ownAccount ? "true" : "false"},"cap":${cap}}`;
  return Buffer.from(json, "utf8");
}

// ML-DSA-65 raw public key (1952 bytes) || uncompressed P-256 point (65 bytes, 0x04 || x || y).
export function makeMac(): MacKeys {
  const mldsa = generateKeyPairSync("ml-dsa-65");
  const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const mldsaSpki = der(mldsa.publicKey);
  const p256Spki = der(p256.publicKey);
  if (!mldsaSpki.subarray(0, SPKI_MLDSA.length).equals(SPKI_MLDSA) || mldsaSpki.length !== SPKI_MLDSA.length + 1952) {
    throw new Error("unexpected ML-DSA-65 public key");
  }
  if (!p256Spki.subarray(0, SPKI_P256.length).equals(SPKI_P256) || p256Spki.length !== SPKI_P256.length + 65) {
    throw new Error("unexpected P-256 public key");
  }
  const mldsaPublic = mldsaSpki.subarray(SPKI_MLDSA.length);
  const p256Public = p256Spki.subarray(SPKI_P256.length);
  if (p256Public[0] !== 4) throw new Error("P-256 public key is not uncompressed");
  return {
    fingerprint: groupedFingerprint(Buffer.concat([mldsaPublic, p256Public])),
    mldsaPublic,
    p256Public,
    sign(message) {
      return {
        mldsa: sign(null, message, mldsa.privateKey),
        p256: sign(null, message, { key: p256.privateKey, dsaEncoding: "ieee-p1363" }),
      };
    },
  };
}

export function verifyMac(mac: Pick<MacKeys, "mldsaPublic" | "p256Public">, message: Buffer, mldsaSignature: Buffer, p256Signature: Buffer): boolean {
  const mldsaKey = createPublicKey({ key: Buffer.concat([SPKI_MLDSA, mac.mldsaPublic]), format: "der", type: "spki" });
  const p256Key = createPublicKey({ key: Buffer.concat([SPKI_P256, mac.p256Public]), format: "der", type: "spki" });
  const mldsaOk = verify(null, message, mldsaKey, mldsaSignature);
  const p256Ok = verify(null, message, { key: p256Key, dsaEncoding: "ieee-p1363" }, p256Signature);
  return mldsaOk && p256Ok;
}

export type SealInput = {
  nodePublic: Uint8Array;
  mac: MacKeys;
  transferId: Buffer;
  nodeId: string;
  provider: string;
  pool: string;
  nodeFingerprint: string;
  expiry: number;
  key: string;
  termsRevision: string;
  termsBy: string;
  ownAccount: boolean;
  cap: number;
};

export function sealTransfer(input: SealInput): SealedTransfer {
  const context = transferContext({ ...input, macFingerprint: input.mac.fingerprint });
  const { shared, ciphertext: enc } = xwingEncapsulate(input.nodePublic);
  const plaintext = transferPlaintext(input);
  const ciphertext = hpkeSeal({
    kem: KEM_XWING, kdf: KDF_HKDF_SHA256, aead: AEAD_AES_256_GCM,
    sharedSecret: shared, info: context, aad: context, plaintext, nk: 32, nn: 12,
  });
  const signatures = input.mac.sign(transferSignedBytes(enc, ciphertext, context));
  if (!verifyMac(input.mac, transferSignedBytes(enc, ciphertext, context), signatures.mldsa, signatures.p256)) {
    throw new Error("the Mac signatures do not verify");
  }
  return {
    enc: b64(enc),
    ciphertext: b64(ciphertext),
    context: b64(context),
    mldsaPublic: b64(input.mac.mldsaPublic),
    p256Public: b64(input.mac.p256Public),
    mldsaSignature: b64(signatures.mldsa),
    p256Signature: b64(signatures.p256),
  };
}

// Opens a transfer with the seed, for the test's own check that the sealer and the draft agree. The node has its own opener.
export function openTransfer(seed: Uint8Array, transfer: SealedTransfer): Buffer {
  const enc = Buffer.from(transfer.enc, "base64");
  const ciphertext = Buffer.from(transfer.ciphertext, "base64");
  const context = Buffer.from(transfer.context, "base64");
  const shared = xwingDecapsulate(seed, enc);
  return hpkeOpen({
    kem: KEM_XWING, kdf: KDF_HKDF_SHA256, aead: AEAD_AES_256_GCM,
    sharedSecret: shared, info: context, aad: context, ciphertext, nk: 32, nn: 12,
  });
}

export function resign(mac: MacKeys, transfer: SealedTransfer, patch: { ciphertext?: Buffer; context?: Buffer }): SealedTransfer {
  const enc = Buffer.from(transfer.enc, "base64");
  const ciphertext = patch.ciphertext ?? Buffer.from(transfer.ciphertext, "base64");
  const context = patch.context ?? Buffer.from(transfer.context, "base64");
  const signatures = mac.sign(transferSignedBytes(enc, ciphertext, context));
  return {
    ...transfer,
    ciphertext: b64(ciphertext),
    context: b64(context),
    mldsaSignature: b64(signatures.mldsa),
    p256Signature: b64(signatures.p256),
  };
}

// "morndo-mac-intro/v1\0" || u16(node id) || u16(ML-DSA raw public key) || u16(P-256 raw public key).
// The same length prefix the transfer context uses. Both signatures cover these bytes. The node rebuilds them
// from its own node id and the public keys, and computes the fingerprint itself.
export function macIntroduction(nodeId: string, mldsa: Uint8Array, p256: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from("morndo-mac-intro/v1\0", "utf8"),
    u16(nodeId),
    u16Bytes(mldsa),
    u16Bytes(p256),
  ]);
}

export type MacIntroduction = {
  mldsaPublic: string;
  p256Public: string;
  mldsaSignature: string;
  p256Signature: string;
};

export function introduceMac(mac: MacKeys, nodeId: string): MacIntroduction {
  const body = macIntroduction(nodeId, mac.mldsaPublic, mac.p256Public);
  const signatures = mac.sign(body);
  return {
    mldsaPublic: b64(mac.mldsaPublic),
    p256Public: b64(mac.p256Public),
    mldsaSignature: b64(signatures.mldsa),
    p256Signature: b64(signatures.p256),
  };
}
