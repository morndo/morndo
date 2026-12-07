// The review fixes for a key sent from the Mac (ADR-0052, rulings R1–R4). Each test fails on the
// node that writes the hybrid identity over the vault's X25519 identity, stores the Mac's terms
// revision, and accepts a transfer before it has finished the checks.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acknowledge, acknowledgeKeyPoolTerms, addKey, addSubscription, createKeyPool, findConnection, isKey, joinKeyPool, ok, placeNew,
  type Actor, type KeyConnection,
} from "@morndo/domain";
import { afterEach, describe, expect, it } from "vitest";
import { openHome } from "../../connections/src/compose.ts";
import { recipientStanzas } from "../../connections/src/adapters/vault-age.ts";
import { fingerprintOf } from "../../connections/src/adapters/secret-ref.ts";
import { SqliteKeyPoolStore } from "../../connections/src/adapters/key-pool-store-sqlite.ts";
import { SqliteStore } from "../../connections/src/adapters/store-sqlite.ts";
import { agentPaths } from "../src/paths.ts";
import { keyPoolAccounts } from "../src/signin/key-pool-accounts.ts";
import { introduceMac, makeMac, sealTransfer, xwingPublic, type MacIntroduction, type MacKeys, type SealedTransfer } from "./api-key-mac.ts";
import { tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const SAMPLE_KEY = "sk-sample-0000aaaa1111";
const OPENAI_KEY = "sk-sample-0000bbbb2222";
const EARLIER = "earlier-sample-secret";
const LATER = "later-sample-secret";
const NODE = "sample-node";
const POOL = "sample-pool";
const TERMS_BY = "owner-sample";
const CAP = 17.25;
const NOW = 1_767_000_000_000;
const FIVE_MIN = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const SENTINEL = 1;
const ACTOR: Actor = { kind: "principal", command: "local" };
const VENDORS = fileURLToPath(new URL("../../../packages/protocol/catalog/vendors.json", import.meta.url));
const POOLS = fileURLToPath(new URL("../../../packages/protocol/catalog/key-pools.json", import.meta.url));
const OVERRIDES = ["MORNDO_CONNECTIONS_HOME", "MORNDO_VAULT", "MORNDO_CATALOG", "MORNDO_NODE_LOG_LEVEL", "MORNDO_NODE_TEST_HOOKS"];

type Versions = { node: string; openssl: string };
type KeysIo = { home: string; now?: number; versions?: Versions };
type Accepted = { ok: true; lastFour: string };
type Refused = { ok: false; words: string };
type TransportAnswer = { ok: true; publicKey: string; fingerprint: string; macTrusted: boolean } | Refused;
type KeyModule = {
  acceptApiKey(io: KeysIo, transfer: SealedTransfer, clearId?: string): Promise<Accepted | Refused>;
  transportKey(io: KeysIo, intro: MacIntroduction): Promise<TransportAnswer> | TransportAnswer;
  runKeys(argv: readonly string[], io: KeysIo): Promise<{ code: number; stdout: string; stderr: string }>;
};

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
});

function keysSpecifier(): string {
  return new URL("../src/keys/api-keys.ts", import.meta.url).href;
}

async function loadKeys(): Promise<KeyModule> {
  return await import(keysSpecifier()) as KeyModule;
}

function fresh(): string {
  const restore = clearOverrides();
  const { home, cleanup } = tempHome("morndo-key-fix-");
  stops.push(() => { cleanup(); restore(); });
  return home;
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

function vendor(id: string): { runtime: string; isolation: "none" | "rules" | "os"; terms: { revision: string } } {
  const vendors = JSON.parse(readFileSync(VENDORS, "utf8")) as { id: string; isolation: string; terms: { revision: string }; runtimes: { runtime: string }[] }[];
  const row = vendors.find(item => item.id === id);
  const runtime = row?.runtimes[0]?.runtime;
  if (!row || !runtime) throw new Error(`no vendor ${id}`);
  if (row.isolation !== "none" && row.isolation !== "rules" && row.isolation !== "os") throw new Error(`isolation ${row.isolation}`);
  return { runtime, isolation: row.isolation, terms: row.terms };
}

function poolRevision(id: string): string {
  const pools = JSON.parse(readFileSync(POOLS, "utf8")) as { vendor: string; termsRevision: string }[];
  const revision = pools.find(row => row.vendor === id)?.termsRevision;
  if (!revision) throw new Error(`${id} has a key pool in the catalog`);
  return revision;
}

function writeNodeConfig(home: string): void {
  const paths = agentPaths(home);
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configFile, JSON.stringify({
    node: NODE, fleetUrl: "ws://127.0.0.1:8791/agent", fleetKey: "AA==",
    keyPath: paths.keyPath, dbPath: paths.dbPath, relayPort: 8787,
  }));
}

function connectionsDir(home: string): string {
  return join(home, ".config", "morndo-connections");
}

function dbPath(home: string): string {
  return join(connectionsDir(home), "connections.db");
}

function keyRows(home: string): KeyConnection[] {
  const db = dbPath(home);
  if (!existsSync(db)) return [];
  const store = new SqliteStore(db);
  try { return store.load().directory.connections.filter(isKey); }
  finally { store.close(); }
}

function vaultFiles(home: string): string[] {
  const vault = join(connectionsDir(home), "vault");
  if (!existsSync(vault)) return [];
  return readdirSync(vault).filter(name => name.endsWith(".age"));
}

function book(home: string): { pending: Record<string, { arrived?: number }>; trusted: Record<string, unknown> } {
  const path = join(agentPaths(home).stateDir, "macs.json");
  if (!existsSync(path)) return { pending: {}, trusted: {} };
  return JSON.parse(readFileSync(path, "utf8")) as { pending: Record<string, { arrived?: number }>; trusted: Record<string, unknown> };
}

function stanzaTypes(file: Buffer): string[] {
  const text = file.toString("latin1");
  const types: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("--- ")) break;
    if (!line.startsWith("-> ")) continue;
    const type = line.slice(3).split(" ")[0] ?? "";
    if (!/^[!-~]{1,8}-grease$/.test(type)) types.push(type);
  }
  return types;
}

function clearTransferId(transfer: SealedTransfer): string {
  const context = Buffer.from(transfer.context, "base64");
  const prefix = Buffer.from("morndo-api-key/v1\0", "utf8");
  return `kt-${context.subarray(prefix.length, prefix.length + 16).toString("hex")}`;
}

async function nodeKey(mod: KeyModule, home: string): Promise<{ fingerprint: string; publicKey: Buffer }> {
  writeNodeConfig(home);
  const printed = await mod.runKeys(["fingerprint"], { home, now: NOW });
  expect(printed.code).toBe(0);
  const seed = readFileSync(join(agentPaths(home).stateDir, "xwing.key"));
  try {
    const publicKey = xwingPublic(seed);
    return { fingerprint: printed.stdout.trim(), publicKey };
  } finally { seed.fill(0); }
}

function seal(mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }, fields: {
  provider?: string; pool?: string; termsRevision?: string; expiry?: number; key?: string;
} = {}): SealedTransfer {
  const provider = fields.provider ?? "anthropic";
  return sealTransfer({
    nodePublic: node.publicKey, mac, transferId: randomBytes(16),
    nodeId: NODE, provider, pool: fields.pool ?? POOL,
    nodeFingerprint: node.fingerprint, expiry: fields.expiry ?? NOW + FIVE_MIN,
    key: fields.key ?? SAMPLE_KEY,
    termsRevision: fields.termsRevision ?? poolRevision("anthropic"),
    termsBy: TERMS_BY, ownAccount: true, cap: CAP,
  });
}

async function trust(mod: KeyModule, home: string, mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }): Promise<void> {
  const refused = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
  expect(refused.ok).toBe(false);
  const trusted = await mod.runKeys(["trust-mac", mac.fingerprint], { home, now: NOW });
  expect(trusted.code).toBe(0);
}

function replaceSave(proto: object, next: () => boolean): () => void {
  const previous = Object.getOwnPropertyDescriptor(proto, "save");
  if (!previous) throw new Error("save is missing");
  Object.defineProperty(proto, "save", { ...previous, value: next });
  return () => { Object.defineProperty(proto, "save", previous); };
}

// The first directory save is the one that records the key. A later one is the undo.
function failSaveAfter(proto: object, keep: number): () => void {
  const previous = Object.getOwnPropertyDescriptor(proto, "save");
  if (!previous || typeof previous.value !== "function") throw new Error("save is missing");
  const original = previous.value as (this: unknown, ...args: unknown[]) => boolean;
  let seen = 0;
  Object.defineProperty(proto, "save", {
    ...previous,
    value(this: unknown, ...args: unknown[]) {
      seen += 1;
      if (seen > keep) throw new Error("database is locked");
      return original.apply(this, args);
    },
  });
  return () => { Object.defineProperty(proto, "save", previous); };
}

function saveDirectory(home: string, directory: ReturnType<SqliteStore["load"]>["directory"], policy: ReturnType<SqliteStore["load"]>["policy"], version: number): void {
  const store = new SqliteStore(dbPath(home));
  try {
    if (!store.save(directory, policy, version)) throw new Error("directory was not saved");
  } finally { store.close(); }
}

describe("the account list", () => {
  async function showsSentKeys(earlier: boolean): Promise<void> {
    const home = fresh();
    if (earlier) {
      const vault = openHome({ HOME: home });
      await vault.seal("earlier-secret", EARLIER);
      vault.close();
    }
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const pooled = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(pooled.ok, JSON.stringify(pooled)).toBe(true);
    const single = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, {
      provider: "openai", pool: "", key: OPENAI_KEY, termsRevision: vendor("openai").terms.revision,
    }));
    expect(single.ok, JSON.stringify(single)).toBe(true);
    const accounts = await keyPoolAccounts(home);
    expect(accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "apiKey", provider: "Anthropic", name: POOL, hint: "1111" }),
      expect.objectContaining({ kind: "apiKey", provider: "OpenAI", hint: "2222" }),
    ]));
    expect(accounts).toHaveLength(2);
  }

  it("shows a pooled key and a single key sent from the Mac on a fresh node", async () => {
    await showsSentKeys(false);
  });

  it("shows a pooled key and a single key sent from the Mac on a node that already holds a secret", async () => {
    await showsSentKeys(true);
  });

  it("a poll on a node with no identity file writes nothing", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const accepted = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    const dir = connectionsDir(home);
    for (const name of ["identity", "identity-pq"]) {
      const path = join(dir, name);
      if (existsSync(path)) unlinkSync(path);
    }
    expect(existsSync(join(dir, "identity"))).toBe(false);
    expect(existsSync(join(dir, "identity-pq"))).toBe(false);
    const accounts = await keyPoolAccounts(home);
    expect(accounts).toEqual([]);
    expect(existsSync(join(dir, "identity"))).toBe(false);
    expect(existsSync(join(dir, "identity-pq"))).toBe(false);
  });
});

describe("an API key beside the connections vault", () => {
  it("a transfer on a node that already has a sealed secret opens through the vault, and the earlier secret still opens", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const earlier = openHome({ HOME: home });
    await earlier.seal("earlier-secret", EARLIER);
    const identity = readFileSync(earlier.identity, "utf8");
    earlier.close();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const accepted = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    expect(readFileSync(join(connectionsDir(home), "identity"), "utf8")).toBe(identity);
    const again = openHome({ HOME: home });
    try {
      expect(await again.open("earlier-secret")).toBe(EARLIER);
      const names = vaultFiles(home).filter(name => name !== "earlier-secret.age");
      expect(names).toHaveLength(1);
      expect(await again.open(names[0]!.slice(0, -".age".length))).toBe(SAMPLE_KEY);
    } finally { again.close(); }
  });

  it("a fresh node still seals and opens a later secret, and the API key file has only the hybrid stanza", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const accepted = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    const hybrid = readFileSync(join(connectionsDir(home), "identity-pq"), "utf8").trim();
    expect(hybrid.startsWith("AGE-SECRET-KEY-PQ-1")).toBe(true);
    const x25519 = join(connectionsDir(home), "identity");
    if (existsSync(x25519)) {
      const text = readFileSync(x25519, "utf8").trim();
      expect(text.startsWith("AGE-SECRET-KEY-1")).toBe(true);
      expect(text.startsWith("AGE-SECRET-KEY-PQ-1")).toBe(false);
    }
    const [name] = vaultFiles(home);
    expect(name).toBeTruthy();
    const file = readFileSync(join(connectionsDir(home), "vault", name ?? ""));
    expect(recipientStanzas(file)).toBe(1);
    expect(stanzaTypes(file)).toEqual(["mlkem768x25519"]);
    const later = openHome({ HOME: home });
    try {
      await later.seal("later-secret", LATER);
      expect(await later.open("later-secret")).toBe(LATER);
      expect(await later.open((name ?? "").slice(0, -".age".length))).toBe(SAMPLE_KEY);
    } finally { later.close(); }
  });
});

describe("the catalog's terms revision", () => {
  it("a key added to a pool that already serves keeps that pool's catalog revision", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const revision = poolRevision("anthropic");
    const preset = vendor("anthropic");
    const store = new SqliteStore(dbPath(home));
    const pools = new SqliteKeyPoolStore(dbPath(home));
    try {
      const loaded = store.load();
      const added = addKey(loaded.directory, {
        name: "seed-key", vendor: "anthropic", runtime: preset.runtime, isolation: preset.isolation, floor: preset.isolation,
        ref: "seedref", fingerprint: fingerprintOf(Buffer.from("sk-sample-seed-key-9999")),
        billing: "metered", budget: { kind: "capped", amount: 1 }, expiry: null,
      }, ACTOR, SENTINEL);
      if (!added.ok) throw new Error(added.error.problem);
      const acked = acknowledge(added.value, "seed-key", preset.terms.revision, TERMS_BY, ACTOR, SENTINEL);
      if (!acked.ok) throw new Error(acked.error.problem);
      if (!store.save(acked.value, placeNew(loaded.policy, "seed-key", SENTINEL), loaded.version)) throw new Error("seed directory");
      const created = createKeyPool(
        { name: POOL, runtime: preset.runtime, vendor: "anthropic" },
        { connections: ["seed-key"], pools: [], deleted: [] }, ACTOR, SENTINEL,
      );
      if (!created.ok) throw new Error(created.error);
      const termed = acknowledgeKeyPoolTerms(created.value, revision, TERMS_BY, ACTOR, SENTINEL);
      if (!termed.ok) throw new Error(termed.error);
      const member = findConnection(acked.value, "seed-key");
      if (!member || !isKey(member)) throw new Error("seed key");
      const joined = joinKeyPool(termed.value, member, { elsewhere: [] }, null, true, ACTOR, SENTINEL);
      if (!joined.ok) throw new Error(joined.error);
      if (!pools.save(joined.value, 0)) throw new Error("seed pool");
    } finally {
      store.close();
      pools.close();
    }
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const accepted = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    const saved = new SqliteKeyPoolStore(dbPath(home));
    try {
      const pool = saved.load(POOL).pool;
      expect(pool?.terms).toMatchObject({ revision, at: SENTINEL });
    } finally { saved.close(); }
    const service = openHome({ HOME: home });
    try {
      const serve = await service.keypools.canServe(POOL, async () => ok(null));
      expect(serve.ok, JSON.stringify(serve)).toBe(true);
    } finally { service.close(); }
  });

  it("a transfer with any other revision is refused and nothing is written", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const refused = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, { termsRevision: "not-the-catalog" }));
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.words).toMatch(/terms/i);
      expect(refused.words).toMatch(/sheet/i);
    }
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
  });
});

describe("one copy of a key", () => {
  it("a second transfer of the same key is refused and one key row stays", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const first = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(first.ok).toBe(true);
    const second = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.words).toBe(`This key is already on this node (…${SAMPLE_KEY.slice(-4)}). Nothing was changed.`);
    expect(keyRows(home)).toHaveLength(1);
  });
});

describe("writes that can be refused", () => {
  it("a pool name taken by a login is refused, with no key row and no vault file", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const preset = vendor("anthropic");
    const store = new SqliteStore(dbPath(home));
    try {
      const loaded = store.load();
      const added = addSubscription(loaded.directory, {
        name: POOL, vendor: "anthropic", runtime: preset.runtime, isolation: preset.isolation, floor: preset.isolation, configDir: null,
      }, ACTOR, NOW);
      if (!added.ok) throw new Error(added.error.problem);
      saveDirectory(home, added.value, placeNew(loaded.policy, POOL, NOW), loaded.version);
    } finally { store.close(); }
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const refused = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(refused.ok).toBe(false);
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
  });

  it("a database error while the key is stored leaves no vault file and says nothing was kept", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const restore = replaceSave(SqliteStore.prototype, () => {
      throw new Error("database is locked");
    });
    try {
      const failed = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.words).toBe("The key could not be stored. Nothing was kept.");
      expect(vaultFiles(home)).toEqual([]);
    } finally { restore(); }
  });

  it("undoing a failed pool save keeps a change made meanwhile and drops only the new key", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const db = dbPath(home);
    const restore = replaceSave(SqliteKeyPoolStore.prototype, () => {
      const store = new SqliteStore(db);
      try {
        const loaded = store.load();
        const preset = vendor("openai");
        const added = addSubscription(loaded.directory, {
          name: "side-door", vendor: "openai", runtime: preset.runtime, isolation: preset.isolation, floor: preset.isolation, configDir: null,
        }, ACTOR, NOW);
        if (!added.ok) throw new Error(added.error.problem);
        if (!store.save(added.value, placeNew(loaded.policy, "side-door", NOW), loaded.version)) {
          throw new Error("side door was not saved");
        }
      } finally { store.close(); }
      throw new Error("pool save failed");
    });
    try {
      const failed = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.words).toContain("Nothing was kept");
    } finally { restore(); }
    const store = new SqliteStore(db);
    try {
      const loaded = store.load();
      expect(loaded.directory.connections.map(connection => connection.name)).toEqual(["side-door"]);
      expect(loaded.policy.priority.order).toContain("side-door");
      const names = new Set(loaded.directory.connections.map(connection => connection.name));
      expect(loaded.directory.events.filter(event => !names.has(event.name))).toEqual([]);
      expect(loaded.directory.events.some(event => event.name === "side-door")).toBe(true);
    } finally { store.close(); }
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
  });

  it("a failed undo leaves the key and its sealed file, and says the key is on this node but not in the pool", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const restoreDirectory = failSaveAfter(SqliteStore.prototype, 1);
    const restorePool = replaceSave(SqliteKeyPoolStore.prototype, () => false);
    try {
      const failed = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
      expect(failed.ok).toBe(false);
      const rows = keyRows(home);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("on");
      expect(vaultFiles(home)).toHaveLength(1);
      if (!failed.ok) {
        expect(failed.words).toContain(rows[0]?.name ?? "");
        expect(failed.words).toContain("on this node");
        expect(failed.words).toContain("not in the pool");
        expect(failed.words).not.toContain("Nothing was kept");
        expect(failed.words).not.toContain("could not be opened");
      }
      const accounts = await keyPoolAccounts(home);
      expect(accounts).toEqual([expect.objectContaining({ kind: "apiKey", provider: "Anthropic", hint: "1111" })]);
    } finally {
      restorePool();
      restoreDirectory();
    }
  });

  it("a store that fails after the id was recorded leaves nothing, and the same transfer is then already used", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const transfer = seal(mac, node);
    // The seal writes the hybrid identity after the id is recorded. A directory there makes that write fail.
    mkdirSync(join(connectionsDir(home), "identity-pq"), { recursive: true, mode: 0o700 });
    const failed = await mod.acceptApiKey({ home, now: NOW }, transfer);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.words).toContain("Nothing was kept");
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
    const again = await mod.acceptApiKey({ home, now: NOW }, transfer);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.words).toMatch(/already/);
  });
});

describe("the replay file", () => {
  it("an unreadable or corrupt replay file refuses the transfer and names the file", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const path = join(agentPaths(home).stateDir, "api-key-transfers.json");
    writeFileSync(path, "{", { mode: 0o600 });
    const corrupt = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) expect(corrupt.words).toContain("api-key-transfers.json");
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
    writeFileSync(path, "[]", { mode: 0o600 });
    chmodSync(path, 0);
    const unread = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(unread.ok).toBe(false);
    if (!unread.ok) expect(unread.words).toContain("api-key-transfers.json");
    expect(vaultFiles(home)).toEqual([]);
  });
});

describe("how far ahead a transfer may expire", () => {
  it("ten years ahead is refused and four minutes ahead is accepted", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const far = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, { expiry: NOW + 10 * 365 * DAY }));
    expect(far.ok).toBe(false);
    expect(vaultFiles(home)).toEqual([]);
    const soon = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, { expiry: NOW + 4 * 60 * 1000 }));
    expect(soon.ok, JSON.stringify(soon)).toBe(true);
  });
});

describe("Macs waiting to be trusted", () => {
  it("keeps at most 16 pending Macs and drops the oldest", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const macs = Array.from({ length: 17 }, () => makeMac());
    for (const mac of macs) {
      const refused = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
      expect(refused.ok).toBe(false);
    }
    const pending = book(home).pending;
    expect(Object.keys(pending)).toHaveLength(16);
    expect(pending[macs[0]!.fingerprint]).toBeUndefined();
    expect(pending[macs[16]!.fingerprint]).toBeTruthy();
    const forgotten = await mod.runKeys(["trust-mac", macs[0]!.fingerprint], { home, now: NOW });
    expect(forgotten.code).not.toBe(0);
    expect(forgotten.stderr).toMatch(/open the sheet/i);
  });

  it("introducing a waiting Mac again restarts its day", async () => {
    const home = fresh();
    const mod = await loadKeys();
    await nodeKey(mod, home);
    const mac = makeMac();
    const intro = introduceMac(mac, NODE);
    const first = await mod.transportKey({ home, now: NOW }, intro);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const path = join(agentPaths(home).stateDir, "macs.json");
    const stamp = (arrived: number) => {
      const stored = JSON.parse(readFileSync(path, "utf8")) as { pending: Record<string, { arrived?: number }> };
      const waiting = stored.pending[mac.fingerprint];
      if (!waiting) throw new Error("the pending Mac was not recorded");
      waiting.arrived = arrived;
      writeFileSync(path, JSON.stringify(stored), { mode: 0o600 });
    };
    stamp(Date.now() - 23 * 60 * 60 * 1000);
    const second = await mod.transportKey({ home, now: NOW }, intro);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    const restarted = book(home).pending[mac.fingerprint]?.arrived ?? 0;
    expect(Date.now() - restarted).toBeLessThan(60_000);
    stamp(restarted - 2 * 60 * 60 * 1000);
    const trusted = await mod.runKeys(["trust-mac", mac.fingerprint], { home, now: NOW });
    expect(trusted.code).toBe(0);
  });

  it("an unreadable or corrupt macs.json is refused and the trusted Macs stay", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const firstMac = makeMac();
    const secondMac = makeMac();
    await trust(mod, home, firstMac, node);
    await trust(mod, home, secondMac, node);
    const path = join(agentPaths(home).stateDir, "macs.json");
    const before = readFileSync(path);
    chmodSync(path, 0);
    const forgotten = await mod.runKeys(["forget-mac", firstMac.fingerprint], { home, now: NOW });
    expect(forgotten.code).not.toBe(0);
    expect(forgotten.stderr).toContain("macs.json");
    const introduced = await mod.transportKey({ home, now: NOW }, introduceMac(makeMac(), NODE));
    expect(introduced.ok).toBe(false);
    if (!introduced.ok) expect(introduced.words).toContain("macs.json");
    const accepted = await mod.acceptApiKey({ home, now: NOW }, seal(makeMac(), node));
    expect(accepted.ok).toBe(false);
    if (!accepted.ok) expect(accepted.words).toContain("macs.json");
    chmodSync(path, 0o600);
    expect(readFileSync(path).equals(before)).toBe(true);
    const kept = book(home).trusted;
    expect(kept[firstMac.fingerprint]).toBeTruthy();
    expect(kept[secondMac.fingerprint]).toBeTruthy();
    writeFileSync(path, "{", { mode: 0o600 });
    const corrupt = await mod.runKeys(["trust-mac", secondMac.fingerprint], { home, now: NOW });
    expect(corrupt.code).not.toBe(0);
    expect(corrupt.stderr).toContain("macs.json");
    expect(readFileSync(path, "utf8")).toBe("{");
  });

  it("forgets a pending Mac 24 hours after it arrived", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    const refused = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node));
    expect(refused.ok).toBe(false);
    const path = join(agentPaths(home).stateDir, "macs.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as { pending: Record<string, { arrived?: number }> };
    const waiting = stored.pending[mac.fingerprint];
    if (!waiting) throw new Error("the pending Mac was not recorded");
    waiting.arrived = Date.now() - DAY - 1;
    writeFileSync(path, JSON.stringify(stored), { mode: 0o600 });
    const late = await mod.runKeys(["trust-mac", mac.fingerprint], { home, now: NOW });
    expect(late.code).not.toBe(0);
    expect(late.stderr).toMatch(/open the sheet/i);
  });
});

describe("the transfer id the fleet approved", () => {
  it("refuses a clear id that is not the id inside the seal", async () => {
    const home = fresh();
    const mod = await loadKeys();
    writeNodeConfig(home);
    let h: Harness | undefined;
    stops.push(() => h?.close());
    h = opsHarness({ home, node: NODE, socket: join(home, "no-tmux.sock") });
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const transfer = seal(mac, node, { expiry: Date.now() + FIVE_MIN });
    const mismatch = await h.call("keys.accept", { id: "kt-not-this-transfer", ...transfer });
    expect(mismatch.ok, JSON.stringify(mismatch)).toBe(false);
    expect(vaultFiles(home)).toEqual([]);
    expect(keyRows(home)).toEqual([]);
    const matched = await h.call("keys.accept", { id: clearTransferId(transfer), ...transfer });
    expect(matched.ok, JSON.stringify(matched)).toBe(true);
    expect(keyRows(home)).toHaveLength(1);
  });
});

describe("a Mac's introduction", () => {
  it("keeps an untrusted Mac pending and answers macTrusted false, then true after trust-mac", async () => {
    const home = fresh();
    const mod = await loadKeys();
    writeNodeConfig(home);
    const mac = makeMac();
    const intro = introduceMac(mac, NODE);
    const first = await mod.transportKey({ home, now: NOW }, intro);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (first.ok) expect(first.macTrusted).toBe(false);
    expect(book(home).pending[mac.fingerprint]).toBeTruthy();
    const trusted = await mod.runKeys(["trust-mac", mac.fingerprint], { home, now: NOW });
    expect(trusted.code, trusted.stderr).toBe(0);
    const second = await mod.transportKey({ home, now: NOW }, intro);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    if (second.ok) expect(second.macTrusted).toBe(true);
  });

  it("refuses an introduction with a bad signature and keeps nothing pending", async () => {
    const home = fresh();
    const mod = await loadKeys();
    writeNodeConfig(home);
    const mac = makeMac();
    const intro = introduceMac(mac, NODE);
    const bad = { ...intro, p256Signature: Buffer.alloc(64, 9).toString("base64") };
    const refused = await mod.transportKey({ home, now: NOW }, bad);
    expect(refused.ok).toBe(false);
    expect(book(home).pending).toEqual({});
    expect(book(home).trusted).toEqual({});
  });
});

describe("a single key's name", () => {
  async function acceptSingle(key: string, home?: string): Promise<{ home: string }> {
    const root = home ?? fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, root);
    const mac = makeMac();
    await trust(mod, root, mac, node);
    const accepted = await mod.acceptApiKey({ home: root, now: NOW }, seal(mac, node, {
      provider: "openai", pool: "", key, termsRevision: vendor("openai").terms.revision,
    }));
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    return { home: root };
  }

  it("is the provider and the last four, which is what the overview shows", async () => {
    const { home } = await acceptSingle(OPENAI_KEY);
    expect(keyRows(home).map(row => row.name)).toEqual(["openai-2222"]);
    const accounts = await keyPoolAccounts(home);
    expect(accounts).toEqual([expect.objectContaining({ kind: "apiKey", provider: "OpenAI", name: "openai-2222", hint: "2222" })]);
  });

  it("adds a number when that name is already a connection", async () => {
    const home = fresh();
    const mod = await loadKeys();
    const node = await nodeKey(mod, home);
    const mac = makeMac();
    await trust(mod, home, mac, node);
    const termsRevision = vendor("openai").terms.revision;
    const first = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, {
      provider: "openai", pool: "", key: OPENAI_KEY, termsRevision,
    }));
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const second = await mod.acceptApiKey({ home, now: NOW }, seal(mac, node, {
      provider: "openai", pool: "", key: "sk-sample-1111cccc2222", termsRevision,
    }));
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(keyRows(home).map(row => row.name).sort()).toEqual(["openai-2222", "openai-2222-2"]);
  });

  it("uses the provider and a number when the last four do not fit the name rule", async () => {
    const { home } = await acceptSingle("sk-sample-0000AA!!");
    expect(keyRows(home).map(row => row.name)).toEqual(["openai-2"]);
    const accounts = await keyPoolAccounts(home);
    expect(accounts).toEqual([expect.objectContaining({ kind: "apiKey", provider: "OpenAI", name: "openai-2", hint: "AA!!" })]);
  });
});
