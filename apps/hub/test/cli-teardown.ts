// Tests that spawn the hub's CLI (`node --no-warnings apps/hub/src/main.ts …`) used to end that child only on the
// test's own path. A timeout kills the worker and skips afterEach, and the child is reparented to pid 1. serve and
// `lanes events` then stay up, idle. This records every child, kills its process group when the test or the worker
// ends, and the child itself leaves when its parent is gone (cli-parent-watch.cjs).
import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio, type SpawnOptions, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { join } from "node:path";
import { type Readable, type Writable } from "node:stream";
import { afterEach, onTestFinished } from "vitest";

const MAIN = join(import.meta.dirname, "../src/main.ts");
const WATCH = join(import.meta.dirname, "cli-parent-watch.cjs");

const live = new Set<ChildProcess>();

export function hubCliArgs(args: readonly string[]): string[] {
  return ["--require", WATCH, "--no-warnings", MAIN, ...args];
}

function killGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* not a group leader, or already gone */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Recorded children only. A pid is killed as a group when this process started it detached, so the id is that
// child's, never init's.
export async function reapHubChildren(): Promise<void> {
  const pending = [...live];
  live.clear();
  for (const child of pending) if (!exited(child) && child.pid !== undefined) killGroup(child.pid);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (pending.every(exited)) return;
    await delay(40);
  }
  const left = pending.filter(child => !exited(child)).map(child => child.pid);
  throw new Error(`hub cli teardown left ${left.join(", ")}`);
}

function killLiveSync(): void {
  const pending = [...live];
  for (const child of pending) if (!exited(child) && child.pid !== undefined) killGroup(child.pid);
  // The runner SIGTERMs a worker and SIGKILLs it if it is still there. Kill first, then give the group a moment
  // to die. spawnSync blocks this thread; the exit events land before the next check.
  const deadline = Date.now() + 400;
  while (Date.now() < deadline && pending.some(child => !exited(child))) {
    try { spawnSync("/bin/sleep", ["0.05"]); } catch { break; }
  }
}

// onTestFinished runs after the file's afterEach, so a test that stops its hub with SIGTERM still does, and
// whatever is left is reaped afterwards. Once per test: the hook clears `armed` when it runs.
let armed = false;
function arm(): void {
  if (armed || process.env.MORNDO_CLI_TEARDOWN_WORKER === "1") return;
  armed = true;
  try {
    onTestFinished(() => { armed = false; return reapHubChildren(); });
  } catch {
    armed = false; // the guard's worker is not a vitest test; the parent watch covers that kill
  }
}

function track(child: ChildProcess): ChildProcess {
  live.add(child);
  child.once("exit", () => { live.delete(child); });
  child.once("error", () => { if (child.pid === undefined) live.delete(child); });
  arm();
  return child;
}

// The child's watch compares its parent with this pid. Read from its own ppid at load, a parent that died before the
// watch loaded would already be pid 1, and the watch would wait for a change that never comes.
function withParent(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return { ...(env ?? process.env), MORNDO_HUB_TEST_PARENT: String(process.pid) };
}

export function spawnHub(args: readonly string[], options: SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] }): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnHub(args: readonly string[], options: SpawnOptions & { stdio: ["ignore", "pipe", "pipe"] }): ChildProcessByStdio<null, Readable, Readable>;
export function spawnHub(args: readonly string[], options?: SpawnOptions): ChildProcess;
export function spawnHub(args: readonly string[], options: SpawnOptions = {}): ChildProcess {
  // Detached: the child leads a new process group, so killing that group does not signal the worker.
  return track(spawn(process.execPath, hubCliArgs(args), { ...options, env: withParent(options.env), detached: true }));
}

export function spawnHubSync(args: readonly string[], options: SpawnSyncOptions & { encoding: BufferEncoding }): SpawnSyncReturns<string> {
  // Its own process group, so a timeout's kill of this pid can be finished as that group. Node does this for
  // spawnSync; the published types only name `detached` on the async options, so it is set on a variable.
  const childOptions = { ...options, env: withParent(options.env), detached: true };
  const result = spawnSync(process.execPath, hubCliArgs(args), childOptions);
  // A timeout kills the child and not its group. Finish the group before returning the pid to the caller.
  if ((result.signal !== null || result.error !== undefined) && typeof result.pid === "number") killGroup(result.pid);
  return result;
}

export function runHub(args: readonly string[], options: { env: NodeJS.ProcessEnv; timeout: number }):
  Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnHub(args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });

    let timedOut = false;
    const guard = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killGroup(child.pid);
    }, options.timeout);
    child.once("error", error => {
      clearTimeout(guard);
      if (child.pid !== undefined) killGroup(child.pid);
      reject(error);
    });
    child.once("exit", (_status, signal) => {
      if (signal !== null && !timedOut && child.pid !== undefined) killGroup(child.pid);
    });
    child.once("close", status => {
      clearTimeout(guard);
      if (timedOut) reject(new Error(`hub CLI timed out after ${options.timeout} ms`));
      else resolve({ status, stdout, stderr });
    });
  });
}

// A shell in front of the CLI (a real pipe). The caller starts it detached; the node inside still has the parent watch.
export function trackHub(child: ChildProcess): ChildProcess {
  return track(child);
}

// Registered while the test file is imported, before its own afterEach, and afterEach runs last-in first: the
// file's cleanup (a graceful SIGTERM) runs, then this. The guard's worker is not a suite; it is killed outright.
if (process.env.MORNDO_CLI_TEARDOWN_WORKER !== "1") {
  try { afterEach(() => reapHubChildren()); } catch { /* imported outside a suite */ }
}
process.on("SIGTERM", killLiveSync);
process.on("SIGINT", killLiveSync);
process.on("exit", killLiveSync);
