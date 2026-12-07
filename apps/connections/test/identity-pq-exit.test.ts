// A loose hybrid identity is a file refusal. `morndo-keys models` opens the key, and cli.ts maps that
// refusal to exit 70. The holder is supplied here because this machine has no /proc.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/adapters/processes.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/processes.ts")>();
  const holder = { node: "sample-node", pid: process.pid, startedAt: 1, bootId: "sample-boot", lane: null };
  return {
    ...actual,
    selfHolder: () => holder,
    selfId: () => ({ pid: process.pid, startedAt: 1, bootId: "sample-boot" }),
  };
});

import { isKey } from "@morndo/domain";
import { NodeKeys, ONLY_EXISTING_KEYS } from "../src/adapters/node-keys.ts";
import { SecretMaterial } from "../src/adapters/secret-material.ts";
import { SqliteStore } from "../src/adapters/store-sqlite.ts";
import { AgeVault } from "../src/adapters/vault-age.ts";
import { run } from "../src/cli.ts";

const KEY = "sk-ant-synthetic-test-key-0001";
const catalog = join(import.meta.dirname, "../../../packages/protocol/catalog/vendors.json");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function home(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "morndo-pq-exit-"));
  dirs.push(dir);
  const env: NodeJS.ProcessEnv = { ...process.env, MORNDO_CONNECTIONS_HOME: dir, MORNDO_CATALOG: catalog, PWD: dir };
  delete env.MORNDO_VAULT;
  return { dir, env };
}

async function cli(args: string[], env: NodeJS.ProcessEnv, stdin = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await run(args, env, { stdin, stdout: text => { stdout += text; }, stderr: text => { stderr += text; } });
  return { code, stdout, stderr };
}

describe("a loose identity-pq", () => {
  it("makes models exit 70", async () => {
    const { env, dir } = home();
    const added = await cli(["add", "credit", "--vendor", "anthropic", "--runtime", "claude", "--billing", "metered", "--budget", "10"], env, KEY);
    expect(added.code, added.stderr).toBe(0);
    expect((await cli(["ack", "credit", "--by", "owner"], env)).code).toBe(0);
    const store = new SqliteStore(join(dir, "connections.db"));
    let ref = "";
    try {
      const key = store.load().directory.connections.find(isKey);
      if (!key) throw new Error("no key");
      ref = key.ref;
    } finally { store.close(); }
    const vault = new AgeVault(join(dir, "vault"), join(dir, "identity"), new NodeKeys(dir, ONLY_EXISTING_KEYS));
    await vault.sealHybrid(ref, new SecretMaterial(new TextEncoder().encode(KEY)));
    chmodSync(join(dir, "identity-pq"), 0o644);
    const models = await cli(["models", "credit"], env);
    expect(models.code, models.stderr).toBe(70);
  });
});
