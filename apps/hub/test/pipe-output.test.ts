// The `morndo` bin with its output on a pipe (T-273): a long console answer arrives whole through a slow reader, a reader
// that closes the pipe early ends it quietly with its own code (not an EPIPE stack and exit 1), and a usage error still
// says what is wrong. The real bin as a child with a temporary home; never the owner's hub, data or ports.
// The slow reader and the `head` pipeline are the same checks the other bins use (test/pipe-child.ts). They start here
// through the hub CLI helper, so a killed worker does not leave the bin behind. Node's own "pipe" stdio is a socket
// pair whose buffers grow, so a reader closing early is only sometimes an EPIPE; a real pipe holds 64 KiB and always is.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../src/adapters/store.ts";
import { hubCliArgs, spawnHub, trackHub } from "./cli-teardown.ts";
import { testKeyring } from "./helpers/keyring.ts";

type PipeRun = { code: number | null; stdout: string; stderr: string };

function runOnPipe(args: readonly string[], env: NodeJS.ProcessEnv): Promise<PipeRun> {
  return new Promise((resolve, reject) => {
    const child = spawnHub(args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    if (child.stdout === null || child.stderr === null) { reject(new Error("expected pipes")); return; }
    child.stderr.on("data", (c: Buffer) => err.push(c));
    let reading = false;
    const drain = () => { for (let c; reading && (c = child.stdout?.read() as Buffer | null) !== null;) out.push(c); };
    child.stdout.on("readable", drain);
    setTimeout(() => { reading = true; drain(); }, 300);
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

function runIntoHead(args: readonly string[], env: NodeJS.ProcessEnv): Promise<PipeRun> {
  return new Promise((resolve, reject) => {
    const child = trackHub(spawn("bash", ["-c", 'set -o pipefail; "$0" "$@" | head -c 100 >/dev/null', process.execPath, ...hubCliArgs(args)], {
      env, stdio: ["ignore", "ignore", "pipe"], detached: true,
    }));
    const err: Buffer[] = [];
    if (child.stderr === null) { reject(new Error("expected a pipe")); return; }
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout: "", stderr: Buffer.concat(err).toString("utf8") }));
  });
}

let home: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "morndo-hub-pipe-"));
  const store = new Store(home);
  const now = Date.now();
  store.record(Array.from({ length: 4000 }, (_, i) => ({ type: "device.paired", at: now + i, deviceId: `d-${i}`, name: `Phone ${i} ${"x".repeat(200)}` }) as never));
  store.close();
  env = { ...process.env, MORNDO_HOME: home, MORNDO_RECORD_KEYS: testKeyring(), MORNDO_PORT: "0" };
  for (const name of ["MORNDO_FLEET_SOCKET", "TMUX"]) delete env[name];
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe("morndo on a pipe", () => {
  it("audit: a long answer arrives whole", async () => {
    const r = await runOnPipe(["audit", "5000"], env);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(1024 * 1024);
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(4000);
  });
  it("audit: ends quietly with its own code when the reader closes the pipe early", async () => {
    const r = await runIntoHead(["audit", "5000"], env);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
  });
  it("a usage error says what is wrong and exits 2", async () => {
    const r = await runOnPipe(["revoke"], env);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 2, stderr: "morndo revoke: needs a device id. usage: morndo revoke <device id>\n" });
  });
});
