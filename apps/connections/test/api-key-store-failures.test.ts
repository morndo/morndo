// Moved from apps/node-agent/test/api-keys-fix.test.ts (node-key-store-boundary): these make the store fail by
// swapping a prototype in the same process, which a child process cannot see. The checks are unchanged.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addSubscription, isKey, placeNew, type Actor } from "@morndo/domain";
import { afterEach, expect, it, vi } from "vitest";
import { keyPoolAccounts } from "../../node-agent/src/signin/key-pool-accounts.ts";
import { SqliteKeyPoolStore } from "../src/adapters/key-pool-store-sqlite.ts";
import { SqliteStore } from "../src/adapters/store-sqlite.ts";
import { openHome } from "../src/compose.ts";

const SAMPLE_KEY = "sk-sample-0000aaaa1111";
const POOL = "sample-pool";
const TERMS_BY = "owner-sample";
const CAP = 17.25;
const NOW = 1_767_000_000_000;
const ACTOR: Actor = { kind: "principal", command: "local" };
const VENDORS = fileURLToPath(new URL("../../../packages/protocol/catalog/vendors.json", import.meta.url));
const POOLS = fileURLToPath(new URL("../../../packages/protocol/catalog/key-pools.json", import.meta.url));
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "morndo-key-store-")));
  roots.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("MORNDO_CONNECTIONS_HOME", connectionsDir(home));
  vi.stubEnv("MORNDO_VAULT", undefined);
  vi.stubEnv("MORNDO_CATALOG", undefined);
  return home;
}

function vendor(id: string): { runtime: string; isolation: "none" | "rules" | "os" } {
  const vendors = JSON.parse(readFileSync(VENDORS, "utf8")) as { id: string; isolation: string; runtimes: { runtime: string }[] }[];
  const row = vendors.find(item => item.id === id);
  const runtime = row?.runtimes[0]?.runtime;
  if (!row || !runtime) throw new Error(`no vendor ${id}`);
  if (row.isolation !== "none" && row.isolation !== "rules" && row.isolation !== "os") throw new Error(`isolation ${row.isolation}`);
  return { runtime, isolation: row.isolation };
}

function poolRevision(id: string): string {
  const pools = JSON.parse(readFileSync(POOLS, "utf8")) as { vendor: string; termsRevision: string }[];
  const revision = pools.find(row => row.vendor === id)?.termsRevision;
  if (!revision) throw new Error(`${id} has a key pool in the catalog`);
  return revision;
}

function connectionsDir(home: string): string {
  return join(home, ".config", "morndo-connections");
}

function dbPath(home: string): string {
  return join(connectionsDir(home), "connections.db");
}

function keyRows(home: string) {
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

// The program's own use case, the same call `receive` makes, in this process so a prototype swap reaches it.
async function receiveKey(home: string) {
  const opened = openHome({ HOME: home, MORNDO_CONNECTIONS_HOME: connectionsDir(home) });
  try {
    return await opened.receiveApiKey({
      provider: "anthropic", pool: POOL, termsRevision: poolRevision("anthropic"), termsBy: TERMS_BY, cap: CAP,
    }, Buffer.from(SAMPLE_KEY));
  } finally { opened.close(); }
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

it("a database error while the key is stored leaves no vault file and says nothing was kept", async () => {
  const home = fresh();
  const restore = replaceSave(SqliteStore.prototype, () => {
    throw new Error("database is locked");
  });
  try {
    const failed = await receiveKey(home);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.words).toBe("The key could not be stored. Nothing was kept.");
    expect(vaultFiles(home)).toEqual([]);
  } finally { restore(); }
});

it("undoing a failed pool save keeps a change made meanwhile and drops only the new key", async () => {
  const home = fresh();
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
    const failed = await receiveKey(home);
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
  const restoreDirectory = failSaveAfter(SqliteStore.prototype, 1);
  const restorePool = replaceSave(SqliteKeyPoolStore.prototype, () => false);
  try {
    const failed = await receiveKey(home);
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
