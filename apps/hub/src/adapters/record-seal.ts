// Sealing text and picture bytes (H35, ADR-0047). AES-256-GCM from node:crypto (createCipheriv with getAuthTag, setAAD; createDecipheriv
// with setAuthTag; https://nodejs.org/api/crypto.html), a fresh random 96-bit nonce per value, and additional data that
// binds the table, the row id, the column and the key id, so a value moved to another place, or re-labelled with another
// key id, does not open. The stored form is one ASCII envelope (a BLOB for pictures) `s1.<keyId>.<nonce>.<ciphertext and tag>`, base64url.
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
  readonly #hmacs = new Map<string, Buffer>();
  readonly #onUse: ((keyId: string) => void) | undefined;
  /** `onUse` hears the id of the key each seal is made under, so the store can keep the set of ids its values name. */
  constructor(ring: Keyring, onUse?: (keyId: string) => void) { this.#ring = ring; this.#onUse = onUse; }

  seal(plain: string, ctx: SealContext): string {
    return this.sealBytes(Buffer.from(plain, "utf8"), ctx).toString("ascii");
  }

  // The quota includes the key id, nonce, authentication tag and base64 expansion.
  sealedSize(length: number): number {
    return 5 + this.#ring.current.length + 16 + Math.ceil((length + TAG) * 4 / 3);
  }

  sealBytes(plain: Uint8Array, ctx: SealContext): Buffer {
    const id = this.#ring.current;
    this.#onUse?.(id);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#ring.key(id), nonce, { authTagLength: TAG });
    cipher.setAAD(aad(ctx, id));
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return Buffer.from(`s1.${id}.${nonce.toString("base64url")}.${body.toString("base64url")}`, "ascii");
  }

  /** The text, or a SealError: "no-key" when the key is not in the keyring, "changed" when the value or its place is not
   * the one sealed. */
  open(value: string, ctx: SealContext): string {
    return this.openBytes(Buffer.from(value, "utf8"), ctx).toString("utf8");
  }

  openBytes(value: Uint8Array, ctx: SealContext): Buffer {
    const m = FORM.exec(Buffer.from(value).toString("latin1"));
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
      return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG)), decipher.final()]);
    } catch {
      throw new SealError("changed", "a sealed value did not open: it was changed or moved");
    }
  }

  /** What a reader shows: the text, or the notice for any value that cannot be opened (a key this hub does not have, a value
   * that was changed or moved): a list or a page never throws for one value. Nothing is decided from how the text looks. */
  reveal(value: string, ctx: SealContext): string {
    try { return this.open(value, ctx); } catch (e) { if (e instanceof SealError) return SEALED_NOTICE; throw e; }
  }

  /** How an earlier build's plain sha256 (hex) is kept: as the HMAC of that hash, tagged `l1:`. A value recognised by its hash
   * stays recognised (the same claim hashed the old way finds it), and a copy cannot confirm a guess from it. */
  earlier(plainHex: string): string { return `l1:${this.hmac(plainHex, "earlier")}`; }

  /** HMAC-SHA256 hex under a key derived by HKDF from the keyring's first key (info "morndo-record-hmac"). A `purpose`
   * keeps the hashes of different things apart; none is the reply dedupe's. */
  hmac(text: string, purpose?: string): string {
    return this.hmacUnder(this.hmacKeyId, text, purpose);
  }

  /** The id of the key `hmac` derives from now: the keyring's first key. A digest that must be checked later keeps this id. */
  get hmacKeyId(): string { return this.#ring.rootId(); }

  /** The same HMAC under the key `keyId` names, or a SealError "no-key" when the keyring has no such key. */
  hmacUnder(keyId: string, text: string, purpose?: string): string {
    let derived = this.#hmacs.get(keyId);
    if (!derived) {
      let root: Buffer;
      try { root = this.#ring.key(keyId); } catch (e) { if (e instanceof KeyNotFound) throw new SealError("no-key", SEALED_NOTICE); throw e; }
      derived = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "morndo-record-hmac", 32));
      this.#hmacs.set(keyId, derived);
    }
    return createHmac("sha256", derived).update(purpose === undefined ? text : `${purpose}\0${text}`).digest("hex");
  }
}
