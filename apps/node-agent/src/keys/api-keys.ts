// An API key sent from the Mac (ADR-0052). The node keeps one X-Wing seed, trusts a Mac only after
// `morndo-node keys trust-mac` on this machine, and opens a transfer once. The key is sealed through
// the connections vault, to its hybrid identity only, so the vault's X25519 identity is left for every
// other secret. Plaintext is zeroed. It is never put in a log or an error.
import { randomBytes, timingSafeEqual, verify, createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONNECTION_NAME, acknowledge, acknowledgeKeyPoolTerms, addKey, createKeyPool, findConnection, isKey, joinKeyPool, placeNew,
  type Actor, type Directory, type Isolation, type KeyPool, type Policy,
} from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog, type VendorPreset } from "@morndo/protocol";
import { discardApiKey, sealApiKey } from "../../../connections/src/adapters/vault-age.ts";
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
const MAX_AHEAD_MS = 5 * 60 * 1000 + SKEW_MS;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_CAP = 16;
const KEPT = "The key could not be stored. Nothing was kept.";
const SEEN_FILE = "api-key-transfers.json";
const FINGERPRINT = /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/;
const SPKI_MLDSA = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const ACTOR: Actor = { kind: "principal", command: "morndo-node keys" };

export type Versions = { node: string; openssl: string };
export type KeysIo = { home: string; now?: number; versions?: Versions; log?: Logger; failStore?: boolean };
export type SealedTransfer = {
  enc: string; ciphertext: string; context: string;
  mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
export type MacIntroduction = {
  mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
type Refused = { ok: false; words: string };
type MacRecord = { mldsa: string; p256: string };
// `arrived` is the node's clock. `wall` is the machine clock at the same moment, so
// `keys trust-mac` (which has no injected clock) still sees a Mac that arrived on a frozen test clock.
type PendingMac = MacRecord & { arrived: number; wall: number };
type Book = { pending: Record<string, PendingMac>; trusted: Record<string, MacRecord> };
type Seen = { id: string; expiry: number };
type Context = {
  id: Buffer; nodeId: string; provider: string; pool: string;
  nodeFingerprint: string; macFingerprint: string; expiry: number;
};
type Opened = {
  key: Buffer; ref: string; lastFour: string; provider: string; pool: string;
  termsBy: string; cap: number;
};
type Prepared = {
  directory: Directory; policy: Policy; version: number;
  previousDirectory: Directory; previousPolicy: Policy;
  pool: KeyPool | null; poolVersion: number;
};

const refuse = (words: string): Refused => ({ ok: false, words });
const owner = (): number => process.getuid?.() ?? -1;
const clock = (io: KeysIo): number => io.now !== undefined && Number.isFinite(io.now) ? io.now : Date.now();
const bookChains = new Map<string, Promise<unknown>>();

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
  return join(agentPaths(home).stateDir, SEEN_FILE);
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

// trust-mac, forget-mac, a pending introduction and an untrusted transfer all rewrite macs.json.
// The chain is per home, so the two ops cannot interleave that file.
function withBook<T>(home: string, body: () => T): Promise<T> {
  const previous = bookChains.get(home) ?? Promise.resolve();
  const run = previous.then(body, body);
  bookChains.set(home, run.then(() => undefined, () => undefined));
  return run;
}

function pendingLive(mac: PendingMac, now: number): boolean {
  if (typeof mac.arrived !== "number" || !Number.isFinite(mac.arrived)) return false;
  if (now < mac.arrived + PENDING_TTL_MS) return true;
  const wall = mac.wall;
  if (typeof wall !== "number" || !Number.isFinite(wall)) return false;
  // The node's clock and the machine clock disagree (a test freezes one of them).
  // A command running on the machine clock still has the day the file was written.
  return Math.abs(mac.arrived - wall) > PENDING_TTL_MS && Math.abs(now - wall) < PENDING_TTL_MS;
}

function livePending(pending: Record<string, PendingMac>, now: number): Record<string, PendingMac> {
  const live: Record<string, PendingMac> = {};
  for (const [fingerprint, mac] of Object.entries(pending)) {
    if (!mac || typeof mac.mldsa !== "string" || typeof mac.p256 !== "string") continue;
    if (!pendingLive(mac, now)) continue;
    live[fingerprint] = mac;
  }
  return live;
}

function rememberPending(book: Book, fingerprint: string, mac: MacRecord, now: number): Book {
  const pending = livePending(book.pending, now);
  if (book.trusted[fingerprint] || pending[fingerprint]) return { pending, trusted: book.trusted };
  const entries = Object.entries(pending).sort((a, b) => a[1].arrived - b[1].arrived);
  while (entries.length >= PENDING_CAP) {
    const oldest = entries.shift();
    if (!oldest) break;
    delete pending[oldest[0]];
  }
  pending[fingerprint] = { mldsa: mac.mldsa, p256: mac.p256, arrived: now, wall: Date.now() };
  return { pending, trusted: book.trusted };
}

// A missing file is a node that has accepted nothing. Anything else that cannot be read is refused:
// it is not treated as an empty record, or every transfer still inside the window would be accepted again.
function loadSeen(home: string, now: number): { ok: true; rows: Seen[] } | Refused {
  const path = seenPath(home);
  if (!existsSync(path)) return { ok: true, rows: [] };
  const problem = `The transfer record ${SEEN_FILE} could not be read. Nothing was stored.`;
  let text: string;
  try { text = Buffer.from(readPrivate(path, owner())).toString("utf8"); }
  catch { return refuse(problem); }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return refuse(problem); }
  if (!Array.isArray(parsed)) return refuse(problem);
  const rows: Seen[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object") return refuse(problem);
    const id = (row as { id?: unknown }).id;
    const expiry = (row as { expiry?: unknown }).expiry;
    if (typeof id !== "string" || id === "" || typeof expiry !== "number" || !Number.isFinite(expiry)) return refuse(problem);
    if (now <= expiry + SKEW_MS) rows.push({ id, expiry });
  }
  return { ok: true, rows };
}

function remember(home: string, rows: readonly Seen[], id: string, expiry: number): void {
  const next = rows.filter(row => row.id !== id);
  next.push({ id, expiry });
  writePrivate(seenPath(home), Buffer.from(JSON.stringify(next)), owner());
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

function u16Bytes(body: Uint8Array): Buffer {
  if (body.length > 0xffff) throw new Error("field too long");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length);
  return Buffer.concat([len, Buffer.from(body)]);
}

function u16(text: string): Buffer {
  return u16Bytes(Buffer.from(text, "utf8"));
}

// The same framing as the transfer context, and the same bytes api-key-mac.ts seals. The node rebuilds them
// from its own node id and the public keys it was given, then checks both signatures against that.
function introductionBytes(nodeId: string, mldsa: Uint8Array, p256: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from("morndo-mac-intro/v1\0", "utf8"),
    u16(nodeId),
    u16Bytes(mldsa),
    u16Bytes(p256),
  ]);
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

function vendorsPath(): string {
  return process.env.MORNDO_CATALOG ?? join(import.meta.dirname, "../../../../packages/protocol/catalog/vendors.json");
}

function vendorOf(id: string): VendorPreset | null {
  let parsed: VendorPreset[] | null;
  try { parsed = parseVendorCatalog(JSON.parse(readFileSync(vendorsPath(), "utf8"))); }
  catch { return null; }
  return parsed?.find(row => row.id === id) ?? null;
}

// A provider with a key pool uses that pool's revision. One without uses the vendor's. A transfer
// for any other revision is refused, and an existing pool is never given a new revision.
function catalogRevision(provider: string): string | null {
  const preset = vendorOf(provider);
  if (!preset || preset.terms.revision === "unknown" || preset.terms.revision.trim() === "") return null;
  const poolsPath = join(dirname(vendorsPath()), "key-pools.json");
  if (!existsSync(poolsPath)) return preset.terms.revision;
  try {
    const parsed = parseKeyPoolCatalog(JSON.parse(readFileSync(poolsPath, "utf8")));
    if (!parsed) return null;
    const pool = parsed.find(row => row.vendor === provider);
    return pool ? pool.termsRevision : preset.terms.revision;
  } catch {
    return null;
  }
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

function isRefused(value: Refused | Prepared): value is Refused {
  return "ok" in value && value.ok === false;
}

// Every check that can refuse, against the directory as it is, before any of it is written.
function prepareStore(home: string, opened: Opened, now: number, revision: string): Refused | Prepared {
  const preset = vendorOf(opened.provider);
  const runtime = preset?.runtimes[0]?.runtime;
  if (!preset || !runtime) return refuse("This provider is not in the catalog.");
  if (opened.pool !== "" && !CONNECTION_NAME.test(opened.pool)) return refuse("The pool name is not one this node can record.");
  const isolation: Isolation = preset.isolation ?? "none";
  const db = join(connectionsDir(home), "connections.db");
  const store = new SqliteStore(db);
  const pools = new SqliteKeyPoolStore(db);
  try {
    const loaded = store.load();
    const names = pools.names();
    if (opened.pool !== "" && (loaded.directory.connections.some(connection => connection.name === opened.pool) || names.deleted.includes(opened.pool))) {
      return refuse("That name is already a connection on this node. Nothing was stored.");
    }
    const fingerprint = fingerprintOf(opened.key);
    if (loaded.directory.connections.some(connection => isKey(connection) && connection.fingerprint === fingerprint)) {
      return refuse(`This key is already on this node (…${opened.lastFour}). Nothing was changed.`);
    }
    const taken = new Set(loaded.directory.connections.map(connection => connection.name));
    let name = "";
    do { name = `k${randomBytes(6).toString("hex")}`; } while (taken.has(name) || name === opened.pool);
    const added = addKey(loaded.directory, {
      name, vendor: opened.provider, runtime, isolation, floor: isolation,
      ref: opened.ref, fingerprint, billing: "metered",
      budget: { kind: "capped", amount: opened.cap }, expiry: null,
    }, ACTOR, now);
    if (!added.ok) return refuse(KEPT);
    const acked = acknowledge(added.value, name, preset.terms.revision, opened.termsBy, ACTOR, now);
    if (!acked.ok) return refuse(KEPT);
    const directory: Directory = {
      ...acked.value,
      connections: acked.value.connections.map(connection => connection.name === name ? Object.assign({}, connection, { ownAccount: true }) : connection),
    };
    let pool: KeyPool | null = null;
    let poolVersion = 0;
    if (opened.pool !== "") {
      const existing = pools.load(opened.pool);
      if (!existing.pool) {
        const created = createKeyPool(
          { name: opened.pool, runtime, vendor: opened.provider },
          { connections: directory.connections.map(connection => connection.name), pools: [...names.live], deleted: [...names.deleted] },
          ACTOR, now,
        );
        if (!created.ok) return refuse(KEPT);
        const termed = acknowledgeKeyPoolTerms(created.value, revision, opened.termsBy, ACTOR, now);
        if (!termed.ok) return refuse(KEPT);
        pool = termed.value;
      } else {
        pool = existing.pool;
        poolVersion = existing.version;
        if (pool.terms && pool.terms.revision !== revision) return refuse("The terms changed. Open the sheet on the Mac again.");
        if (!pool.terms) {
          const termed = acknowledgeKeyPoolTerms(pool, revision, opened.termsBy, ACTOR, now);
          if (!termed.ok) return refuse(KEPT);
          pool = termed.value;
        }
      }
      const member = findConnection(directory, name);
      if (!member || !isKey(member)) return refuse(KEPT);
      const joined = joinKeyPool(pool, member, { elsewhere: [] }, null, true, ACTOR, now);
      if (!joined.ok) return refuse(KEPT);
      pool = joined.value;
    }
    return {
      directory, policy: placeNew(loaded.policy, name, now), version: loaded.version,
      previousDirectory: loaded.directory, previousPolicy: loaded.policy, pool, poolVersion,
    };
  } finally {
    store.close();
    pools.close();
  }
}

function revertDirectory(db: string, directory: Directory, policy: Policy): void {
  const store = new SqliteStore(db);
  try {
    const current = store.load();
    store.save(directory, policy, current.version);
  } finally { store.close(); }
}

async function commitKey(home: string, opened: Opened, prepared: Prepared): Promise<Refused | { ok: true }> {
  const dir = connectionsDir(home);
  try {
    await sealApiKey(dir, opened.ref, opened.key);
  } catch {
    return refuse(KEPT);
  }
  const db = join(dir, "connections.db");
  const store = new SqliteStore(db);
  try {
    if (!store.save(prepared.directory, prepared.policy, prepared.version)) {
      discardApiKey(dir, opened.ref);
      return refuse(KEPT);
    }
  } finally { store.close(); }
  if (!prepared.pool) return { ok: true };
  const pools = new SqliteKeyPoolStore(db);
  try {
    if (!pools.save(prepared.pool, prepared.poolVersion)) {
      revertDirectory(db, prepared.previousDirectory, prepared.previousPolicy);
      discardApiKey(dir, opened.ref);
      return refuse(KEPT);
    }
    return { ok: true };
  } catch {
    revertDirectory(db, prepared.previousDirectory, prepared.previousPolicy);
    discardApiKey(dir, opened.ref);
    return refuse(KEPT);
  } finally { pools.close(); }
}

function untrusted(fingerprint: string): string {
  return `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fingerprint}`;
}

function nodeIdOf(home: string): string | Refused {
  try { return loadConfig(home).node; }
  catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return refuse("This node has no configuration.");
  }
}

async function acceptPrepared(io: KeysIo, transfer: SealedTransfer, now: number, clearId?: string): Promise<Refused | { ok: true; lastFour: string }> {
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
  const trustedMac = await withBook(io.home, () => {
    const current = readBook(io.home);
    const record = current.trusted[macFingerprint];
    if (record && sameRecord(record, mldsaRaw, p256Raw)) return true;
    writeBook(io.home, rememberPending(current, macFingerprint, { mldsa: b64(mldsaRaw), p256: b64(p256Raw) }, now));
    return false;
  });
  if (!trustedMac) return told(io, untrusted(macFingerprint));
  const node = nodeIdOf(io.home);
  if (typeof node !== "string") return told(io, node.words);
  if (context.nodeId !== node) return told(io, "This transfer is for another node.");
  // After the trust check, so an untrusted Mac is still told to compare its fingerprint. The id in the
  // clear is the one the fleet's approval names; it has to be the id inside the seal.
  if (clearId !== undefined && clearId !== `kt-${context.id.toString("hex")}`) {
    return told(io, "This transfer is not the one that was approved.");
  }
  if (context.expiry + SKEW_MS < now) return told(io, "This transfer has expired.");
  if (context.expiry > now + MAX_AHEAD_MS) return told(io, "This transfer expires too far ahead. Open the sheet on the Mac again.");
  const seen = loadSeen(io.home, now);
  if (!seen.ok) return told(io, seen.words);
  const transferId = context.id.toString("hex");
  if (seen.rows.some(row => row.id === transferId)) return told(io, "This transfer was already accepted.");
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
    try {
      const revision = catalogRevision(context.provider);
      if (!revision) return told(io, "This provider is not in the catalog.");
      if (read.termsRevision !== revision) return told(io, "The terms changed. Open the sheet on the Mac again.");
      const opened: Opened = {
        key: read.key, ref: `k${randomBytes(8).toString("hex")}`, lastFour: read.lastFour,
        provider: context.provider, pool: context.pool, termsBy: read.termsBy, cap: read.cap,
      };
      const prepared = prepareStore(io.home, opened, now, revision);
      if (isRefused(prepared)) return told(io, prepared.words);
      remember(io.home, seen.rows, transferId, context.expiry);
      if (io.failStore) return told(io, KEPT);
      const stored = await commitKey(io.home, opened, prepared);
      if (!stored.ok) return told(io, stored.words);
      io.log?.info(`stored an API key for ${context.provider}`);
      return { ok: true, lastFour: read.lastFour };
    } finally {
      read.key.fill(0);
    }
  } finally {
    seed.fill(0);
    shared?.fill(0);
    plain?.fill(0);
  }
}

// The public key a Mac encapsulates to, its fingerprint, and whether this Mac is already trusted.
// The seed is wiped before this returns. A failure is a fixed sentence.
export async function transportKey(io: KeysIo, intro: MacIntroduction): Promise<{ ok: true; publicKey: string; fingerprint: string; macTrusted: boolean } | Refused> {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return told(io, allowed.words);
  const mldsa = fromB64(intro.mldsaPublic);
  const p256 = fromB64(intro.p256Public);
  const mldsaSig = fromB64(intro.mldsaSignature);
  const p256Sig = fromB64(intro.p256Signature);
  if (!mldsa || !p256 || !mldsaSig || !p256Sig) return told(io, "The introduction could not be read.");
  const node = nodeIdOf(io.home);
  if (typeof node !== "string") return told(io, node.words);
  if (!signaturesMatch(mldsa, p256, introductionBytes(node, mldsa, p256), mldsaSig, p256Sig)) {
    return told(io, "The introduction is not signed by both of this Mac's keys.");
  }
  const fingerprint = groupedFingerprint(Buffer.concat([mldsa, p256]));
  if (!FINGERPRINT.test(fingerprint)) return told(io, "The introduction could not be read.");
  const now = clock(io);
  const macTrusted = await withBook(io.home, () => {
    const book = readBook(io.home);
    const trusted = book.trusted[fingerprint];
    if (trusted && sameRecord(trusted, mldsa, p256)) {
      writeBook(io.home, { pending: livePending(book.pending, now), trusted: book.trusted });
      return true;
    }
    writeBook(io.home, rememberPending(book, fingerprint, { mldsa: b64(mldsa), p256: b64(p256) }, now));
    return false;
  });
  try {
    const seed = loadOrCreateSeed(io.home);
    try {
      const publicKey = xwingPublic(seed);
      return { ok: true, publicKey: b64(publicKey), fingerprint: groupedFingerprint(publicKey), macTrusted };
    } finally {
      seed.fill(0);
    }
  } catch {
    return told(io, "The node's key could not be read.");
  }
}

export async function acceptApiKey(io: KeysIo, transfer: SealedTransfer, clearId?: string): Promise<{ ok: true; lastFour: string } | Refused> {
  const allowed = cryptoAllowsApiKeys(versionsOf(io));
  if (!allowed.ok) return told(io, allowed.words);
  // A thrown message can quote the plaintext it was parsing. The caller gets a fixed sentence, and the buffers
  // were already wiped by acceptPrepared.
  try {
    return await acceptPrepared(io, transfer, clock(io), clearId);
  } catch {
    return told(io, "The transfer could not be opened.");
  }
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
    const now = clock(io);
    if (command === "forget-mac") {
      await withBook(io.home, () => {
        const book = readBook(io.home);
        const pending = livePending(book.pending, now);
        delete pending[fingerprint];
        delete book.trusted[fingerprint];
        writeBook(io.home, { pending, trusted: book.trusted });
      });
      return { code: 0, stdout: "", stderr: "" };
    }
    const outcome = await withBook(io.home, () => {
      const book = readBook(io.home);
      const pending = livePending(book.pending, now);
      const waiting = pending[fingerprint];
      const already = book.trusted[fingerprint];
      if (!waiting && !already) {
        writeBook(io.home, { pending, trusted: book.trusted });
        return "missing" as const;
      }
      if (waiting) {
        book.trusted[fingerprint] = { mldsa: waiting.mldsa, p256: waiting.p256 };
        delete pending[fingerprint];
      }
      writeBook(io.home, { pending, trusted: book.trusted });
      return "ok" as const;
    });
    if (outcome === "missing") {
      return { code: 1, stdout: "", stderr: `No Mac with fingerprint ${fingerprint} is waiting. Open the sheet on the Mac again.\n` };
    }
    return { code: 0, stdout: `${fingerprint}\n`, stderr: "" };
  }
  return { code: 2, stdout: "", stderr: "usage: morndo-node keys fingerprint | trust-mac <fingerprint> | forget-mac <fingerprint>\n" };
}
