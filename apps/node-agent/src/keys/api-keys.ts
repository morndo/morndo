// An API key sent from the Mac (ADR-0052). The node keeps one X-Wing seed, trusts a Mac only after
// `morndo-node keys trust-mac` on this machine, and opens a transfer once. The key is sealed through
// the connections vault, to its hybrid identity only, so the vault's X25519 identity is left for every
// other secret. Plaintext is zeroed. It is never put in a log or an error.
import { randomBytes, timingSafeEqual, verify, createPublicKey } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPrivate, writeNew, writePrivate } from "@morndo/service-kit";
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
const UNCERTAIN = "This node could not confirm the key was stored. Check its accounts before sending it again.";
const CONNECTIONS_PROGRAM = join(import.meta.dirname, "../../../connections/src/main.ts");
// The fleet client's default keys.accept limit is 5 seconds; leave one second for the node's own work and the answer.
const CONNECTIONS_TIMEOUT_MS = 4000;
const SEEN_FILE = "api-key-transfers.json";
const MACS_FILE = "macs.json";
const MACS_UNREAD = `The Mac record ${MACS_FILE} could not be read. Nothing was changed.`;
const FINGERPRINT = /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/;
const SPKI_MLDSA = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
const SPKI_P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

export type Versions = { node: string; openssl: string };
export type SpawnConnections = (
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
) => ChildProcessWithoutNullStreams;
export type KeysIo = {
  home: string;
  now?: number;
  versions?: Versions;
  log?: Logger;
  spawnConnections?: SpawnConnections;
};
export type SealedTransfer = {
  enc: string; ciphertext: string; context: string;
  mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
export type MacIntroduction = {
  mldsaPublic: string; p256Public: string; mldsaSignature: string; p256Signature: string;
};
type Refused = { ok: false; words: string };
type MacRecord = { mldsa: string; p256: string };
// `arrived` is the machine clock, the clock `keys trust-mac` runs on. A transfer's expiry uses the module clock.
type PendingMac = MacRecord & { arrived: number };
type Book = { pending: Record<string, PendingMac>; trusted: Record<string, MacRecord> };
type Seen = { id: string; expiry: number };
type Context = {
  id: Buffer; nodeId: string; provider: string; pool: string;
  nodeFingerprint: string; macFingerprint: string; expiry: number;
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
  return join(agentPaths(home).stateDir, MACS_FILE);
}

function seenPath(home: string): string {
  return join(agentPaths(home).stateDir, SEEN_FILE);
}

function connectionsDir(home: string): string {
  return process.env.MORNDO_CONNECTIONS_HOME ?? join(home, ".config", "morndo-connections");
}

// A missing file is a node that has trusted nobody. Anything else that cannot be read is refused: it is not
// treated as an empty book, and it is not rewritten, or every trusted Mac would be dropped.
function readBook(home: string): { ok: true; book: Book } | Refused {
  const path = bookPath(home);
  if (!existsSync(path)) return { ok: true, book: { pending: {}, trusted: {} } };
  let text: string;
  try { text = Buffer.from(readPrivate(path, owner())).toString("utf8"); }
  catch { return refuse(MACS_UNREAD); }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return refuse(MACS_UNREAD); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(MACS_UNREAD);
  const body = parsed as { pending?: unknown; trusted?: unknown };
  const pending = body.pending === undefined ? {} : body.pending;
  const trusted = body.trusted === undefined ? {} : body.trusted;
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) return refuse(MACS_UNREAD);
  if (!trusted || typeof trusted !== "object" || Array.isArray(trusted)) return refuse(MACS_UNREAD);
  return { ok: true, book: { pending: pending as Book["pending"], trusted: trusted as Book["trusted"] } };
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

function pendingLive(mac: PendingMac): boolean {
  if (typeof mac.arrived !== "number" || !Number.isFinite(mac.arrived)) return false;
  return Date.now() < mac.arrived + PENDING_TTL_MS;
}

function livePending(pending: Record<string, PendingMac>): Record<string, PendingMac> {
  const live: Record<string, PendingMac> = {};
  for (const [fingerprint, mac] of Object.entries(pending)) {
    if (!mac || typeof mac.mldsa !== "string" || typeof mac.p256 !== "string") continue;
    if (!pendingLive(mac)) continue;
    live[fingerprint] = mac;
  }
  return live;
}

function rememberPending(book: Book, fingerprint: string, mac: MacRecord): Book {
  const pending = livePending(book.pending);
  if (book.trusted[fingerprint]) return { pending, trusted: book.trusted };
  // A Mac that is already waiting starts its day again. trust-mac follows this introduction, not the first.
  if (pending[fingerprint]) {
    pending[fingerprint] = { mldsa: mac.mldsa, p256: mac.p256, arrived: Date.now() };
    return { pending, trusted: book.trusted };
  }
  const entries = Object.entries(pending).sort((a, b) => a[1].arrived - b[1].arrived);
  while (entries.length >= PENDING_CAP) {
    const oldest = entries.shift();
    if (!oldest) break;
    delete pending[oldest[0]];
  }
  pending[fingerprint] = { mldsa: mac.mldsa, p256: mac.p256, arrived: Date.now() };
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

type Plain = { ok: true; key: Buffer; termsRevision: string; termsBy: string; cap: number };

const SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

// The end of the string that starts at `at` (a quote), as the index of its closing quote, or -1.
function stringEnd(bytes: Uint8Array, at: number): number {
  for (let i = at + 1; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x5c) i++;
    else if (byte === 0x22) return i;
  }
  return -1;
}

// The end (exclusive) of the value that starts at `at`, without reading any string in it as text.
function valueEnd(bytes: Uint8Array, at: number): number {
  const first = bytes[at];
  if (first === 0x22) { const end = stringEnd(bytes, at); return end < 0 ? -1 : end + 1; }
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    for (let i = at; i < bytes.length; i++) {
      const byte = bytes[i];
      if (byte === 0x22) { const end = stringEnd(bytes, i); if (end < 0) return -1; i = end; }
      else if (byte === 0x7b || byte === 0x5b) depth++;
      else if (byte === 0x7d || byte === 0x5d) { depth--; if (depth === 0) return i + 1; }
    }
    return -1;
  }
  let i = at;
  while (i < bytes.length && bytes[i] !== 0x2c && bytes[i] !== 0x7d && !SPACE.has(bytes[i] ?? 0)) i++;
  return i;
}

const ESCAPES: Record<number, number> = { 0x22: 0x22, 0x5c: 0x5c, 0x2f: 0x2f, 0x62: 8, 0x66: 12, 0x6e: 10, 0x72: 13, 0x74: 9 };

// The bytes a JSON string body stands for, as bytes: the key is never made a string.
function unescapeBytes(body: Uint8Array): Buffer | null {
  const out = Buffer.alloc(body.length);
  let n = 0;
  const hex = (at: number): number => /^[0-9a-fA-F]{4}$/.test(Buffer.from(body.subarray(at, at + 4)).toString("latin1"))
    ? parseInt(Buffer.from(body.subarray(at, at + 4)).toString("latin1"), 16) : -1;
  for (let i = 0; i < body.length; i++) {
    const byte = body[i] ?? 0;
    if (byte < 0x20) { out.fill(0); return null; }
    if (byte !== 0x5c) { out[n++] = byte; continue; }
    const next = body[++i] ?? 0;
    const plain = ESCAPES[next];
    if (plain !== undefined) { out[n++] = plain; continue; }
    let code = next === 0x75 ? hex(i + 1) : -1;
    if (code < 0) { out.fill(0); return null; }
    i += 4;
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = body[i + 1] === 0x5c && body[i + 2] === 0x75 ? hex(i + 3) : -1;
      if (low < 0xdc00 || low > 0xdfff) { out.fill(0); return null; }
      code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
      i += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) { out.fill(0); return null; }
    if (code < 0x80) out[n++] = code;
    else if (code < 0x800) { out[n++] = 0xc0 | (code >> 6); out[n++] = 0x80 | (code & 63); }
    else if (code < 0x10000) { out[n++] = 0xe0 | (code >> 12); out[n++] = 0x80 | ((code >> 6) & 63); out[n++] = 0x80 | (code & 63); }
    else { out[n++] = 0xf0 | (code >> 18); out[n++] = 0x80 | ((code >> 12) & 63); out[n++] = 0x80 | ((code >> 6) & 63); out[n++] = 0x80 | (code & 63); }
  }
  const result = Buffer.from(out.subarray(0, n));
  out.fill(0);
  return result;
}

// Splits the plaintext JSON into the key's bytes and the same document with the key's value emptied, so the
// rest can be parsed as text and the key never is. A document this cannot follow is not a transfer.
function splitKey(plain: Buffer): { key: Buffer; rest: Buffer } | null {
  let i = 0;
  const skip = (): void => { while (i < plain.length && SPACE.has(plain[i] ?? 0)) i++; };
  skip();
  if (plain[i++] !== 0x7b) return null;
  let range: [number, number] | null = null;
  for (;;) {
    skip();
    if (plain[i] === 0x7d) break;
    if (plain[i] === 0x2c) { i++; continue; }
    if (plain[i] !== 0x22) return null;
    const nameEnd = stringEnd(plain, i);
    if (nameEnd < 0) return null;
    let name: unknown;
    try { name = JSON.parse(plain.subarray(i, nameEnd + 1).toString("utf8")); }
    catch { return null; }
    i = nameEnd + 1;
    skip();
    if (plain[i++] !== 0x3a) return null;
    skip();
    const end = valueEnd(plain, i);
    if (end < 0) return null;
    if (name === "key" && plain[i] === 0x22) range = [i + 1, end - 1];
    i = end;
  }
  if (!range) return null;
  const key = unescapeBytes(plain.subarray(range[0], range[1]));
  if (!key) return null;
  return { key, rest: Buffer.concat([plain.subarray(0, range[0]), plain.subarray(range[1])]) };
}

function readPlain(plain: Buffer): Refused | Plain {
  const unreadable = refuse("The transfer could not be read.");
  const split = splitKey(plain);
  if (!split) return unreadable;
  const { key, rest } = split;
  let kept = false;
  try {
    let text: string;
    try { text = new TextDecoder("utf8", { fatal: true }).decode(rest); }
    catch { return unreadable; }
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { return unreadable; }
    if (!value || typeof value !== "object") return unreadable;
    const body = value as Record<string, unknown>;
    const termsRevision = body.termsRevision;
    const termsBy = body.termsBy;
    const cap = body.cap;
    if (body.v !== 1 || typeof body.key !== "string" || key.length < 4 || !isUtf8(key)) return unreadable;
    if (typeof termsRevision !== "string" || termsRevision.trim() === "" || termsRevision === "unknown") return refuse("The transfer did not name the terms you acknowledged.");
    if (typeof termsBy !== "string" || termsBy.trim() === "") return refuse("The transfer did not name who acknowledged the terms.");
    if (body.ownAccount !== true) return refuse("The transfer did not confirm the key is from your own account.");
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return refuse("The spending cap must be a positive amount.");
    kept = true;
    return { ok: true, key, termsRevision, termsBy: termsBy.trim(), cap };
  } finally {
    rest.fill(0);
    if (!kept) key.fill(0);
  }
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

type ProgramFields = { provider: string; pool: string; termsRevision: string; termsBy: string; cap: number };
const ANSWER_CAP = 4096;

// Only what the connections program needs, and never the key.
function programEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, MORNDO_CONNECTIONS_HOME: connectionsDir(home) };
  for (const name of ["PATH", "MORNDO_VAULT", "MORNDO_CATALOG", "TMPDIR"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function parseAnswer(out: Buffer): { ok: true; lastFour: string } | Refused | null {
  if (out.length === 0 || out.length >= ANSWER_CAP || out[out.length - 1] !== 0x0a) return null;
  let value: unknown;
  try { value = JSON.parse(out.subarray(0, out.length - 1).toString("utf8")); }
  catch { return null; }
  if (!value || typeof value !== "object") return null;
  const answer = value as Record<string, unknown>;
  if (answer.ok === true && typeof answer.name === "string" && typeof answer.lastFour === "string" && /^[!-~]{4}$/.test(answer.lastFour)) {
    return { ok: true, lastFour: answer.lastFour };
  }
  if (answer.ok === false && typeof answer.words === "string" && answer.words !== "") return refuse(answer.words);
  return null;
}

function killGroup(child: ChildProcessWithoutNullStreams): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

// One header line, then the key's bytes. The key stays in `key`, which the caller wipes; it is not copied to a string,
// an argument or the environment. No answer, a kill or the time limit is uncertain: the program may have stored it.
async function receiveWithProgram(io: KeysIo, fields: ProgramFields, key: Buffer): Promise<{ ok: true; lastFour: string } | Refused> {
  const header = Buffer.from(`${JSON.stringify({ v: 1, ...fields })}\n`, "utf8");
  let child: ChildProcessWithoutNullStreams;
  try {
    child = (io.spawnConnections ?? spawn)(process.execPath, [CONNECTIONS_PROGRAM, "receive"], {
      stdio: ["pipe", "pipe", "pipe"], env: programEnv(io.home), detached: true, shell: false,
    });
  } catch {
    return refuse(KEPT);
  }
  const out: Buffer[] = [];
  let size = 0;
  let notStarted = false;
  let timedOut = false;
  const closed = new Promise<number | null>(resolve => {
    child.once("error", () => { if (child.pid === undefined) notStarted = true; resolve(null); });
    child.once("close", code => resolve(code));
  });
  child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size < ANSWER_CAP) out.push(chunk); });
  child.stderr.on("data", () => undefined);
  child.stdin.on("error", () => undefined);
  const timer = setTimeout(() => { timedOut = true; killGroup(child); }, CONNECTIONS_TIMEOUT_MS);
  try {
    child.stdin.write(header);
    const written = new Promise<void>(resolve => { child.stdin.end(key, () => resolve()); });
    await Promise.race([written, closed]);
    const code = await closed;
    if (notStarted) return refuse(KEPT);
    if (timedOut || code !== 0) return refuse(UNCERTAIN);
    return parseAnswer(Buffer.concat(out)) ?? refuse(UNCERTAIN);
  } finally {
    clearTimeout(timer);
    header.fill(0);
    for (const chunk of out) chunk.fill(0);
    if (child.exitCode === null && child.signalCode === null) killGroup(child);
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
    const read = readBook(io.home);
    if (!read.ok) return read;
    const current = read.book;
    const record = current.trusted[macFingerprint];
    if (record && sameRecord(record, mldsaRaw, p256Raw)) return true;
    writeBook(io.home, rememberPending(current, macFingerprint, { mldsa: b64(mldsaRaw), p256: b64(p256Raw) }));
    return false;
  });
  if (typeof trustedMac !== "boolean") return told(io, trustedMac.words);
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
      // The record comes first: a program that is killed may have stored the key, and the same transfer must not be tried twice.
      remember(io.home, seen.rows, transferId, context.expiry);
      const stored = await receiveWithProgram(io, {
        provider: context.provider, pool: context.pool, termsRevision: read.termsRevision, termsBy: read.termsBy, cap: read.cap,
      }, read.key);
      if (!stored.ok) return told(io, stored.words);
      io.log?.info(`stored an API key for ${context.provider}`);
      return { ok: true, lastFour: stored.lastFour };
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
  const macTrusted = await withBook(io.home, () => {
    const read = readBook(io.home);
    if (!read.ok) return read;
    const book = read.book;
    const trusted = book.trusted[fingerprint];
    if (trusted && sameRecord(trusted, mldsa, p256)) {
      writeBook(io.home, { pending: livePending(book.pending), trusted: book.trusted });
      return true;
    }
    writeBook(io.home, rememberPending(book, fingerprint, { mldsa: b64(mldsa), p256: b64(p256) }));
    return false;
  });
  if (typeof macTrusted !== "boolean") return told(io, macTrusted.words);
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
    if (command === "forget-mac") {
      const forgotten = await withBook(io.home, () => {
        const read = readBook(io.home);
        if (!read.ok) return read;
        const book = read.book;
        const pending = livePending(book.pending);
        delete pending[fingerprint];
        delete book.trusted[fingerprint];
        writeBook(io.home, { pending, trusted: book.trusted });
        return true as const;
      });
      if (forgotten !== true) return { code: 1, stdout: "", stderr: `${forgotten.words}\n` };
      return { code: 0, stdout: "", stderr: "" };
    }
    const outcome = await withBook(io.home, () => {
      const read = readBook(io.home);
      if (!read.ok) return read;
      const book = read.book;
      const pending = livePending(book.pending);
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
    if (typeof outcome !== "string") return { code: 1, stdout: "", stderr: `${outcome.words}\n` };
    if (outcome === "missing") {
      return { code: 1, stdout: "", stderr: `No Mac with fingerprint ${fingerprint} is waiting. Open the sheet on the Mac again.\n` };
    }
    return { code: 0, stdout: `${fingerprint}\n`, stderr: "" };
  }
  return { code: 2, stdout: "", stderr: "usage: morndo-node keys fingerprint | trust-mac <fingerprint> | forget-mac <fingerprint>\n" };
}
