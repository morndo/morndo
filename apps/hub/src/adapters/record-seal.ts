// Sealing text (H35, ADR-0047). AES-256-GCM from node:crypto (createCipheriv with getAuthTag, setAAD; createDecipheriv
// with setAuthTag; https://nodejs.org/api/crypto.html), a fresh random 96-bit nonce per value, and additional data that
// binds the table, the row id, the column and the key id, so a value moved to another place, or re-labelled with another
// key id, does not open. The stored form is one text value `s1.<keyId>.<nonce>.<ciphertext and tag>`, base64url.
// NIST SP 800-38D: random 96-bit nonces, rotate long before 2^32 seals under one key.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { Keyring, KeyNotFound } from "./record-keys.ts";

export type SealContext = { table: string; row: string; column: string };
export const SEALED_NOTICE = "Sealed with a key this hub does not have";
const FORM = /^s1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/;
const TAG = 16;

export class SealError extends Error {
  readonly reason: "no-key" | "changed";
  constructor(reason: "no-key" | "changed", message: string) { super(message); this.name = "SealError"; this.reason = reason; }
}

export const isSealed = (value: string): boolean => FORM.test(value);
const aad = (ctx: SealContext, keyId: string) => Buffer.from([ctx.table, ctx.row, ctx.column, keyId].join("\0"), "utf8");

export class Sealer {
  readonly #ring: Keyring;
  #hmac: Buffer | null = null;
  constructor(ring: Keyring) { this.#ring = ring; }

  seal(plain: string, ctx: SealContext): string {
    const id = this.#ring.current;
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#ring.key(id), nonce, { authTagLength: TAG });
    cipher.setAAD(aad(ctx, id));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return `s1.${id}.${nonce.toString("base64url")}.${body.toString("base64url")}`;
  }

  /** The text, or a SealError: "no-key" when the key is not in the keyring, "changed" when the value or its place is not
   * the one sealed. */
  open(value: string, ctx: SealContext): string {
    const m = FORM.exec(value);
    if (!m) throw new SealError("changed", "not a sealed value");
    const [, id = "", n = "", b = ""] = m;
    let key: Buffer;
    try { key = this.#ring.key(id); } catch (e) { if (e instanceof KeyNotFound) throw new SealError("no-key", SEALED_NOTICE); throw e; }
    const nonce = Buffer.from(n, "base64url");
    const body = Buffer.from(b, "base64url");
    if (nonce.length !== 12 || body.length < TAG) throw new SealError("changed", "a sealed value is malformed");
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
      decipher.setAAD(aad(ctx, id));
      decipher.setAuthTag(body.subarray(body.length - TAG));
      return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG)), decipher.final()]).toString("utf8");
    } catch {
      throw new SealError("changed", "a sealed value did not open: it was changed or moved");
    }
  }

  /** What a reader shows: the text, the notice when the key is missing, the value as it is when it is not sealed (a row
   * an earlier build wrote), and an error when it was changed. */
  reveal(value: string, ctx: SealContext): string {
    if (!isSealed(value)) return value;
    try { return this.open(value, ctx); } catch (e) { if (e instanceof SealError && e.reason === "no-key") return SEALED_NOTICE; throw e; }
  }

  /** HMAC-SHA256 hex under a key derived by HKDF from the keyring's first key (info "morndo-record-hmac"). */
  hmac(text: string): string {
    this.#hmac ??= Buffer.from(hkdfSync("sha256", this.#ring.root(), Buffer.alloc(0), "morndo-record-hmac", 32));
    return createHmac("sha256", this.#hmac).update(text).digest("hex");
  }
}
