// The connections app's own rules for a key it is handed (application/receive-api-key.ts): the ones its `add` command has.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isKey, type Actor } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import { afterEach, expect, it } from "vitest";
import { openHome, type Opened } from "../src/compose.ts";

const CATALOG = new URL("../../../packages/protocol/catalog/", import.meta.url);
const ACTOR: Actor = { kind: "principal", command: "local" };
const homes: string[] = [];

afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morndo-key-rules-")));
  homes.push(dir);
  return dir;
}

function open(catalog?: string): Opened {
  const home = scratch();
  return openHome({
    HOME: home, MORNDO_CONNECTIONS_HOME: join(home, ".config", "morndo-connections"), ...(catalog ? { MORNDO_CATALOG: catalog } : {}),
  });
}

function fields(provider: string, pool: string) {
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(new URL("vendors.json", CATALOG), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(new URL("key-pools.json", CATALOG), "utf8")));
  const termsRevision = pools?.find(row => row.vendor === provider)?.termsRevision
    ?? vendors?.find(row => row.id === provider)?.terms.revision;
  if (!termsRevision) throw new Error(`no vendor ${provider}`);
  return { provider, pool, termsRevision, termsBy: "owner-sample", cap: 17.25 };
}

function expectNothingStored(home: Opened): void {
  expect(home.store.load().directory).toMatchObject({ connections: [], events: [] });
  expect(existsSync(home.vaultDir) ? readdirSync(home.vaultDir).filter(name => name.endsWith(".age")) : []).toEqual([]);
}

const keyNames = (home: Opened): string[] => home.store.load().directory.connections.filter(isKey).map(row => row.name);

// cursor-cloud is a key the engine layer keeps; claude is a subscription. Stored here, either would be listed as ready,
// and every start would refuse it.
it.each([["cursor-cloud", "Cursor Cloud"], ["claude", "Claude"]])("a key of %s is refused and nothing is stored", async (provider, label) => {
  const home = open();
  try {
    const answer = await home.receiveApiKey(fields(provider, ""), Buffer.from("sample-unkept-key-3333"));
    expect(answer).toEqual({ ok: false, words: expect.stringMatching(/^Morndo does not keep keys for .+\. Nothing was stored\.$/) });
    expect(answer.ok ? "" : answer.words).toContain(label);
    expectNothingStored(home);
  } finally { home.close(); }
});

// Cursor is signed in through a browser. A key of ours would run on that login, also if the catalog listed the provider as one
// whose keys Morndo keeps.
it("a key that would run on a browser login is refused, and nothing is stored", async () => {
  const dir = scratch();
  cpSync(fileURLToPath(CATALOG), dir, { recursive: true });
  const vendors = JSON.parse(readFileSync(join(dir, "vendors.json"), "utf8")) as { id: string; label: string; custody: string }[];
  const cloud = vendors.find(row => row.id === "cursor-cloud");
  if (!cloud) throw new Error("cursor-cloud is in the catalog");
  writeFileSync(join(dir, "vendors.json"), JSON.stringify([...vendors, { ...cloud, id: "sample-kept", label: "Sample Kept", custody: "morndo" }]));
  const home = open(join(dir, "vendors.json"));
  try {
    expect(await home.receiveApiKey({ ...fields("cursor-cloud", ""), provider: "sample-kept" }, Buffer.from("sample-unkept-key-3333"))).toEqual({
      ok: false, words: "Morndo does not keep keys for Sample Kept. Nothing was stored.",
    });
    expectNothingStored(home);
  } finally { home.close(); }
});

it.each([
  ["three bytes", "abc"],
  ["a newline in it", "sample-key\n-1234"],
  ["a space among its last four", "sample-key-12 4"],
  ["letters no header can carry at its end", "sample-key-1ü4"],
])("text with %s is not a key, and nothing is stored", async (_label, text) => {
  const home = open();
  try {
    expect(await home.receiveApiKey(fields("openai", ""), Buffer.from(text))).toEqual({ ok: false, words: "The transfer could not be read." });
    expectNothingStored(home);
  } finally { home.close(); }
});

// A lane names a pool or a connection by the same word, so `add` never gives a connection a pool's name.
it.each([false, true])("a single key does not take the name of a pool (deleted: %s)", async deleted => {
  const home = open();
  try {
    expect(await home.receiveApiKey(fields("anthropic", "openai-2222"), Buffer.from("sample-pool-key-1111"))).toMatchObject({ ok: true });
    if (deleted) {
      for (const member of keyNames(home)) expect(home.keypools.leave("openai-2222", member, ACTOR).ok).toBe(true);
      expect(home.keypools.delete("openai-2222", ACTOR).ok).toBe(true);
    }
    expect(await home.receiveApiKey(fields("openai", ""), Buffer.from("sample-single-key-2222"))).toEqual({
      ok: true, name: "openai-2222-2", lastFour: "2222",
    });
  } finally { home.close(); }
});
