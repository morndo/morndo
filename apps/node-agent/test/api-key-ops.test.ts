// The fleet operations that carry a key to this node (ADR-0052). The executor is the request the fleet sends.
// A sealed transfer is built by the node slice's test sealer, the same bytes the module opens.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isKey, type KeyConnection } from "@morndo/domain";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../../connections/src/adapters/store-sqlite.ts";
import { acceptApiKey, runKeys } from "../src/keys/api-keys.ts";
import { agentPaths } from "../src/paths.ts";
import { groupedFingerprint, introduceMac, makeMac, sealTransfer, xwingPublic, type MacKeys, type SealedTransfer } from "./api-key-mac.ts";
import { captureLog, tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const KEY = "sample-key-text-marker";
const LAST_FOUR = "rker";
const NODE = "sample-node";
const POOL = "sample-pool";
const TERMS_BY = "owner-sample";
const CAP = 17.25;
const FIVE_MIN = 5 * 60 * 1000;
const POOLS = fileURLToPath(new URL("../../../packages/protocol/catalog/key-pools.json", import.meta.url));
const OVERRIDES = ["MORNDO_CONNECTIONS_HOME", "MORNDO_VAULT", "MORNDO_CATALOG", "MORNDO_NODE_LOG_LEVEL", "MORNDO_NODE_TEST_HOOKS"];

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
});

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

function writeNodeConfig(home: string): void {
  const paths = agentPaths(home);
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configFile, JSON.stringify({
    node: NODE, fleetUrl: "ws://127.0.0.1:8791/agent", fleetKey: "AA==",
    keyPath: paths.keyPath, dbPath: paths.dbPath, relayPort: 8787,
  }));
}

function world(): { home: string; h: Harness; lines: string[] } {
  const restore = clearOverrides();
  const { home, cleanup } = tempHome("morndo-key-ops-");
  let h: Harness | undefined;
  stops.push(() => { h?.close(); cleanup(); restore(); });
  writeNodeConfig(home);
  const captured = captureLog();
  h = opsHarness({ home, node: NODE, socket: join(home, "no-tmux.sock"), log: captured.log });
  return { home, h, lines: captured.lines };
}

function poolTerms(): string {
  const pools = JSON.parse(readFileSync(POOLS, "utf8")) as { vendor: string; termsRevision: string }[];
  const revision = pools.find(row => row.vendor === "anthropic")?.termsRevision;
  if (!revision) throw new Error("anthropic has a key pool in the catalog");
  return revision;
}

async function nodeKey(home: string): Promise<{ fingerprint: string; publicKey: Buffer }> {
  const printed = await runKeys(["fingerprint"], { home, now: Date.now() });
  expect(printed.code).toBe(0);
  const seed = readFileSync(join(agentPaths(home).stateDir, "xwing.key"));
  try {
    const publicKey = xwingPublic(seed);
    return { fingerprint: groupedFingerprint(publicKey), publicKey };
  } finally {
    seed.fill(0);
  }
}

function seal(mac: MacKeys, node: { fingerprint: string; publicKey: Buffer }): SealedTransfer {
  return sealTransfer({
    nodePublic: node.publicKey, mac, transferId: randomBytes(16),
    nodeId: NODE, provider: "anthropic", pool: POOL,
    nodeFingerprint: node.fingerprint, expiry: Date.now() + FIVE_MIN, key: KEY,
    termsRevision: poolTerms(), termsBy: TERMS_BY, ownAccount: true, cap: CAP,
  });
}

function clearTransferId(transfer: SealedTransfer): string {
  const context = Buffer.from(transfer.context, "base64");
  const prefix = Buffer.from("morndo-api-key/v1\0", "utf8");
  return `kt-${context.subarray(prefix.length, prefix.length + 16).toString("hex")}`;
}

function connectionsDb(home: string): string {
  return join(home, ".config", "morndo-connections", "connections.db");
}

function keyRows(home: string): KeyConnection[] {
  const db = connectionsDb(home);
  if (!existsSync(db)) return [];
  const store = new SqliteStore(db);
  try { return store.load().directory.connections.filter(isKey); }
  finally { store.close(); }
}

function vaultFiles(home: string): string[] {
  const vault = join(home, ".config", "morndo-connections", "vault");
  if (!existsSync(vault)) return [];
  return readdirSync(vault).filter(name => name.endsWith(".age"));
}

function logged(lines: string[], transfer: SealedTransfer): void {
  const text = lines.join("\n");
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(transfer.ciphertext);
  expect(text).not.toContain(transfer.enc);
  expect(text).not.toContain(transfer.context);
}

describe("key operations on the node", () => {
  it("a node answers its key-transport key and fingerprint through the fleet operation", async () => {
    const { home, h } = world();
    const mac = makeMac();
    const reply = await h.call("keys.transport", introduceMac(mac, NODE));
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    if (!reply.ok) return;
    const seed = readFileSync(join(agentPaths(home).stateDir, "xwing.key"));
    try {
      const publicKey = xwingPublic(seed);
      expect(reply.result).toEqual({
        publicKey: publicKey.toString("base64"),
        fingerprint: groupedFingerprint(publicKey),
        macTrusted: false,
      });
    } finally {
      seed.fill(0);
    }
  });

  it("a sealed transfer from a trusted Mac, sent through the fleet operation, is stored and answered with the last four", async () => {
    const { home, h, lines } = world();
    const node = await nodeKey(home);
    const mac = makeMac();
    const pending = await acceptApiKey({ home, now: Date.now() }, seal(mac, node));
    expect(pending.ok).toBe(false);
    const trusted = await runKeys(["trust-mac", mac.fingerprint], { home, now: Date.now() });
    expect(trusted.code).toBe(0);
    const transfer = seal(mac, node);
    const reply = await h.call("keys.accept", { id: clearTransferId(transfer), ...transfer });
    expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true, result: { lastFour: LAST_FOUR } });
    expect(JSON.stringify(reply)).not.toContain(KEY);
    expect(vaultFiles(home)).toHaveLength(1);
    const vault = readFileSync(join(home, ".config", "morndo-connections", "vault", vaultFiles(home)[0] ?? ""));
    expect(vault.includes(Buffer.from(KEY))).toBe(false);
    const rows = keyRows(home);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.vendor).toBe("anthropic");
    logged(lines, transfer);
  });

  it("a refused transfer comes back through the operation with the module's own words", async () => {
    const { home, h, lines } = world();
    const node = await nodeKey(home);
    const mac = makeMac();
    const transfer = seal(mac, node);
    const reply = await h.call("keys.accept", { id: "kt-refused", ...transfer });
    const words = `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${mac.fingerprint}`;
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "rejected", executed: "no", message: words },
    });
    expect(JSON.stringify(reply)).not.toContain(KEY);
    expect(vaultFiles(home)).toEqual([]);
    expect(keyRows(home)).toEqual([]);
    logged(lines, transfer);
  });
});
