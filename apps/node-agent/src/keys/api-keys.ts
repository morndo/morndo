// An API key sent from the Mac (ADR-0052). The node keeps one X-Wing seed, trusts a Mac only after
// `morndo-node keys trust-mac` on this machine, and opens a transfer once. The key is then sealed to a hybrid
// age identity and recorded in the connections store. Plaintext is zeroed. It is never put in a log or an error.
import { randomBytes, timingSafeEqual, verify, createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import {
  CONNECTION_NAME, acknowledge, acknowledgeKeyPoolTerms, addKey, createKeyPool, emptyDirectory, findConnection, isKey, joinKeyPool, placeNew,
  type Actor, type Directory, type Isolation,
} from "@morndo/domain";
import { parseVendorCatalog, type VendorPreset } from "@morndo/protocol";
import { fingerprintOf } from "../../../connections/src/adapters/secret-ref.ts";
import { readPrivate, writeNew, writePrivate } from "../../../connections/src/adapters/file-mode.ts";
import { SqliteKeyPoolStore } from "../../../connections/src/adapters/key-pool-store-sqlite.ts";
import { SqliteStore } from "../../../connections/src/adapters/store-sqlite.ts";
import { ConfigError, loadConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { agentPaths } from "../paths.ts";
import { hpkeOpen } from "./hpke.ts";
import { groupedFingerprint, xwingDecapsulate as decapsulateSeed, xwingPublic } from "./xwing.ts";

export { decapsulateSeed as xwingDecapsulate };

const VERSION_WORDS = "This node needs Node 24.15 or later, built with OpenSSL 3.5 or later.";
const SKEW_MS = 2 * 60 * 1000;
const FINGERPRINT = /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/;
const SPKI_MLDSA = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const ACTOR: Actor = { kind: "principal", command: "morndo-node keys" };

export type Versions = { node: string; openssl: string };
export type KeysIo = { home: string; now?: number; versions?: Versions; log?: Logger };
export type SealedTransfer = {
  enc: string; ciphertext: string; context: string;
  mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
export type MacRemoval = {
  fingerprint: string; mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
type Refused = { ok: false; words: string };
type MacRecord = { mldsa: string; p256: string };
type Book = { pending: Record<string, MacRecord>; trusted: Record<string, MacRecord> };
type Seen = { id: string; expiry: number };
type Context = {
  id: Buffer; nodeId: string; provider: string; pool: string;
  nodeFingerprint: string; macFingerprint: string; expiry: number;
};
type Opened = {
  key: Buffer; ref: string; lastFour: string; provider: string; pool: string;
  termsRevision: string; termsBy: string; cap: number; transferId: string; expiry: number;
};

const refuse = (words: string): Refused => ({ ok: false, words });
const owner = (): number => process.getuid?.() ?? -1;
const clock = (io: KeysIo): number => io.now !== undefined && Number.isFinite(io.now) ? io.now : Date.now();

function versionAtLeast(value: string, min: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  const major = match?.[1];
  const minor = match?.[2];
  const patch = match?.[3];
  if (major === undefined || minor === undefined || patch === undefined) return false;
  const got = [Number(major), Number(minor), Number(patch)];
  for (let i = 0; i < 3; i++) {
    const left = got[i];
    const right = min[i];
    if (left === undefined || right === undefined || left !== right) return (left ?? 0) > (right ?? 0);
  }
  return true;
}

export function cryptoAllowsApiKeys(versions: Versions): { ok: true } | Refused {
  if (versionAtLeast(versions.node, [24, 15, 0]) && versionAtLeast(versions.openssl, [3, 5, 0])) return { ok: true };
  return refuse(VERSION_WORDS);
}

function versionsOf(io: KeysIo): Versions {
  return io.versions ?? { node: process.versions.node, openssl: process.versions.openssl };
}

function told(io: KeysIo, words: string): Refused {
  io.log?.warn(words);
  return refuse(words);
}

function seedPath(home: string): string {
  return join(agentPaths(home).stateDir, "xwing.key");
}

function bookPath(home: string): string {
  return join(agentPaths(home).stateDir, "macs.json");
}

function seenPath(home: string): string {
  return join(agentPaths(home).stateDir, "api-key-transfers.json");
}

function connectionsDir(home: string): string {
  return process.env.MORNDO_CONNECTIONS_HOME ?? join(home, ".config", "morndo-connections");
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(Buffer.from(readPrivate(path, owner())).toString("utf8")) as T; }
  catch { return null; }
}

function readBook(home: string): Book {
  const parsed = readJson<Book>(bookPath(home));
  const pending = parsed?.pending && typeof parsed.pending === "object" ? parsed.pending : {};
  const trusted = parsed?.trusted && typeof parsed.trusted === "object" ? parsed.trusted : {};
  return { pending, trusted };
}

function writeBook(home: string, book: Book): void {
  writePrivate(bookPath(home), Buffer.from(JSON.stringify(book)), owner());
}

function readSeen(home: string, now: number): Seen[] {
  const parsed = readJson<unknown>(seenPath(home));
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((row): row is Seen => {
    if (!row || typeof row !== "object") return false;
    const id = (row as { id?: unknown }).id;
    const expiry = (row as { expiry?: unknown }).expiry;
    return typeof id === "string" && typeof expiry === "number" && Number.isFinite(expiry) && now <= expiry + SKEW_MS;
  });
}

function remember(home: string, now: number, id: string, expiry: number): void {
  const seen = readSeen(home, now).filter(row => row.id !== id);
  seen.push({ id, expiry });
  writePrivate(seenPath(home), Buffer.from(JSON.stringify(seen)), owner());
}

function loadOrCreateSeed(home: string): Buffer {
  const path = seedPath(home);
  const uid = owner();
  if (!existsSync(path)) {
    const created = randomBytes(32);
    if (writeNew(path, created, uid)) return created;
    created.fill(0);
  }
  const bytes = Buffer.from(readPrivate(path, uid));
  if (bytes.length !== 32) {
    bytes.fill(0);
    throw new Error("The node's key file is not a 32-byte seed.");
  }
  return bytes;
}

function readSeed(home: string): Buffer | null {
  const path = seedPath(home);
  if (!existsSync(path)) return null;
  const bytes = Buffer.from(readPrivate(path, owner()));
  if (bytes.length !== 32) {
    bytes.fill(0);
    return null;
  }
  return bytes;
}

function fingerprintOfSeed(seed: Uint8Array): string {
  return groupedFingerprint(xwingPublic(seed));
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromB64(text: string): Buffer | null {
  if (text === "") return Buffer.alloc(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.length === 0 && text !== "" ? null : bytes;
}

function signedBytes(enc: Buffer, ciphertext: Buffer, context: Buffer): Buffer {
  const out: Uint8Array[] = [Buffer.from("morndo-api-key-sig/v1\0", "utf8")];
  for (const part of [enc, ciphertext, context]) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(part.length);
    out.push(len, part);
  }
  return Buffer.concat(out);
}

function signaturesMatch(mldsaRaw: Buffer, p256Raw: Buffer, message: Buffer, mldsaSig: Buffer, p256Sig: Buffer): boolean {
  const lead = p256Raw[0];
  if (mldsaRaw.length !== 1952 || p256Raw.length !== 65 || lead !== 4) return false;
  if (mldsaSig.length === 0 || p256Sig.length === 0) return false;
  try {
    const mldsaKey = createPublicKey({ key: Buffer.concat([SPKI_MLDSA, mldsaRaw]), format: "der", type: "spki" });
    const p256Key = createPublicKey({ key: Buffer.concat([SPKI_P256, p256Raw]), format: "der", type: "spki" });
    return verify(null, message, mldsaKey, mldsaSig)
      && verify(null, message, { key: p256Key, dsaEncoding: "ieee-p1363" }, p256Sig);
  } catch {
    return false;
  }
}

function sameRecord(record: MacRecord, mldsa: Buffer, p256: Buffer): boolean {
  const left = Buffer.from(record.mldsa, "base64");
  const right = Buffer.from(record.p256, "base64");
  try {
    return left.length === mldsa.length && right.length === p256.length
      && timingSafeEqual(left, mldsa) && timingSafeEqual(right, p256);
  } finally {
    left.fill(0);
    right.fill(0);
  }
}

function parseContext(bytes: Buffer): Context | null {
  const prefix = Buffer.from("morndo-api-key/v1\0", "utf8");
  if (bytes.length < prefix.length + 16 || !bytes.subarray(0, prefix.length).equals(prefix)) return null;
  let at = prefix.length;
  const id = Buffer.from(bytes.subarray(at, at + 16));
  at += 16;
  const fields: string[] = [];
  for (let n = 0; n < 5; n++) {
    if (at + 2 > bytes.length) return null;
    const len = bytes.readUInt16BE(at);
    at += 2;
    if (at + len > bytes.length) return null;
    fields.push(bytes.subarray(at, at + len).toString("utf8"));
    at += len;
  }
  if (at + 8 !== bytes.length) return null;
  const expiry = Number(bytes.readBigUInt64BE(at));
  if (!Number.isSafeInteger(expiry)) return null;
  const [nodeId, provider, pool, nodeFingerprint, macFingerprint] = fields;
  if (nodeId === undefined || provider === undefined || pool === undefined || nodeFingerprint === undefined || macFingerprint === undefined) return null;
  return { id, nodeId, provider, pool, nodeFingerprint, macFingerprint, expiry };
}

function vendorOf(id: string): VendorPreset | null {
  const path = process.env.MORNDO_CATALOG ?? join(import.meta.dirname, "../../../../packages/protocol/catalog/vendors.json");
  let parsed: VendorPreset[] | null;
  try { parsed = parseVendorCatalog(JSON.parse(readFileSync(path, "utf8"))); }
  catch { return null; }
  return parsed?.find(row => row.id === id) ?? null;
}

function readPlain(plain: Buffer): Refused | { ok: true; key: Buffer; lastFour: string; termsRevision: string; termsBy: string; cap: number } {
  let text: string;
  try { text = new TextDecoder("utf8", { fatal: true }).decode(plain); }
  catch { return refuse("The transfer could not be read."); }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return refuse("The transfer could not be read."); }
  if (!value || typeof value !== "object") return refuse("The transfer could not be read.");
  const body = value as Record<string, unknown>;
  const keyText = body.key;
  const termsRevision = body.termsRevision;
  const termsBy = body.termsBy;
  const cap = body.cap;
  if (body.v !== 1 || typeof keyText !== "string" || keyText.length < 4) return refuse("The transfer could not be read.");
  if (typeof termsRevision !== "string" || termsRevision.trim() === "" || termsRevision === "unknown") return refuse("The transfer did not name the terms you acknowledged.");
  if (typeof termsBy !== "string" || termsBy.trim() === "") return refuse("The transfer did not name who acknowledged the terms.");
  if (body.ownAccount !== true) return refuse("The transfer did not confirm the key is from your own account.");
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return refuse("The spending cap must be a positive amount.");
  const lastFour = keyText.slice(-4);
  if (!/^[!-~]{4}$/.test(lastFour)) return refuse("The transfer could not be read.");
  return { ok: true, key: Buffer.from(keyText, "utf8"), lastFour, termsRevision, termsBy: termsBy.trim(), cap };
}

// addKey refuses a second copy of the same key material. A provider with no pool still needs its own row, so the row
// is built on an empty directory (the same shape addKey writes) and appended.
function insertKey(dir: Directory, input: Parameters<typeof addKey>[1], now: number): Directory | null {
  const added = addKey(dir, input, ACTOR, now);
  if (added.ok) return added.value;
  if (added.error.problem !== "fingerprint") return null;
  const alone = addKey(emptyDirectory(), input, ACTOR, now);
  if (!alone.ok) return null;
  const created = alone.value.connections[0];
  const event = alone.value.events[0];
  if (!created || !event) return null;
  return { connections: [...dir.connections, created], events: [...dir.events, event], seq: dir.seq };
}

const PQ_IDENTITY = "AGE-SECRET-KEY-PQ-1";

async function sealToVault(dir: string, ref: string, key: Buffer): Promise<void> {
  const path = join(dir, "identity");
  const uid = owner();
  if (!existsSync(path)) {
    const created = Buffer.from(await generateHybridIdentity(), "utf8");
    const last = created[created.length - 1];
    const text = last === 0x0a ? created : Buffer.concat([created, Buffer.from("\n")]);
    try {
      if (!created.subarray(0, PQ_IDENTITY.length).equals(Buffer.from(PQ_IDENTITY))) throw new Error("age failed");
      writeNew(path, text, uid);
    } finally {
      created.fill(0);
      if (text !== created) text.fill(0);
    }
  }
  const identityBytes = Buffer.from(readPrivate(path, uid));
  try {
    const identity = identityBytes.toString("utf8").trim();
    if (!identity.startsWith(PQ_IDENTITY)) throw new Error("age identity");
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(identity));
    const sealed = await encrypter.encrypt(key);
    writePrivate(join(dir, "vault", `${ref}.age`), sealed, uid);
  } finally {
    identityBytes.fill(0);
  }
}

function storeConnection(home: string, opened: Opened, now: number): Refused | { ok: true } {
  const preset = vendorOf(opened.provider);
  const runtime = preset?.runtimes[0]?.runtime;
  if (!preset || !runtime) return refuse("This provider is not in the catalog.");
  if (opened.pool !== "" && !CONNECTION_NAME.test(opened.pool)) return refuse("The pool name is not one this node can record.");
  const isolation: Isolation = preset.isolation ?? "none";
  const dirPath = connectionsDir(home);
  const db = join(dirPath, "connections.db");
  const store = new SqliteStore(db);
  let saved: Directory;
  let name = "";
  try {
    const loaded = store.load();
    const taken = new Set(loaded.directory.connections.map(connection => connection.name));
    do { name = `k${randomBytes(6).toString("hex")}`; } while (taken.has(name) || name === opened.pool);
    const inserted = insertKey(loaded.directory, {
      name, vendor: opened.provider, runtime, isolation, floor: isolation,
      ref: opened.ref, fingerprint: fingerprintOf(opened.key),
      billing: "metered", budget: { kind: "capped", amount: opened.cap }, expiry: null,
    }, now);
    if (!inserted) return refuse("The key could not be stored.");
    const acked = acknowledge(inserted, name, preset.terms.revision, opened.termsBy, ACTOR, now);
    if (!acked.ok) return refuse("The key could not be stored.");
    const directory: Directory = {
      ...acked.value,
      connections: acked.value.connections.map(connection => connection.name === name ? Object.assign({}, connection, { ownAccount: true }) : connection),
    };
    if (!store.save(directory, placeNew(loaded.policy, name, now), loaded.version)) return refuse("The key could not be stored.");
    saved = directory;
  } finally {
    store.close();
  }
  if (opened.pool === "") return { ok: true };
  const pools = new SqliteKeyPoolStore(db);
  try {
    const names = pools.names();
    const existing = pools.load(opened.pool);
    let pool = existing.pool;
    let version = existing.version;
    if (!pool) {
      const created = createKeyPool(
        { name: opened.pool, runtime, vendor: opened.provider },
        { connections: saved.connections.map(connection => connection.name), pools: [...names.live], deleted: [...names.deleted] },
        ACTOR, now,
      );
      if (!created.ok) return refuse("The key could not be stored.");
      pool = created.value;
      version = 0;
    }
    const termed = acknowledgeKeyPoolTerms(pool, opened.termsRevision, opened.termsBy, ACTOR, now);
    if (!termed.ok) return refuse("The key could not be stored.");
    const member = findConnection(saved, name);
    if (!member || !isKey(member)) return refuse("The key could not be stored.");
    const joined = joinKeyPool(termed.value, member, { elsewhere: [] }, null, true, ACTOR, now);
    if (!joined.ok) return refuse("The key could not be stored.");
    if (!pools.save(joined.value, version)) return refuse("The key could not be stored.");
    return { ok: true };
  } finally {
    pools.close();
  }
}

function untrusted(fingerprint: string): string {
  return `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fingerprint}`;
}

async function acceptPrepared(io: KeysIo, transfer: SealedTransfer, now: number): Promise<Refused | { ok: true; lastFour: string }> {
  const enc = fromB64(transfer.enc);
  const ciphertext = fromB64(transfer.ciphertext);
  const contextBytes = fromB64(transfer.context);
  const mldsaRaw = fromB64(transfer.mldsaPublic);
  const p256Raw = fromB64(transfer.p256Public);
  const mldsaSig = fromB64(transfer.mldsaSignature);
  const p256Sig = fromB64(transfer.p256Signature);
  if (!enc || !ciphertext || !contextBytes || !mldsaRaw || !p256Raw || !mldsaSig || !p256Sig) return told(io, "The transfer could not be read.");
  const context = parseContext(contextBytes);
  if (!context) return told(io, "The transfer could not be read.");
  const macFingerprint = groupedFingerprint(Buffer.concat([mldsaRaw, p256Raw]));
  if (macFingerprint !== context.macFingerprint || !FINGERPRINT.test(macFingerprint)) return told(io, "The transfer could not be read.");
  if (!signaturesMatch(mldsaRaw, p256Raw, signedBytes(enc, ciphertext, contextBytes), mldsaSig, p256Sig)) {
    return told(io, "The transfer is not signed by both of this Mac's keys.");
  }
  const book = readBook(io.home);
  const trusted = book.trusted[macFingerprint];
  if (!trusted || !sameRecord(trusted, mldsaRaw, p256Raw)) {
    if (!book.pending[macFingerprint]) {
      book.pending[macFingerprint] = { mldsa: b64(mldsaRaw), p256: b64(p256Raw) };
      writeBook(io.home, book);
    }
    return told(io, untrusted(macFingerprint));
  }
  let node = "";
  try { node = loadConfig(io.home).node; }
  catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return told(io, "This node has no configuration.");
  }
  if (context.nodeId !== node) return told(io, "This transfer is for another node.");
  if (context.expiry + SKEW_MS < now) return told(io, "This transfer has expired.");
  const transferId = context.id.toString("hex");
  if (readSeen(io.home, now).some(row => row.id === transferId)) return told(io, "This transfer was already accepted.");
  const seed = readSeed(io.home);
  if (!seed) return told(io, "This node has no key yet. Run morndo-node keys fingerprint on this machine.");
  let shared: Buffer | null = null;
  let plain: Buffer | null = null;
  try {
    if (context.nodeFingerprint !== fingerprintOfSeed(seed)) return told(io, "This transfer is for a different node key.");
    shared = decapsulateSeed(seed, enc);
    plain = hpkeOpen(shared, contextBytes, contextBytes, ciphertext);
    if (!plain) return told(io, "The transfer could not be opened.");
    const read = readPlain(plain);
    if (!read.ok) return told(io, read.words);
    const opened: Opened = {
      key: read.key, ref: `k${randomBytes(8).toString("hex")}`, lastFour: read.lastFour,
      provider: context.provider, pool: context.pool, termsRevision: read.termsRevision, termsBy: read.termsBy,
      cap: read.cap, transferId, expiry: context.expiry,
    };
    try {
      await sealToVault(connectionsDir(io.home), opened.ref, opened.key);
      const stored = storeConnection(io.home, opened, now);
      if (!stored.ok) return told(io, stored.words);
      remember(io.home, now, transferId, context.expiry);
      io.log?.info(`stored an API key for ${context.provider}`);
      return { ok: true, lastFour: read.lastFour };
    } finally {
      opened.key.fill(0);
    }
  } finally {
    seed.fill(0);
    shared?.fill(0);
    plain?.fill(0);
  }
}

// The public key a Mac encapsulates to, and its fingerprint. This is the same seed `keys fingerprint` creates.
// The seed is wiped before this returns. A failure is a fixed sentence.
export function transportKey(io: KeysIo): { ok: true; publicKey: string; fingerprint: string } | Refused {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return told(io, allowed.words);
  try {
    const seed = loadOrCreateSeed(io.home);
    try {
      const publicKey = xwingPublic(seed);
      return { ok: true, publicKey: b64(publicKey), fingerprint: groupedFingerprint(publicKey) };
    } finally {
      seed.fill(0);
    }
  } catch {
    return told(io, "The node's key could not be read.");
  }
}

export async function acceptApiKey(io: KeysIo, transfer: SealedTransfer): Promise<{ ok: true; lastFour: string } | Refused> {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return told(io, allowed.words);
  // A thrown message can quote the plaintext it was parsing. The caller gets a fixed sentence, and the buffers
  // were already wiped by acceptPrepared.
  try {
    return await acceptPrepared(io, transfer, clock(io));
  } catch {
    return told(io, "The transfer could not be opened.");
  }
}

export async function acceptMacRemoval(io: KeysIo, removal: MacRemoval): Promise<{ ok: true } | Refused> {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return told(io, allowed.words);
  const mldsaRaw = fromB64(removal.mldsaPublic);
  const p256Raw = fromB64(removal.p256Public);
  const mldsaSig = fromB64(removal.mldsaSignature);
  const p256Sig = fromB64(removal.p256Signature);
  if (!mldsaRaw || !p256Raw || !mldsaSig || !p256Sig || !FINGERPRINT.test(removal.fingerprint)) return told(io, "The removal could not be read.");
  const signer = groupedFingerprint(Buffer.concat([mldsaRaw, p256Raw]));
  const message = Buffer.concat([Buffer.from("morndo-remove-mac/v1\0", "utf8"), Buffer.from(removal.fingerprint, "utf8")]);
  if (!signaturesMatch(mldsaRaw, p256Raw, message, mldsaSig, p256Sig)) return told(io, "The removal is not signed by both of this Mac's keys.");
  const book = readBook(io.home);
  const trusted = book.trusted[signer];
  if (!trusted || !sameRecord(trusted, mldsaRaw, p256Raw)) return told(io, untrusted(signer));
  delete book.trusted[removal.fingerprint];
  delete book.pending[removal.fingerprint];
  writeBook(io.home, book);
  io.log?.info("forgot a Mac");
  return { ok: true };
}

export async function runKeys(argv: readonly string[], io: KeysIo): Promise<{ code: number; stdout: string; stderr: string }> {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return { code: 1, stdout: "", stderr: `${allowed.words}\n` };
  const [command, fingerprint, extra] = [argv[0], argv[1], argv[2]];
  if (command === "fingerprint" && fingerprint === undefined) {
    try {
      const seed = loadOrCreateSeed(io.home);
      try { return { code: 0, stdout: `${fingerprintOfSeed(seed)}\n`, stderr: "" }; }
      finally { seed.fill(0); }
    } catch {
      return { code: 1, stdout: "", stderr: "The node's key could not be read.\n" };
    }
  }
  if ((command === "trust-mac" || command === "forget-mac") && fingerprint !== undefined && extra === undefined) {
    if (!FINGERPRINT.test(fingerprint)) return { code: 1, stdout: "", stderr: "The fingerprint should be five groups of eight hex digits.\n" };
    const book = readBook(io.home);
    if (command === "forget-mac") {
      delete book.trusted[fingerprint];
      delete book.pending[fingerprint];
      writeBook(io.home, book);
      return { code: 0, stdout: "", stderr: "" };
    }
    const pending = book.pending[fingerprint];
    const already = book.trusted[fingerprint];
    if (!pending && !already) return { code: 1, stdout: "", stderr: `No Mac with fingerprint ${fingerprint} is waiting. Send a key, then run morndo-node keys trust-mac ${fingerprint}\n` };
    if (pending) {
      book.trusted[fingerprint] = pending;
      delete book.pending[fingerprint];
      writeBook(io.home, book);
    }
    return { code: 0, stdout: `${fingerprint}\n`, stderr: "" };
  }
  return { code: 2, stdout: "", stderr: "usage: morndo-node keys fingerprint | trust-mac <fingerprint> | forget-mac <fingerprint>\n" };
}
