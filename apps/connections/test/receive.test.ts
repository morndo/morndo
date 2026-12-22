import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addSubscription, isKey, placeNew, type Actor } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { keyPoolAccounts } from "../../node-agent/src/signin/key-pool-accounts.ts";
import { SqliteKeyPoolStore } from "../src/adapters/key-pool-store-sqlite.ts";
import { SqliteStore } from "../src/adapters/store-sqlite.ts";
import { openHome, type Opened } from "../src/compose.ts";

const PROGRAM = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const CATALOG = new URL("../../../packages/protocol/catalog/", import.meta.url);
const KEY = "sample-received-key-1111";
const OPENAI_KEY = "sample-received-key-2222";
const POOL = "sample-pool";
const NOW = 1_767_000_000_000;
const ACTOR: Actor = { kind: "principal", command: "local" };
const UNREADABLE = { ok: false, words: "The transfer could not be read." };
const NOTHING_KEPT = "The key could not be stored. Nothing was kept.";
const homes: string[] = [];
const children = new Map<ChildProcessWithoutNullStreams, Promise<void>>();

afterEach(async () => {
  for (const [child, closed] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fresh() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "morndo-receive-")));
  homes.push(home);
  return { HOME: home, MORNDO_CONNECTIONS_HOME: join(home, ".config", "morndo-connections") };
}

function vendor(id: string) {
  const preset = parseVendorCatalog(JSON.parse(readFileSync(new URL("vendors.json", CATALOG), "utf8")))
    ?.find(row => row.id === id);
  const runtime = preset?.runtimes[0]?.runtime;
  if (!preset || !runtime) throw new Error(`no vendor ${id}`);
  return { ...preset, runtime };
}

function details(provider = "anthropic", pool = POOL) {
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(new URL("key-pools.json", CATALOG), "utf8")));
  if (!pools) throw new Error("the key-pool catalog could not be read");
  return {
    provider, pool, termsBy: "owner-sample", cap: 17.25,
    termsRevision: pools.find(row => row.vendor === provider)?.termsRevision ?? vendor(provider).terms.revision,
  };
}

function headerLine(fields: ReturnType<typeof details>): string {
  return JSON.stringify({ v: 1, ...fields });
}

function receive(home: Opened, fields = details(), key = KEY) {
  return home.receiveApiKey(fields, Buffer.from(key));
}

function vaultFiles(home: Pick<Opened, "vaultDir">): string[] {
  return existsSync(home.vaultDir) ? readdirSync(home.vaultDir).filter(name => name.endsWith(".age")) : [];
}

function keyRows(home: Opened) {
  return home.store.load().directory.connections.filter(isKey);
}

function addLogin(store: SqliteStore, name: string, provider: string): void {
  const preset = vendor(provider);
  const isolation = preset.isolation ?? "none";
  const loaded = store.load();
  const added = addSubscription(loaded.directory, {
    name, vendor: provider, runtime: preset.runtime, isolation, floor: isolation, configDir: null,
  }, ACTOR, NOW);
  if (!added.ok) throw new Error(added.error.problem);
  if (!store.save(added.value, placeNew(loaded.policy, name, NOW), loaded.version)) throw new Error("directory was not saved");
}

type ProgramRun = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

async function runReceive(
  env: ReturnType<typeof fresh>, header: string, key: string, inspect?: (pid: number) => void,
): Promise<ProgramRun> {
  const child = spawn(process.execPath, [PROGRAM, "receive"], { env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  let ioError: Error | undefined;
  child.on("error", error => { ioError = error; });
  child.stdin.on("error", error => { ioError = error; });
  const result = new Promise<ProgramRun>(resolve => {
    child.once("close", (code, signal) => {
      children.delete(child);
      resolve({ code, signal, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
  children.set(child, result.then(() => undefined));
  try {
    child.stdin.write(Buffer.from(`${header}\n`));
    child.stdin.write(Buffer.from(key));
    // Keep stdin open during the sample so ps or procfs sees the actual receiver.
    if (inspect) {
      if (child.pid === undefined) throw new Error("the receive child did not start");
      inspect(child.pid);
    }
  } finally { child.stdin.end(); }
  const run = await result;
  if (ioError) throw ioError;
  return run;
}

function inspectProcess(pid: number, env: ReturnType<typeof fresh>): void {
  const sample = () => process.platform === "darwin"
    ? execFileSync("ps", ["-ww", "-E", "-p", String(pid), "-o", "command="], { encoding: "utf8" })
    : readFileSync(`/proc/${pid}/cmdline`, "utf8") + "\0" + readFileSync(`/proc/${pid}/environ`, "utf8");
  const argv = PROGRAM + (process.platform === "darwin" ? " " : "\0") + "receive";
  const home = `MORNDO_CONNECTIONS_HOME=${env.MORNDO_CONNECTIONS_HOME}`;
  // Both sentinels must be visible for the process sample to cover argv and environment. Linux shows both empty for a few
  // milliseconds after spawn returns (about 1 start in 100, 2026-12-22), so an early sample is taken again.
  let observed = sample();
  for (const end = performance.now() + 5000; !(observed.includes(argv) && observed.includes(home)) && performance.now() < end;) observed = sample();
  expect(observed.includes(argv), "the sample must show the program's arguments").toBe(true);
  expect(observed.includes(home), "the sample must show the program's environment").toBe(true);
  expect(observed.includes(KEY), "the operating system showed the key in argv or the environment").toBe(false);
}

function answer(run: ProgramRun): unknown {
  expect({ code: run.code, signal: run.signal, stderr: run.stderr }, "receive must answer on stdout with exit 0")
    .toEqual({ code: 0, signal: null, stderr: "" });
  const [line, end, ...extra] = run.stdout.split("\n");
  expect([end, ...extra], "receive must write one newline-terminated answer").toEqual([""]);
  return JSON.parse(line ?? "");
}

function filesWithKey(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(Buffer.from(KEY)))
    .map(entry => entry.name);
}

it("receive stores a key sent on stdin and answers its name and last four", async () => {
  const env = fresh();
  const fields = details("openai", "");
  const run = await runReceive(env, headerLine(fields), OPENAI_KEY);
  expect(answer(run)).toEqual({ ok: true, name: "openai-2222", lastFour: "2222" });
  const home = openHome(env);
  try {
    const keys = keyRows(home);
    expect(keys.map(row => row.name)).toEqual(["openai-2222"]);
    expect(await home.open(keys[0]!.ref)).toBe(OPENAI_KEY);
  } finally { home.close(); }
});

it("receive never puts the key in its arguments, environment, output, errors or log", async () => {
  const env = fresh();
  const fields = details();
  const accepted = await runReceive(env, headerLine(fields), KEY, pid => inspectProcess(pid, env));
  const refused = await runReceive(env, headerLine({ ...fields, cap: 0 }), KEY, pid => inspectProcess(pid, env));
  for (const run of [accepted, refused]) {
    expect(run.stdout).not.toContain(KEY);
    expect(run.stderr).not.toContain(KEY);
  }
  expect(filesWithKey(env.HOME)).toEqual([]);
  expect(answer(accepted)).toEqual({ ok: true, name: expect.any(String), lastFour: "1111" });
  expect(answer(refused)).toEqual({ ok: false, words: "The spending cap must be a positive amount." });
});

it("receive refuses a header it cannot read, an empty key and a key with a newline, and stores nothing", async () => {
  const header = headerLine(details());
  for (const [label, line, key] of [
    ["unreadable header", "{", KEY],
    ["empty key", header, ""],
    ["newline in key", header, `sample-part\n${KEY}`],
  ] as const) {
    const env = fresh();
    const run = await runReceive(env, line, key);
    const home = openHome(env);
    try {
      expect(keyRows(home), label).toEqual([]);
      expect(home.store.load().directory.events, label).toEqual([]);
      expect(home.keypools.list(), label).toEqual([]);
      expect(vaultFiles(home), label).toEqual([]);
    } finally { home.close(); }
    // Check every malformed request even when the receive command is absent.
    expect.soft({ code: run.code, signal: run.signal, stderr: run.stderr }, label)
      .toEqual({ code: 0, signal: null, stderr: "" });
    if (run.code === 0) expect.soft(answer(run), label).toEqual(UNREADABLE);
  }
});

it("receive refuses the same key twice, another terms revision and a pool name a login has, with today's words", async () => {
  const duplicate = openHome(fresh());
  try {
    const first = await receive(duplicate);
    expect(first.ok).toBe(true);
    expect(await receive(duplicate)).toEqual({
      ok: false, words: `This key is already on this node (…${KEY.slice(-4)}). Nothing was changed.`,
    });
    expect(keyRows(duplicate)).toHaveLength(1);
    expect(vaultFiles(duplicate)).toHaveLength(1);
  } finally { duplicate.close(); }

  const revision = openHome(fresh());
  try {
    expect(await receive(revision, { ...details(), termsRevision: "not-the-catalog" })).toEqual({
      ok: false, words: "The terms changed. Open the sheet on the Mac again.",
    });
    expect(keyRows(revision)).toEqual([]);
    expect(vaultFiles(revision)).toEqual([]);
  } finally { revision.close(); }

  const login = openHome(fresh());
  try {
    addLogin(login.store, POOL, "anthropic");
    expect(await receive(login)).toEqual({
      ok: false, words: "That name is already a connection on this node. Nothing was stored.",
    });
    expect(keyRows(login)).toEqual([]);
    expect(vaultFiles(login)).toEqual([]);
  } finally { login.close(); }
});

it("a pool that cannot be saved leaves no key row, no events and no sealed file", async () => {
  const empty = openHome(fresh());
  const poolSave = vi.spyOn(SqliteKeyPoolStore.prototype, "save").mockReturnValue(false);
  try {
    expect(await receive(empty)).toEqual({ ok: false, words: NOTHING_KEPT });
    expect(poolSave).toHaveBeenCalled();
    expect(keyRows(empty)).toEqual([]);
    expect(empty.store.load().directory.events).toEqual([]);
    expect(vaultFiles(empty)).toEqual([]);
  } finally {
    poolSave.mockRestore();
    empty.close();
  }

  const home = openHome(fresh());
  const concurrentSave = vi.spyOn(SqliteKeyPoolStore.prototype, "save").mockImplementation(() => {
    const store = new SqliteStore(home.db);
    try { addLogin(store, "side-door", "openai"); }
    finally { store.close(); }
    throw new Error("pool save failed");
  });
  try {
    expect(await receive(home)).toEqual({ ok: false, words: NOTHING_KEPT });
    expect(concurrentSave).toHaveBeenCalled();
    const loaded = home.store.load();
    expect(loaded.directory.connections.map(connection => connection.name)).toEqual(["side-door"]);
    expect(loaded.policy.priority.order).toContain("side-door");
    const names = new Set(loaded.directory.connections.map(connection => connection.name));
    expect(loaded.directory.events.filter(event => !names.has(event.name))).toEqual([]);
    expect(loaded.directory.events.some(event => event.name === "side-door")).toBe(true);
    expect(keyRows(home)).toEqual([]);
    expect(vaultFiles(home)).toEqual([]);
  } finally {
    concurrentSave.mockRestore();
    home.close();
  }
});

it("an undo that fails keeps the row and its file, and says the key is not in the pool", async () => {
  const env = fresh();
  const home = openHome(env);
  const original = Object.getOwnPropertyDescriptor(SqliteStore.prototype, "save")?.value as SqliteStore["save"];
  const directorySave = vi.spyOn(SqliteStore.prototype, "save").mockImplementation(function (this: SqliteStore, ...args) {
    if (directorySave.mock.calls.length > 1) throw new Error("database is locked");
    return original.apply(this, args);
  });
  const poolSave = vi.spyOn(SqliteKeyPoolStore.prototype, "save").mockReturnValue(false);
  try {
    const failed = await receive(home);
    expect(failed.ok).toBe(false);
    expect(poolSave).toHaveBeenCalled();
    expect(directorySave.mock.calls.length).toBeGreaterThan(1);
    const rows = keyRows(home);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("on");
    expect(vaultFiles(home)).toHaveLength(1);
    expect(home.keypools.list()).toEqual([]);
    if (!failed.ok) {
      expect(failed.words).toContain(rows[0]?.name ?? "");
      expect(failed.words).toContain("on this node");
      expect(failed.words).toContain("not in the pool");
      expect(failed.words).not.toContain("Nothing was kept");
      expect(failed.words).not.toContain("could not be opened");
    }
    expect(await home.open(rows[0]!.ref)).toBe(KEY);
    vi.stubEnv("MORNDO_CONNECTIONS_HOME", env.MORNDO_CONNECTIONS_HOME);
    vi.stubEnv("MORNDO_VAULT", undefined);
    vi.stubEnv("MORNDO_CATALOG", undefined);
    const accounts = await keyPoolAccounts(env.HOME);
    expect(accounts).toEqual([expect.objectContaining({ kind: "apiKey", provider: "Anthropic", hint: "1111" })]);
  } finally { home.close(); }
});

it("a single key is named after its provider and last four", async () => {
  const env = fresh();
  const home = openHome(env);
  try {
    expect(await receive(home, details("openai", ""), OPENAI_KEY)).toEqual({
      ok: true, name: "openai-2222", lastFour: "2222",
    });
    expect(keyRows(home).map(row => row.name)).toEqual(["openai-2222"]);
    vi.stubEnv("MORNDO_CONNECTIONS_HOME", env.MORNDO_CONNECTIONS_HOME);
    vi.stubEnv("MORNDO_VAULT", undefined);
    vi.stubEnv("MORNDO_CATALOG", undefined);
    const accounts = await keyPoolAccounts(env.HOME);
    expect(accounts).toEqual([expect.objectContaining({ kind: "apiKey", provider: "OpenAI", name: "openai-2222", hint: "2222" })]);
  } finally { home.close(); }
});
