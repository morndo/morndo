// A hub process a test spawned used to outlive the test: a timeout kills the worker, its afterEach never runs, and
// the child is reparented to pid 1. serve and `lanes events` are that child. This starts the CLI the way those tests
// do, ends the stand-in worker without its cleanup, and fails if that child is still alive. The worker writes the
// child's pid to a file, so the guard needs no process listing: `ps` prints a process's environment with -E on macOS
// and with e on Linux, and a marker in the environment could not be found the same way on both.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WORKER = join(import.meta.dirname, "cli-teardown.worker.ts");

// One pid at a time. Never a group: pid 1's group is every process on the machine.
function killExact(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await delay(40);
  }
  return pred();
}

// Alive and not a zombie. `ps -o stat= -p` reads the same on macOS and Linux.
function running(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return stat !== "" && !stat.startsWith("Z");
  } catch { return false; }
}

function childOf(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

describe("hub cli teardown", () => {
  it("a hub process a test spawned is gone after the test ends, even when the test timed out", async () => {
    const marker = `mht${randomBytes(8).toString("hex")}`;
    const home = mkdtempSync(join(tmpdir(), "morndo-cli-tear-"));
    const keys = mkdtempSync(join(tmpdir(), "morndo-cli-tear-keys-"));
    const worker = spawn(process.execPath, ["--no-warnings", WORKER, marker, home, join(keys, "record-keys.json")], {
      env: { PATH: process.env.PATH, MORNDO_CLI_TEARDOWN_WORKER: "1" },
      stdio: "ignore",
    });
    const pidFile = join(home, "hub-child.pid");
    let child: number | undefined;
    try {
      expect(await until(() => running(childOf(pidFile)), 12_000)).toBe(true);
      child = childOf(pidFile);
      killExact(worker.pid); // a timeout's hard stop: the worker's cleanup does not run
      expect(await until(() => !running(worker.pid), 2_000)).toBe(true);
      await delay(3_000);
      expect(running(child)).toBe(false);
    } finally {
      killExact(worker.pid);
      if (running(child)) killExact(child);
      rmSync(home, { recursive: true, force: true });
      rmSync(keys, { recursive: true, force: true });
    }
  });
});
