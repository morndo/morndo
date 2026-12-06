// The node's half of an API key sent from the Mac (ADR-0052). These tests lock the contract; the module they import
// is not written yet, so each one fails because that module cannot be loaded.
//
// apps/node-agent/src/keys/api-keys.ts, beside the sign-in code, exports:
//   runKeys(argv, io) -> { code, stdout, stderr }
//     argv is `fingerprint`, `trust-mac <fingerprint>` or `forget-mac <fingerprint>`.
//     io is { home, now?, versions?: { node, openssl }, log? }.
//   acceptApiKey(io, transfer) -> { ok: true, lastFour } | { ok: false, words }
//   acceptMacRemoval(io, removal) -> { ok: true } | { ok: false, words }
//   xwingDecapsulate(seed, ciphertext) -> shared secret
//   cryptoAllowsApiKeys({ node, openssl }) -> { ok: true } | { ok: false, words }
// A refusal is that returned value, in plain words. main.ts routes `morndo-node keys …` to runKeys.
// The byte layout of a transfer is api-key-mac.ts (the same layout the Mac slice will seal).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Decrypter, identityToRecipient } from "age-encryption";
import {
  availability, findConnection, gate, isKey, recordSpend,
  type Directory, type Isolation, type KeyConnection, type KeyPool,
} from "@morndo/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fingerprintOf } from "../../connections/src/adapters/secret-ref.ts";
import { SqliteKeyPoolStore } from "../../connections/src/adapters/key-pool-store-sqlite.ts";
import { SqliteStore } from "../../connections/src/adapters/store-sqlite.ts";
import { agentPaths } from "../src/paths.ts";
import type { Logger } from "../src/log.ts";
import {
  groupedFingerprint, macRemoval, makeMac, resign, sealTransfer, xwingPublic,
  type MacKeys, type MacRemoval, type SealedTransfer,
} from "./api-key-mac.ts";
import { captureLog, tempHome } from "./helpers.ts";

const SAMPLE_KEY = "sk-sample-0000aaaa1111";
const SECOND_KEY = "sk-sample-0000bbbb2222";
const LAST_FOUR = "1111";
const NODE = "sample-node";
const POOL = "sample-pool";
const TERMS_BY = "owner-sample";
const CAP = 17.25;
const NOW = 1_767_000_000_000;
const FIVE_MIN = 5 * 60 * 1000;
const ENTRY = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const REPLAY = fileURLToPath(new URL("./api-keys-replay.ts", import.meta.url));
const VENDORS = fileURLToPath(new URL("../../../packages/protocol/catalog/vendors.json", import.meta.url));
const POOLS = fileURLToPath(new URL("../../../packages/protocol/catalog/key-pools.json", import.meta.url));
const OVERRIDES = ["MORNDO_CONNECTIONS_HOME", "MORNDO_VAULT", "MORNDO_CATALOG", "MORNDO_NODE_LOG_LEVEL", "MORNDO_NODE_TEST_HOOKS"];

type Versions = { node: string; openssl: string };
type KeysIo = { home: string; now?: number; versions?: Versions; log?: Logger };
type Accepted = { ok: true; lastFour: string };
type Refused = { ok: false; words: string };
type KeyModule = {
  runKeys(argv: readonly string[], io: KeysIo): Promise<{ code: number; stdout: string; stderr: string }>;
  acceptApiKey(io: KeysIo, transfer: SealedTransfer): Promise<Accepted | Refused>;
  acceptMacRemoval(io: KeysIo, removal: MacRemoval): Promise<{ ok: true } | Refused>;
  xwingDecapsulate(privateKey: Uint8Array, ciphertext: Uint8Array): Uint8Array;
  cryptoAllowsApiKeys(versions: Versions): { ok: true } | Refused;
};

// An absolute URL built at runtime, so typecheck does not require the module these tests exist to demand,
// and the loader resolves it from this file rather than from the process's working directory.
function keysSpecifier(): string {
  return new URL("../src/keys/api-keys.ts", import.meta.url).href;
}

async function loadKeys(): Promise<KeyModule> {
  return await import(keysSpecifier()) as KeyModule;
}

type VendorRow = {
  id: string; isolation: string; terms: { revision: string };
  runtimes: { runtime: string; dialect: string }[];
};

function vendor(id: string): VendorRow & { runtime: string; dialect: string; isolation: Isolation } {
  const vendors = JSON.parse(readFileSync(VENDORS, "utf8")) as VendorRow[];
  const row = vendors.find(item => item.id === id);
  const runtime = row?.runtimes[0];
  if (!row || !runtime) throw new Error(`no vendor ${id}`);
  if (row.isolation !== "none" && row.isolation !== "rules" && row.isolation !== "os") throw new Error(`isolation ${row.isolation}`);
  return { ...row, runtime: runtime.runtime, dialect: runtime.dialect, isolation: row.isolation };
}

function poolTerms(id: string): string | null {
  const pools = JSON.parse(readFileSync(POOLS, "utf8")) as { vendor: string; termsRevision: string }[];
  return pools.find(row => row.vendor === id)?.termsRevision ?? null;
}

function io(home: string, extra: { now?: number; versions?: Versions; log?: Logger } = {}): KeysIo {
  const out: KeysIo = { home };
  if (extra.now !== undefined) out.now = extra.now;
  if (extra.versions !== undefined) out.versions = extra.versions;
  if (extra.log !== undefined) out.log = extra.log;
  return out;
}

function writeNodeConfig(home: string): void {
  const paths = agentPaths(home);
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configFile, JSON.stringify({
    node: NODE, fleetUrl: "ws://127.0.0.1:8791/agent", fleetKey: "MCowBQYDK2VwAyEA",
    keyPath: paths.keyPath, dbPath: paths.dbPath, relayPort: 8787,
  }));
}

function childEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  return env;
}

function clearOverrides(): () => void {
  const saved = new Map(OVERRIDES.map(key => [key, process.env[key]]));
  for (const key of OVERRIDES) delete process.env[key];
  return () => {
    for (const key of OVERRIDES) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o777;
}

function connectionsHome(home: string): string {
  return join(home, ".config", "morndo-connections");
}

function privateKeyPath(home: string): string {
  return join(agentPaths(home).stateDir, "xwing.key");
}

function flipLast(bytes: Buffer): Buffer {
  const copy = Buffer.from(bytes);
  const last = copy.length - 1;
  const value = copy[last];
  if (value === undefined) throw new Error("empty buffer");
  copy[last] = value ^ 0x01;
  return copy;
}

function fingerprintLine(text: string): string {
  const line = text.split("\n").map(row => row.trim()).find(row => /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/.test(row));
  expect(line).toBeTruthy();
  return line ?? "";
}

function filesContaining(root: string, needle: string): string[] {
  if (!existsSync(root)) return [];
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { walk(path); continue; }
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      if (readFileSync(path).includes(Buffer.from(needle))) hits.push(path);
    }
  };
  walk(root);
  return hits;
}

function sealedNames(home: string): string[] {
  const vault = join(connectionsHome(home), "vault");
  if (!existsSync(vault)) return [];
  return readdirSync(vault).filter(name => name.endsWith(".age"));
}

function keyConnections(home: string): KeyConnection[] {
  const db = join(connectionsHome(home), "connections.db");
  if (!existsSync(db)) return [];
  const store = new SqliteStore(db);
  try { return store.load().directory.connections.filter(isKey); }
  finally { store.close(); }
}

function expectNothingStored(home: string): void {
  expect(sealedNames(home)).toEqual([]);
  expect(keyConnections(home)).toEqual([]);
  expect(filesContaining(home, SAMPLE_KEY)).toEqual([]);
}

function loadSaved(home: string): { directory: Directory; pools: KeyPool[] } {
  const db = join(connectionsHome(home), "connections.db");
  const store = new SqliteStore(db);
  const pools = new SqliteKeyPoolStore(db);
  try {
    const directory = store.load().directory;
    const loaded = pools.names().live.map(name => {
      const row = pools.load(name).pool;
      if (!row) throw new Error(`missing pool ${name}`);
      return row;
    });
    return { directory, pools: loaded };
  } finally {
    store.close();
    pools.close();
  }
}

function runCli(home: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [ENTRY, ...args], { encoding: "utf8", env: childEnv(home), timeout: 15_000 });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  expect(stdout).not.toContain(SAMPLE_KEY);
  expect(stderr).not.toContain(SAMPLE_KEY);
  expect(result.error).toBeUndefined();
  return { status: result.status, stdout, stderr };
}

function sealFor(mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }, fields: {
  provider: string; pool: string; termsRevision: string; expiry: number; nodeId?: string; ownAccount?: boolean; cap?: number; key?: string;
}): SealedTransfer {
  return sealTransfer({
    nodePublic: node.publicKey, mac, transferId: randomBytes(16),
    nodeId: fields.nodeId ?? NODE, provider: fields.provider, pool: fields.pool,
    nodeFingerprint: node.fingerprint, expiry: fields.expiry, key: fields.key ?? SAMPLE_KEY,
    termsRevision: fields.termsRevision, termsBy: TERMS_BY,
    ownAccount: fields.ownAccount ?? true, cap: fields.cap ?? CAP,
  });
}

function anthropicTransfer(mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }, extra: { expiry?: number; ownAccount?: boolean; cap?: number; nodeId?: string } = {}): SealedTransfer {
  const revision = poolTerms("anthropic");
  if (!revision) throw new Error("anthropic has a key pool in the catalog");
  return sealFor(mac, node, {
    provider: "anthropic", pool: POOL, termsRevision: revision, expiry: extra.expiry ?? NOW + FIVE_MIN,
    ...(extra.nodeId !== undefined ? { nodeId: extra.nodeId } : {}),
    ...(extra.ownAccount !== undefined ? { ownAccount: extra.ownAccount } : {}),
    ...(extra.cap !== undefined ? { cap: extra.cap } : {}),
  });
}

function wordsOf(result: Accepted | Refused | { ok: true }): string {
  expect(result.ok).toBe(false);
  if (result.ok) return "";
  expect(result.words).not.toContain(SAMPLE_KEY);
  expect(result.words).not.toMatch(/\.ts:\d+/);
  return result.words;
}

async function nodeKey(mod: KeyModule, home: string): Promise<{ fingerprint: string; publicKey: Buffer }> {
  writeNodeConfig(home);
  const printed = await mod.runKeys(["fingerprint"], io(home, { now: NOW }));
  expect(printed.code).toBe(0);
  expect(printed.stderr).not.toContain(SAMPLE_KEY);
  const path = privateKeyPath(home);
  const seed = readFileSync(path);
  expect(seed).toHaveLength(32);
  expect(lstatSync(path).isFile()).toBe(true);
  expect(modeOf(path)).toBe(0o600);
  const publicKey = xwingPublic(seed);
  const fingerprint = groupedFingerprint(publicKey);
  expect(fingerprintLine(printed.stdout)).toBe(fingerprint);
  return { fingerprint, publicKey };
}

// The first transfer is refused and its public keys stay pending, so the one-argument command can pin them.
async function trustMac(mod: KeyModule, home: string, mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }): Promise<void> {
  const refused = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node));
  expect(refused.ok).toBe(false);
  const trusted = runCli(home, ["keys", "trust-mac", mac.fingerprint]);
  expect(trusted.status).toBe(0);
  expect(trusted.stdout).toContain(mac.fingerprint);
  expectNothingStored(home);
}

function ask(revision: string, dialect: string) {
  return {
    now: NOW, revision, workspace: { path: "/tmp/sample-workspace", remotes: [] as readonly string[] },
    dialect, runtime: { isolation: "rules" as const, dialects: [dialect] },
    floor: "rules" as const, limit: 1, reserve: 1, margin: 0, probe: false,
  };
}

function expectUsable(key: KeyConnection, revision: string, dialect: string): void {
  expect(availability(key, NOW, revision)).toBe("ready");
  expect(gate(key, ask(revision, dialect)).ok).toBe(true);
}

function expectPaused(directory: Directory, name: string, revision: string, dialect: string): void {
  const spent = recordSpend(directory, name, CAP, "manual", { kind: "principal", command: TERMS_BY }, NOW);
  expect(spent.ok).toBe(true);
  if (!spent.ok) return;
  const after = findConnection(spent.value, name);
  expect(after !== null && isKey(after)).toBe(true);
  if (after === null || !isKey(after)) return;
  expect(availability(after, NOW, revision)).toBe("budget");
  const blocked = gate(after, ask(revision, dialect));
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.error.problem).toBe("budget");
}

async function expectSealed(home: string, count: number, plains: readonly string[] = Array.from({ length: count }, () => SAMPLE_KEY)): Promise<void> {
  const dir = connectionsHome(home);
  const identityPath = join(dir, "identity");
  expect(modeOf(identityPath)).toBe(0o600);
  const identity = readFileSync(identityPath, "utf8").trim();
  expect(identity.startsWith("AGE-SECRET-KEY-PQ-1")).toBe(true);
  expect((await identityToRecipient(identity)).startsWith("age1pq1")).toBe(true);
  expect(modeOf(join(dir, "connections.db"))).toBe(0o600);
  expect(modeOf(dir) & 0o077).toBe(0);
  expect(modeOf(join(dir, "vault")) & 0o077).toBe(0);
  const names = sealedNames(home);
  expect(names).toHaveLength(count);
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const left = [...plains];
  for (const name of names) {
    const file = join(dir, "vault", name);
    expect(modeOf(file)).toBe(0o600);
    const bytes = readFileSync(file);
    expect(bytes.subarray(0, 21).toString("utf8")).toBe("age-encryption.org/v1");
    const plain = Buffer.from(await decrypter.decrypt(bytes, "uint8array"));
    try {
      const text = plain.toString("utf8");
      const at = left.indexOf(text);
      expect(at).toBeGreaterThanOrEqual(0);
      if (at >= 0) left.splice(at, 1);
      expect(bytes.includes(Buffer.from(text))).toBe(false);
    } finally { plain.fill(0); }
  }
  expect(left).toEqual([]);
  for (const text of plains) expect(filesContaining(home, text)).toEqual([]);
}

// The lease gate compares a connection's terms to the vendor catalog. The pool's terms are the ones the owner
// acknowledged on the sheet. A provider with no pool row is a single key, and its connection terms are the given ones.
function expectStored(home: string, provider: string, poolName: string | null, givenTerms: string, keyText = SAMPLE_KEY): { directory: Directory; key: KeyConnection } {
  const saved = loadSaved(home);
  const found = saved.directory.connections.find(connection => isKey(connection) && connection.vendor === provider);
  expect(found).toBeTruthy();
  if (!found || !isKey(found)) throw new Error(`no ${provider} key`);
  const preset = vendor(provider);
  const key = found;
  expect(key.runtime).toBe(preset.runtime);
  expect(key.isolation).toBe(preset.isolation);
  expect(key.status).toBe("on");
  expect(key.billing).toBe("metered");
  expect(key.expiry).toBeNull();
  expect(key.budget).toEqual({ kind: "capped", amount: CAP });
  expect(key.fingerprint).toBe(fingerprintOf(Buffer.from(keyText)));
  expect(key.terms).toMatchObject({ by: TERMS_BY, revision: preset.terms.revision });
  expect((key as KeyConnection & { ownAccount?: unknown }).ownAccount).toBe(true);
  if (poolName === null) {
    expect(saved.pools.some(pool => pool.vendor === provider)).toBe(false);
    expect(key.terms?.revision).toBe(givenTerms);
  } else {
    const pool = saved.pools.find(item => item.name === poolName);
    expect(pool).toBeTruthy();
    if (!pool) throw new Error(`no pool ${poolName}`);
    expect(pool.vendor).toBe(provider);
    expect(pool.runtime).toBe(preset.runtime);
    expect(pool.terms).toMatchObject({ by: TERMS_BY, revision: givenTerms });
    expect(pool.members.some(member => member.credential === key.name)).toBe(true);
    expect(pool.events.some(event => event.type === "OwnerConfirmed" && event.member === key.name)).toBe(true);
  }
  expectUsable(key, preset.terms.revision, preset.dialect);
  return { directory: saved.directory, key };
}

function watchZeros(run: () => Promise<void>): Promise<boolean> {
  const needle = Buffer.from(SAMPLE_KEY);
  let saw = false;
  const note = (view: ArrayBufferView): void => {
    if (Buffer.from(view.buffer, view.byteOffset, view.byteLength).includes(needle)) saw = true;
  };
  // oxlint-disable-next-line typescript/unbound-method -- saved to be put back, called with its own receiver
  const origUint = Uint8Array.prototype.fill;
  const origBuffer = Buffer.prototype.fill;
  Uint8Array.prototype.fill = function (this: Uint8Array, value: number, start?: number, end?: number): Uint8Array {
    if (value === 0) note(this);
    if (start === undefined) return origUint.call(this, value);
    if (end === undefined) return origUint.call(this, value, start);
    return origUint.call(this, value, start, end);
  };
  const wrapped = function (this: Buffer, value: number, offset?: number, end?: number, encoding?: BufferEncoding): Buffer {
    if (value === 0) note(this);
    if (offset === undefined) return origBuffer.call(this, value);
    if (end === undefined) return origBuffer.call(this, value, offset);
    if (encoding === undefined) return origBuffer.call(this, value, offset, end);
    return origBuffer.call(this, value, offset, end, encoding);
  };
  Buffer.prototype.fill = wrapped as typeof Buffer.prototype.fill;
  return run().finally(() => {
    Uint8Array.prototype.fill = origUint;
    Buffer.prototype.fill = origBuffer;
  }).then(() => saw);
}

async function captureChannels(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- saved to be put back, called with their own receivers
  const saved = { log: console.log, error: console.error, warn: console.warn, out: process.stdout.write, err: process.stderr.write };
  const take = (...args: unknown[]): void => { chunks.push(args.map(part => String(part)).join(" ")); };
  console.log = take;
  console.error = take;
  console.warn = take;
  process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try { await run(); }
  finally {
    console.log = saved.log;
    console.error = saved.error;
    console.warn = saved.warn;
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
  return chunks.join("\n");
}

function plainVersion(words: string): void {
  expect(words).toMatch(/24\.15/);
  expect(words).toMatch(/OpenSSL/);
  expect(words).toMatch(/3\.5/);
  expect(words).not.toContain(SAMPLE_KEY);
  expect(words).not.toMatch(/\.ts:\d+/);
}

describe("API keys from the Mac, on the node (ADR-0052)", () => {
  let home = "";
  let cleanup = (): void => {};
  let restoreEnv = (): void => {};

  beforeEach(() => {
    ({ home, cleanup } = tempHome("morndo-api-keys-"));
    restoreEnv = clearOverrides();
  });
  afterEach(() => {
    restoreEnv();
    cleanup();
  });

  it("the node makes its X-Wing key once, keeps it private and prints its fingerprint", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const path = privateKeyPath(home);
    const first = readFileSync(path);
    const again = await mod.runKeys(["fingerprint"], io(home, { now: NOW }));
    expect(again.code).toBe(0);
    expect(readFileSync(path).equals(first)).toBe(true);
    expect(fingerprintLine(again.stdout)).toBe(node.fingerprint);
    const cli = runCli(home, ["keys", "fingerprint"]);
    expect(cli.status).toBe(0);
    expect(fingerprintLine(cli.stdout)).toBe(node.fingerprint);
    expect(readFileSync(path).equals(first)).toBe(true);
  });

  it("the node opens the X-Wing draft's Appendix C test vectors", async () => {
    const mod = await loadKeys();
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/xwing-appendix-c.json"), "utf8")) as {
      source: string; vectors: { sk: string; ct: string; ss: string }[];
    };
    expect(fixture.source).toContain("draft-connolly-cfrg-xwing-kem-11");
    expect(fixture.source).toContain("23 September 2026");
    expect(fixture.source).toContain("Appendix C");
    expect(fixture.source).toContain("https://www.ietf.org/archive/id/draft-connolly-cfrg-xwing-kem-11.txt");
    expect(fixture.vectors).toHaveLength(3);
    for (const vector of fixture.vectors) {
      const shared = Buffer.from(mod.xwingDecapsulate(Buffer.from(vector.sk, "hex"), Buffer.from(vector.ct, "hex")));
      expect(shared.toString("hex")).toBe(vector.ss);
    }
  });

  it("a transfer from a trusted Mac is opened, stored sealed at rest and answered with the last four", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const accepted = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node));
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.lastFour).toBe(LAST_FOUR);
    expect(JSON.stringify(accepted)).not.toContain(SAMPLE_KEY);
    const revision = poolTerms("anthropic");
    if (!revision) throw new Error("anthropic has a key pool in the catalog");
    expectStored(home, "anthropic", POOL, revision);
    await expectSealed(home, 1);
  });

  it("a first transfer from a Mac never trusted on the machine is refused, with the trust-mac command in the words", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    const refused = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node));
    const words = wordsOf(refused);
    expect(words).toContain("morndo-node keys trust-mac");
    expect(words).toContain(mac.fingerprint);
    expectNothingStored(home);
  });

  it("a tampered ciphertext, a changed associated datum, or one missing signature is refused and nothing is stored", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const transfer = anthropicTransfer(mac, node);
    const flippedCiphertext = flipLast(Buffer.from(transfer.ciphertext, "base64"));
    const flippedContext = flipLast(Buffer.from(transfer.context, "base64"));
    const bad = [
      resign(mac, transfer, { ciphertext: flippedCiphertext }),
      resign(mac, transfer, { context: flippedContext }),
      { ...transfer, mldsaSignature: "" },
      { ...transfer, p256Signature: "" },
    ];
    for (const candidate of bad) {
      wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), candidate));
      expectNothingStored(home);
    }
  });

  it("a replayed transfer is refused, also after the node restarts", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const transfer = anthropicTransfer(mac, node);
    const accepted = await mod.acceptApiKey(io(home, { now: NOW }), transfer);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.lastFour).toBe(LAST_FOUR);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), transfer));
    expect(sealedNames(home)).toHaveLength(1);
    const transferPath = join(home, "replay-transfer.json");
    writeFileSync(transferPath, JSON.stringify(transfer));
    const child = spawnSync(process.execPath, [REPLAY, home, transferPath, String(NOW)], {
      encoding: "utf8", env: childEnv(home), timeout: 15_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout ?? "").not.toContain(SAMPLE_KEY);
    expect(child.stderr ?? "").not.toContain(SAMPLE_KEY);
    const replayed = JSON.parse(child.stdout ?? "") as { ok: boolean };
    expect(replayed.ok).toBe(false);
    expect(sealedNames(home)).toHaveLength(1);
    expect(filesContaining(home, SAMPLE_KEY)).toEqual([]);
  });

  it("a transfer for another node, or past its expiry, is refused", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node, { nodeId: "other-node" })));
    expectNothingStored(home);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node, { expiry: NOW - 3 * 60 * 1000 })));
    expectNothingStored(home);
    // Two minutes of skew: ninety seconds past the expiry is still accepted.
    const withinSkew = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node, { expiry: NOW - 90_000 }));
    expect(withinSkew.ok).toBe(true);
    if (withinSkew.ok) expect(withinSkew.lastFour).toBe(LAST_FOUR);
    expect(sealedNames(home)).toHaveLength(1);
  });

  it("a forgotten or removed Mac's transfer is refused", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const forgotten = makeMac();
    await trustMac(mod, home, forgotten, node);
    const dropped = runCli(home, ["keys", "forget-mac", forgotten.fingerprint]);
    expect(dropped.status).toBe(0);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(forgotten, node)));
    expectNothingStored(home);

    const kept = makeMac();
    const removed = makeMac();
    await trustMac(mod, home, kept, node);
    await trustMac(mod, home, removed, node);
    const removal = await mod.acceptMacRemoval(io(home, { now: NOW }), macRemoval(kept, removed.fingerprint));
    expect(removal.ok).toBe(true);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(removed, node)));
    expectNothingStored(home);
    const stillTrusted = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(kept, node));
    expect(stillTrusted.ok).toBe(true);
    if (stillTrusted.ok) expect(stillTrusted.lastFour).toBe(LAST_FOUR);
    expect(sealedNames(home)).toHaveLength(1);
  });

  it("no key text reaches the node's logs, errors or answers, and the plain buffer is zeroed", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const { log, lines } = captureLog();
    // A cap of zero cannot be stored. The transfer still has to be opened to see that, and the plain bytes then go.
    const rejectedText = await captureChannels(async () => {
      const saw = await watchZeros(async () => {
        wordsOf(await mod.acceptApiKey(io(home, { now: NOW, log }), anthropicTransfer(mac, node, { cap: 0 })));
      });
      expect(saw).toBe(true);
    });
    expect(rejectedText).not.toContain(SAMPLE_KEY);
    expect(lines.join("\n")).not.toContain(SAMPLE_KEY);
    expectNothingStored(home);

    const acceptedText = await captureChannels(async () => {
      const saw = await watchZeros(async () => {
        const accepted = await mod.acceptApiKey(io(home, { now: NOW, log }), anthropicTransfer(mac, node));
        expect(accepted.ok).toBe(true);
        if (!accepted.ok) return;
        expect(accepted.lastFour).toBe(LAST_FOUR);
        expect(JSON.stringify(accepted)).not.toContain(SAMPLE_KEY);
      });
      expect(saw).toBe(true);
    });
    expect(acceptedText).not.toContain(SAMPLE_KEY);
    expect(lines.join("\n")).not.toContain(SAMPLE_KEY);
    expect(filesContaining(home, SAMPLE_KEY)).toEqual([]);
    await expectSealed(home, 1);
  });

  it("the owner's terms, own-account confirmation and cap are written as given, and over the cap the key is paused", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const anthropicTerms = poolTerms("anthropic");
    if (!anthropicTerms) throw new Error("anthropic has a key pool in the catalog");
    const pooled = await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node));
    expect(pooled.ok).toBe(true);
    if (pooled.ok) expect(pooled.lastFour).toBe(LAST_FOUR);
    const stored = expectStored(home, "anthropic", POOL, anthropicTerms);
    expectPaused(stored.directory, stored.key.name, vendor("anthropic").terms.revision, vendor("anthropic").dialect);

    expect(poolTerms("openai")).toBeNull();
    const single = await mod.acceptApiKey(io(home, { now: NOW }), sealFor(mac, node, {
      provider: "openai", pool: "", termsRevision: vendor("openai").terms.revision, expiry: NOW + FIVE_MIN, key: SECOND_KEY,
    }));
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.lastFour).toBe(SECOND_KEY.slice(-4));
      expect(JSON.stringify(single)).not.toContain(SECOND_KEY);
    }
    const alone = expectStored(home, "openai", null, vendor("openai").terms.revision, SECOND_KEY);
    expectPaused(alone.directory, alone.key.name, vendor("openai").terms.revision, vendor("openai").dialect);
    await expectSealed(home, 2, [SAMPLE_KEY, SECOND_KEY]);
  });

  it("on Node older than 24.15 or OpenSSL older than 3.5 the node refuses in plain words", async () => {
    const mod = await loadKeys();
    const oldNode = mod.cryptoAllowsApiKeys({ node: "24.14.9", openssl: "3.5.0" });
    const oldOpenSsl = mod.cryptoAllowsApiKeys({ node: "24.15.0", openssl: "3.4.9" });
    expect(oldNode.ok).toBe(false);
    expect(oldOpenSsl.ok).toBe(false);
    if (!oldNode.ok) plainVersion(oldNode.words);
    if (!oldOpenSsl.ok) plainVersion(oldOpenSsl.words);
    expect(mod.cryptoAllowsApiKeys({ node: "24.15.0", openssl: "3.5.0" })).toEqual({ ok: true });
    expect(mod.cryptoAllowsApiKeys({ node: process.versions.node, openssl: process.versions.openssl })).toEqual({ ok: true });

    writeNodeConfig(home);
    const refusedNode = await mod.runKeys(["fingerprint"], io(home, { now: NOW, versions: { node: "24.14.9", openssl: "3.5.0" } }));
    expect(refusedNode.code).not.toBe(0);
    plainVersion(refusedNode.stderr);
    expect(existsSync(privateKeyPath(home))).toBe(false);

    const allowed = await mod.runKeys(["fingerprint"], io(home, { now: NOW, versions: { node: "24.15.0", openssl: "3.5.0" } }));
    expect(allowed.code).toBe(0);
    const node = { fingerprint: fingerprintLine(allowed.stdout), publicKey: xwingPublic(readFileSync(privateKeyPath(home))) };
    const mac = makeMac();
    const transfer = anthropicTransfer(mac, node);
    const refusedOpenSsl = await mod.acceptApiKey(io(home, { now: NOW, versions: { node: "26.3.1", openssl: "3.4.9" } }), transfer);
    plainVersion(wordsOf(refusedOpenSsl));
    const refusedAgain = await mod.acceptApiKey(io(home, { now: NOW, versions: { node: "24.14.9", openssl: "3.6.4" } }), transfer);
    plainVersion(wordsOf(refusedAgain));
    expectNothingStored(home);
  });

  it("a transfer with one good signature and one forged one is refused", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trustMac(mod, home, mac, node);
    const transfer = anthropicTransfer(mac, node);
    // A signature of other bytes, from the same key: the right length and encoding, and it does not verify.
    const forged = mac.sign(Buffer.from("morndo-api-key-forged/v1"));
    const mldsa = Buffer.from(transfer.mldsaSignature, "base64");
    const p256 = Buffer.from(transfer.p256Signature, "base64");
    expect(forged.mldsa).toHaveLength(mldsa.length);
    expect(forged.p256).toHaveLength(p256.length);
    expect(forged.mldsa.equals(mldsa)).toBe(false);
    expect(forged.p256.equals(p256)).toBe(false);
    const wrongP256 = { ...transfer, p256Signature: forged.p256.toString("base64") };
    const wrongMldsa = { ...transfer, mldsaSignature: forged.mldsa.toString("base64") };
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), wrongP256));
    expectNothingStored(home);
    wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), wrongMldsa));
    expectNothingStored(home);
  });

  it("a Mac the node has seen but was never told to trust stays refused", async () => {
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    const first = wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node)));
    expect(first).toContain("morndo-node keys trust-mac");
    expect(first).toContain(mac.fingerprint);
    expectNothingStored(home);
    // The first refusal kept this Mac's keys. A later transfer still needs trust-mac on the machine.
    const second = wordsOf(await mod.acceptApiKey(io(home, { now: NOW }), anthropicTransfer(mac, node)));
    expect(second).toContain("morndo-node keys trust-mac");
    expect(second).toContain(mac.fingerprint);
    expectNothingStored(home);
  });
});
