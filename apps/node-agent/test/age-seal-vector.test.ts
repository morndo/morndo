// A known-answer vector for sealing a sign-in code to one age X25519 recipient (ADR-0039, FL14). The vector is built here
// from node:crypto alone, following age-encryption.org/v1, so it proves itself independently of any library: the node's
// own opener (age-encryption's Decrypter, as src/signin/runner.ts uses it) opens it to the code. The Mac app's sealer
// (apps/mac/MorndoTests/AgeSealTests.swift) must produce these very bytes from the same seeds.
import {
  createCipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Decrypter } from "age-encryption";
import { describe, expect, it } from "vitest";

const vector = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../mac/MorndoTests/Fixtures/age-seal-vector.json"), "utf8"),
) as {
  identitySeed: string; ephemeralSeed: string; fileKeySeed: string; payloadNonceSeed: string;
  code: string; recipient: string; sealed: string;
};

const sha = (seed: string, length = 32): Buffer => createHash("sha256").update(seed).digest().subarray(0, length);
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64").replace(/=+$/, "");
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: string): Buffer =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));

const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const privateKey = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const publicOf = (raw: Buffer): Buffer =>
  createPublicKey(privateKey(raw)).export({ format: "der", type: "spki" }).subarray(-32);

// Bech32 (BIP 173), as age encodes keys.
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk >>> 0;
}
function bech32(hrp: string, data: Buffer): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of data) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; words.push((acc >>> bits) & 31); }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const hrpValues = Array.from(hrp, (c) => c.charCodeAt(0));
  const expanded = [...hrpValues.map((c) => c >>> 5), 0, ...hrpValues.map((c) => c & 31)];
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

function seal(): { file: Buffer; recipient: string; identity: string } {
  const identitySecret = sha(vector.identitySeed);
  const recipientKey = publicOf(identitySecret);
  const ephemeralSecret = sha(vector.ephemeralSeed);
  const ephemeralShare = publicOf(ephemeralSecret);
  const fileKey = sha(vector.fileKeySeed, 16);
  const payloadNonce = sha(vector.payloadNonceSeed, 16);

  // The one X25519 stanza: the file key wrapped under HKDF(shared secret, salt = share || recipient).
  const shared = diffieHellman({
    privateKey: privateKey(ephemeralSecret),
    publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, recipientKey]), format: "der", type: "spki" }),
  });
  const wrapKey = hkdf(shared, Buffer.concat([ephemeralShare, recipientKey]), "age-encryption.org/v1/X25519");
  const wrap = createCipheriv("chacha20-poly1305", wrapKey, Buffer.alloc(12), { authTagLength: 16 });
  const wrapped = Buffer.concat([wrap.update(fileKey), wrap.final(), wrap.getAuthTag()]);

  // The header, and its MAC over everything up to and including "---".
  const upToMac = `age-encryption.org/v1\n-> X25519 ${b64(ephemeralShare)}\n${b64(wrapped)}\n---`;
  const macKey = hkdf(fileKey, Buffer.alloc(0), "header");
  const mac = createHmac("sha256", macKey).update(upToMac).digest();
  const header = Buffer.from(`${upToMac} ${b64(mac)}\n`);

  // The payload: one chunk, the last one (its nonce ends in 0x01).
  const payloadKey = hkdf(fileKey, payloadNonce, "payload");
  const chunkNonce = Buffer.alloc(12);
  chunkNonce[11] = 1;
  const chunk = createCipheriv("chacha20-poly1305", payloadKey, chunkNonce, { authTagLength: 16 });
  const body = Buffer.concat([chunk.update(vector.code), chunk.final(), chunk.getAuthTag()]);

  return {
    file: Buffer.concat([header, payloadNonce, body]),
    recipient: bech32("age", recipientKey),
    identity: bech32("age-secret-key-", identitySecret).toUpperCase(),
  };
}

describe("the age seal vector", () => {
  it("is what age v1 gives for these seeds, and its recipient is the identity's", () => {
    const built = seal();
    expect(built.recipient).toBe(vector.recipient);
    expect(built.file.toString("base64")).toBe(vector.sealed);
  });

  it("opens, with age-encryption and the derived identity, to the code", async () => {
    const built = seal();
    const dec = new Decrypter();
    dec.addIdentity(built.identity);
    const plain = await dec.decrypt(Uint8Array.from(Buffer.from(vector.sealed, "base64")), "text");
    expect(plain).toBe(vector.code);
  });
});
