// HPKE (RFC 9180) base mode, the half the node needs to open a transfer. LabeledExpand puts I2OSP(L, 2) first.
// An empty HKDF salt is 32 zero bytes (RFC 5869). One message, so the sequence number is 0 and the nonce is base_nonce.
import { createDecipheriv, createHmac } from "node:crypto";

export const KEM_XWING = 0x647a;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES_256_GCM = 0x0002;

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

function labeledExtract(suite: Buffer, salt: Buffer, label: string, ikm: Buffer): Buffer {
  const labeled = Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm]);
  return createHmac("sha256", salt.length === 0 ? Buffer.alloc(32) : salt).update(labeled).digest();
}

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

function baseKey(sharedSecret: Buffer, info: Buffer): { key: Buffer; baseNonce: Buffer } {
  const suite = suiteId(KEM_XWING, KDF_HKDF_SHA256, AEAD_AES_256_GCM);
  const context = Buffer.concat([
    Buffer.from([0]),
    labeledExtract(suite, Buffer.alloc(0), "psk_id_hash", Buffer.alloc(0)),
    labeledExtract(suite, Buffer.alloc(0), "info_hash", info),
  ]);
  const secret = labeledExtract(suite, sharedSecret, "secret", Buffer.alloc(0));
  try {
    return {
      key: labeledExpand(suite, secret, "key", context, 32),
      baseNonce: labeledExpand(suite, secret, "base_nonce", context, 12),
    };
  } finally {
    secret.fill(0);
  }
}

// Opens one AES-256-GCM ciphertext (body || 16-byte tag). Returns null when the tag does not match.
export function hpkeOpen(sharedSecret: Buffer, info: Buffer, aad: Buffer, ciphertext: Buffer): Buffer | null {
  if (ciphertext.length < 16) return null;
  const { key, baseNonce } = baseKey(sharedSecret, info);
  try {
    const body = ciphertext.subarray(0, -16);
    const tag = ciphertext.subarray(-16);
    const decipher = createDecipheriv("aes-256-gcm", key, baseNonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  } finally {
    key.fill(0);
    baseNonce.fill(0);
  }
}
