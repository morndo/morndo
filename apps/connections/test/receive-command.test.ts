// `morndo-keys receive` in this process: what it does with the bytes it is given, and what it answers when it cannot go on.
// receive.test.ts runs the real program.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parseVendorCatalog } from "@morndo/protocol";
import { afterEach, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { allBytes } from "../src/stdin-bytes.ts";

const VENDORS = new URL("../../../packages/protocol/catalog/vendors.json", import.meta.url);
const KEY = "sample-command-key-4444";
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function fresh() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "morndo-receive-command-")));
  homes.push(home);
  return { HOME: home, MORNDO_CONNECTIONS_HOME: join(home, "connections") };
}

function input(cap = 5): Buffer {
  const termsRevision = parseVendorCatalog(JSON.parse(readFileSync(VENDORS, "utf8")))?.find(row => row.id === "openai")?.terms.revision;
  return Buffer.from(`${JSON.stringify({ v: 1, provider: "openai", pool: "", termsRevision, termsBy: "owner-sample", cap })}\n${KEY}`);
}

async function receive(env: NodeJS.ProcessEnv, stdinBytes: Uint8Array, argv = ["receive"]) {
  const out: string[] = [];
  const code = await run(argv, env, { stdout: text => out.push(text), stderr: text => out.push(`stderr: ${text}`), stdinBytes });
  return { code, answer: JSON.parse(out.join("")) as unknown };
}

const wiped = (bytes: Uint8Array): boolean => bytes.every(byte => byte === 0);

it.each([
  ["a key it stores", 5, { ok: true, name: "openai-4444", lastFour: "4444" }],
  ["a key it refuses", 0, { ok: false, words: "The spending cap must be a positive amount." }],
])("receive wipes %s", async (_label, cap, answer) => {
  const bytes = input(cap);
  expect(await receive(fresh(), bytes)).toEqual({ code: 0, answer });
  expect(wiped(bytes)).toBe(true);
});

it("a store that cannot be opened is an answer, and the key is wiped", async () => {
  const env = fresh();
  writeFileSync(env.MORNDO_CONNECTIONS_HOME, "not a directory");
  const bytes = input();
  expect(await receive(env, bytes)).toEqual({ code: 0, answer: { ok: false, words: "The key could not be stored. Nothing was kept." } });
  expect(wiped(bytes)).toBe(true);
});

it.each([[["receive", "extra"]], [["receive", "--provider", "anthropic"]]])("receive takes nothing but its input: %j", async argv => {
  const env = fresh();
  const bytes = input();
  expect(await receive(env, bytes, argv)).toEqual({ code: 0, answer: { ok: false, words: "The transfer could not be read." } });
  expect(wiped(bytes)).toBe(true);
  expect(existsSync(env.MORNDO_CONNECTIONS_HOME)).toBe(false);
});

it("reading stdin joins its chunks and wipes them", async () => {
  const chunks = [Buffer.from("sample-"), Buffer.from("command-key")];
  const read = await allBytes(Readable.from(chunks));
  expect(read.toString("utf8")).toBe("sample-command-key");
  expect(chunks.map(wiped)).toEqual([true, true]);
});
