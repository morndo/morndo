// The connections app's own rules for a key it is handed (application/receive-api-key.ts): the ones its `add` command has.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKey } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import { afterEach, expect, it } from "vitest";
import { openHome, type Opened } from "../src/compose.ts";

const CATALOG = new URL("../../../packages/protocol/catalog/", import.meta.url);
const homes: string[] = [];

afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function open(): Opened {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "morndo-key-rules-")));
  homes.push(home);
  return openHome({ HOME: home, MORNDO_CONNECTIONS_HOME: join(home, ".config", "morndo-connections") });
}

function fields(provider: string, pool: string) {
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(new URL("vendors.json", CATALOG), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(new URL("key-pools.json", CATALOG), "utf8")));
  const termsRevision = pools?.find(row => row.vendor === provider)?.termsRevision
    ?? vendors?.find(row => row.id === provider)?.terms.revision;
  if (!termsRevision) throw new Error(`no vendor ${provider}`);
  return { provider, pool, termsRevision, termsBy: "owner-sample", cap: 17.25 };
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
    expect(keyNames(home)).toEqual([]);
    expect(home.store.load().directory.events).toEqual([]);
    expect(existsSync(home.vaultDir) ? readdirSync(home.vaultDir).filter(name => name.endsWith(".age")) : []).toEqual([]);
  } finally { home.close(); }
});

// A lane names a pool or a connection by the same word, so `add` never gives a connection a pool's name.
it("a single key does not take the name of a pool", async () => {
  const home = open();
  try {
    expect(await home.receiveApiKey(fields("anthropic", "openai-2222"), Buffer.from("sample-pool-key-1111"))).toMatchObject({ ok: true });
    expect(await home.receiveApiKey(fields("openai", ""), Buffer.from("sample-single-key-2222"))).toEqual({
      ok: true, name: "openai-2222-2", lastFour: "2222",
    });
  } finally { home.close(); }
});
