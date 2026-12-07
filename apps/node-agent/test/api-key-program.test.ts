import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isKey } from "@morndo/domain";
import { parseKeyPoolCatalog } from "@morndo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { openHome } from "../../connections/src/compose.ts";
import { acceptApiKey, runKeys, transportKey } from "../src/keys/api-keys.ts";
import { keysOps } from "../src/ops/keys-ops.ts";
import { agentPaths } from "../src/paths.ts";
import { introduceMac, makeMac, sealTransfer } from "./api-key-mac.ts";
import { tempHome } from "./helpers.ts";

const KEY = "sample-key-program-1111";
const NODE = "sample-node";
const POOL = "sample-pool";
const NOW = 1_767_000_000_000;
const EXPIRY = NOW + 5 * 60 * 1000;
const PROGRAM = fileURLToPath(new URL("../../connections/src/main.ts", import.meta.url));
const CATALOG = new URL("../../../packages/protocol/catalog/key-pools.json", import.meta.url);
const RECEIVED = { ok: true, name: "sample-key", lastFour: "1111" };
const ACCEPTED = { ok: true, lastFour: "1111" };
const UNCERTAIN = "This node could not confirm the key was stored. Check its accounts before sending it again.";
const NOTHING_KEPT = "The key could not be stored. Nothing was kept.";

type SpawnConnections = (
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
) => ChildProcessWithoutNullStreams;

const homes: (() => void)[] = [];
const children = new Map<ChildProcessWithoutNullStreams, Promise<void>>();

afterEach(async () => {
  for (const [child, closed] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  for (const cleanup of homes.splice(0)) cleanup();
  vi.unstubAllEnvs();
});

function start(...[file, args, options]: Parameters<SpawnConnections>): ChildProcessWithoutNullStreams {
  const child = spawn(file, args, options);
  children.set(child, new Promise(resolve => {
    child.once("close", () => { children.delete(child); resolve(); });
  }));
  return child;
}

async function sample() {
  const { home, cleanup } = tempHome("morndo-key-program-");
  homes.push(cleanup);
  const env = { HOME: home, MORNDO_CONNECTIONS_HOME: join(home, ".config", "morndo-connections") };
  vi.stubEnv("HOME", home);
  vi.stubEnv("MORNDO_CONNECTIONS_HOME", env.MORNDO_CONNECTIONS_HOME);
  vi.stubEnv("MORNDO_VAULT", undefined);
  vi.stubEnv("MORNDO_CATALOG", undefined);
  const paths = agentPaths(home);
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(paths.configFile, JSON.stringify({
    node: NODE, fleetUrl: "wss://sample-fleet.invalid/agent", fleetKey: "AA==",
    keyPath: paths.keyPath, dbPath: paths.dbPath, relayPort: 8787,
  }));
  const io = { home, now: NOW };
  expect((await runKeys(["fingerprint"], io)).code).toBe(0);
  const mac = makeMac();
  const reply = await transportKey(io, introduceMac(mac, NODE));
  if (!reply.ok) throw new Error(reply.words);
  expect(reply.macTrusted).toBe(false);
  expect((await runKeys(["trust-mac", mac.fingerprint], io)).code).toBe(0);

  const termsRevision = parseKeyPoolCatalog(JSON.parse(readFileSync(CATALOG, "utf8")))
    ?.find(row => row.vendor === "anthropic")?.termsRevision;
  if (!termsRevision) throw new Error("anthropic has a key pool in the catalog");
  const details = { provider: "anthropic", pool: POOL, termsRevision, termsBy: "owner-sample", cap: 17.25 };
  const id = randomBytes(16);
  const transfer = sealTransfer({
    ...details, nodePublic: Buffer.from(reply.publicKey, "base64"), mac, transferId: id,
    nodeId: NODE, nodeFingerprint: reply.fingerprint, expiry: EXPIRY, key: KEY, ownAccount: true,
  });
  return { env, io, details, transfer, id: id.toString("hex"), replay: join(paths.stateDir, "api-key-transfers.json") };
}

function fakeProgram(home: string, script: string): string {
  const path = join(home, "sample-receiver.mjs");
  writeFileSync(path, script);
  return path;
}

function swapProgram(path: string): SpawnConnections {
  return (file, args, options) => start(file, [path, ...args.slice(1)], options);
}

it("the node stores a transfer through the connections program, and the connections service opens the key", async () => {
  const { io, env, transfer } = await sample();
  const spawnConnections = vi.fn(start);
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual(ACCEPTED);
  const service = openHome(env);
  try {
    const keys = service.store.load().directory.connections.filter(isKey);
    expect(keys).toHaveLength(1);
    expect(await service.open(keys[0]!.ref)).toBe(KEY);
  } finally { service.close(); }
  expect(spawnConnections, "KeysIo.spawnConnections should start the real receive program").toHaveBeenCalledExactlyOnceWith(
    process.execPath, [PROGRAM, "receive"], expect.any(Object),
  );
  expect(spawnConnections.mock.calls[0]?.[2].shell ?? false).toBe(false);
});

it("the key is not in the program's arguments or environment", async () => {
  const { io, transfer, details } = await sample();
  const report = join(io.home, "sample-program-report.json");
  const program = fakeProgram(io.home, `
    import { writeFileSync } from "node:fs";
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = Buffer.concat(chunks);
    const end = input.indexOf(10);
    const header = JSON.parse(input.subarray(0, end).toString("utf8"));
    const key = Buffer.from(${JSON.stringify(KEY)});
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      args: process.argv.slice(2).map(arg => arg.includes(key.toString()) ? "[sample key]" : arg),
      keyInEnv: Object.values(process.env).some(value => value.includes(key.toString()))
        || Object.keys(process.env).some(name => name.includes(key.toString())),
      header,
      keyOnStdin: input.subarray(end + 1).equals(key),
    }));
    process.stdout.write(${JSON.stringify(JSON.stringify(RECEIVED) + "\n")});
  `);
  const spawnConnections = vi.fn(swapProgram(program));
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual(ACCEPTED);
  expect(spawnConnections, "KeysIo.spawnConnections should run the sample receiver").toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
    args: ["receive"], keyInEnv: false, header: { v: 1, ...details }, keyOnStdin: true,
  });
});

it("a program that ends without an answer says the key may be stored; one that cannot start says nothing was kept", async () => {
  const ended = await sample();
  const program = fakeProgram(ended.io.home, `
    for await (const chunk of process.stdin) chunk.fill(0);
  `);
  const spawnWithoutAnswer = vi.fn(swapProgram(program));
  const noAnswer = await acceptApiKey({ ...ended.io, spawnConnections: spawnWithoutAnswer }, ended.transfer);
  expect.soft(noAnswer).toEqual({ ok: false, words: UNCERTAIN });
  expect.soft(spawnWithoutAnswer, "KeysIo.spawnConnections should run the sample receiver").toHaveBeenCalledTimes(1);

  const missing = await sample();
  const noExecutable = join(missing.io.home, "no-such-executable");
  const cannotStart = vi.fn<SpawnConnections>((_file, args, options) => start(noExecutable, args, options));
  const notStarted = await acceptApiKey({ ...missing.io, spawnConnections: cannotStart }, missing.transfer);
  expect.soft(notStarted).toEqual({ ok: false, words: NOTHING_KEPT });
  expect.soft(cannotStart, "KeysIo.spawnConnections should attempt to start the missing executable").toHaveBeenCalledTimes(1);
});

it("the transfer id is recorded before the program starts", async () => {
  const { io, transfer, id, replay } = await sample();
  const program = fakeProgram(io.home, `
    for await (const chunk of process.stdin) chunk.fill(0);
    process.stdout.write(${JSON.stringify(JSON.stringify(RECEIVED) + "\n")});
  `);
  expect(existsSync(replay)).toBe(false);
  let recorded: unknown;
  const spawnConnections = vi.fn<SpawnConnections>((file, args, options) => {
    recorded = existsSync(replay) ? JSON.parse(readFileSync(replay, "utf8")) : null;
    return swapProgram(program)(file, args, options);
  });
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual(ACCEPTED);
  expect(spawnConnections, "KeysIo.spawnConnections should start after the replay record is written").toHaveBeenCalledTimes(1);
  expect(recorded).toEqual([{ id, expiry: EXPIRY }]);
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual({
    ok: false, words: "This transfer was already accepted.",
  });
  expect(spawnConnections).toHaveBeenCalledTimes(1);
});

it("a program that does not end is stopped at the time limit, and the key may be stored", async () => {
  const { io, transfer } = await sample();
  const report = join(io.home, "sample-program-pids.json");
  const program = fakeProgram(io.home, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const child = spawn(process.execPath, ["--input-type=module", "-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({ parent: process.pid, child: child.pid }));
    for await (const chunk of process.stdin) chunk.fill(0);
    setInterval(() => {}, 1000);
  `);
  const spawnConnections = vi.fn(swapProgram(program));
  expect(await acceptApiKey({ ...io, spawnConnections, remainingMs: () => 5000 }, transfer)).toEqual({ ok: false, words: UNCERTAIN });
  const pids = JSON.parse(readFileSync(report, "utf8")) as { parent: number; child: number };
  for (const pid of [pids.parent, pids.child]) {
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; }
      catch { return false; }
    }).toBe(false);
  }
});

// keys.accept as the executor runs it, with what is left of the op's own time.
async function throughTheOp(leftMs: number, script: string) {
  const { io, transfer, id } = await sample();
  const spawnConnections = swapProgram(fakeProgram(io.home, script));
  const op = keysOps({ home: io.home, now: () => NOW, spawnConnections })["keys.accept"];
  if (op?.kind !== "effect") throw new Error("keys.accept is a side effect");
  return op.run({ ...transfer, id: `kt-${id}` }, { ready: () => null, remainingMs: () => leftMs });
}

it.each([[19_750, 15_000], [4750, 3750]])("an op with %i ms left gives the program %i ms", async (left, limit) => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    expect(await throughTheOp(left, `
      for await (const chunk of process.stdin) chunk.fill(0);
      process.stdout.write(${JSON.stringify(JSON.stringify(RECEIVED) + "\n")});
    `)).toEqual({ ok: true, result: { lastFour: "1111" } });
    expect(timers.mock.calls.map(call => call[1])).toContain(limit);
  } finally { timers.mockRestore(); }
});

it("a key that may be stored is uncertain to the fleet, not refused", async () => {
  expect(await throughTheOp(19_750, "for await (const chunk of process.stdin) chunk.fill(0);")).toEqual({
    ok: false, error: { code: "uncertain", executed: "maybe", message: UNCERTAIN },
  });
});

// A program's output stays open while anything it started holds it. The answer does not wait for that.
it("the node answers at the time limit even while something else holds the program's output open", async () => {
  const { io, transfer } = await sample();
  const held = join(io.home, "sample-holder-pid");
  const program = fakeProgram(io.home, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    writeFileSync(${JSON.stringify(held)}, String(holder.pid));
    holder.unref();
    setInterval(() => {}, 1000);
  `);
  const began = performance.now();
  try {
    expect(await acceptApiKey({ ...io, spawnConnections: swapProgram(program), remainingMs: () => 5000 }, transfer))
      .toEqual({ ok: false, words: UNCERTAIN });
    expect(performance.now() - began).toBeLessThan(10_000);
  } finally {
    // Never pid 0, which an empty file would give: that is this test run's own process group.
    const holder = existsSync(held) ? Number(readFileSync(held, "utf8")) : 0;
    if (holder > 1) try { process.kill(holder, "SIGKILL"); } catch { /* it ended */ }
  }
});

it("the program gets only the environment it needs", async () => {
  vi.stubEnv("MORNDO_SAMPLE_SECRET", "sample-value");
  const { io, transfer } = await sample();
  const program = fakeProgram(io.home, "for await (const chunk of process.stdin) chunk.fill(0);");
  const spawnConnections = vi.fn(swapProgram(program));
  await acceptApiKey({ ...io, spawnConnections }, transfer);
  const names = Object.keys(spawnConnections.mock.calls[0]?.[2].env ?? {});
  expect(names).toEqual(expect.arrayContaining(["HOME", "MORNDO_CONNECTIONS_HOME", "PATH"]));
  const allowed = ["HOME", "MORNDO_CONNECTIONS_HOME", "MORNDO_VAULT", "MORNDO_CATALOG", "PATH", "TMPDIR"];
  expect(names.filter(name => !allowed.includes(name))).toEqual([]);
});

// Only one whole answer line and exit 0 say what happened to the key.
it.each([
  ["an answer that is cut off", "process.stdout.write('{\"ok\":true,\"name\":\"sample-key\",\"lastFour\":\"1111\"}');"],
  ["an answer without the last four", "process.stdout.write('{\"ok\":true,\"name\":\"sample-key\"}\\n');"],
  ["words that are not an answer", "process.stdout.write('stored\\n');"],
  ["an answer and then a failure", "process.stdout.write('{\"ok\":true,\"name\":\"sample-key\",\"lastFour\":\"1111\"}\\n', () => process.exit(1));"],
])("%s is not taken as an answer", async (_label, script) => {
  const { io, transfer } = await sample();
  const program = fakeProgram(io.home, `for await (const chunk of process.stdin) chunk.fill(0);\n${script}`);
  expect(await acceptApiKey({ ...io, spawnConnections: swapProgram(program) }, transfer)).toEqual({ ok: false, words: UNCERTAIN });
});

// With no file descriptor left, spawn returns a child without a pid and without streams, and says why on the next tick
// (https://nodejs.org/docs/latest-v24.x/api/child_process.html, "subprocess.stdin"). An error nobody listens to ends the agent.
it("a node with no file descriptor left says nothing was kept, and goes on", async () => {
  const { io, transfer } = await sample();
  const spawnConnections = (): ChildProcessWithoutNullStreams => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" })));
    return child as ChildProcessWithoutNullStreams;
  };
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual({ ok: false, words: NOTHING_KEPT });
});

it("the node wipes the key it handed over", async () => {
  const { io, transfer } = await sample();
  const program = fakeProgram(io.home, `
    for await (const chunk of process.stdin) chunk.fill(0);
    process.stdout.write(${JSON.stringify(JSON.stringify(RECEIVED) + "\n")});
  `);
  const written: Uint8Array[] = [];
  let atHandOver = "";
  const spawnConnections: SpawnConnections = (file, args, options) => {
    const child = swapProgram(program)(file, args, options);
    const end = child.stdin.end.bind(child.stdin) as (chunk: Uint8Array) => typeof child.stdin;
    child.stdin.end = ((chunk: Uint8Array) => {
      written.push(chunk);
      atHandOver = Buffer.from(chunk).toString("utf8");
      return end(chunk);
    }) as typeof child.stdin.end;
    return child;
  };
  expect(await acceptApiKey({ ...io, spawnConnections }, transfer)).toEqual(ACCEPTED);
  expect(atHandOver).toBe(KEY);
  expect(written.map(chunk => chunk.every(byte => byte === 0))).toEqual([true]);
});
