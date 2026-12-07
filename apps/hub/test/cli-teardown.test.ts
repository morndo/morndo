// A hub process a test spawned used to outlive the test: a timeout kills the worker, its afterEach never runs, and
// the child is reparented to pid 1. serve and `lanes events` are that child. This starts the CLI the way those tests
// do, ends the stand-in worker without its cleanup, and fails if a process carrying the marker is still alive.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WORKER = join(import.meta.dirname, "cli-teardown.worker.ts");

type Row = { pid: number; stat: string; command: string };

// Full width, environment included: the marker is an env var, past any command column, and a long env must not be cut.
function processTable(): Row[] {
  const out = execFileSync("/bin/ps", ["-axwwE", "-o", "pid=,stat=,command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows: Row[] = [];
  for (const line of out.split("\n")) {
    const match = /^ *(\d+) +(\S+) +(.*)$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), stat: match[2] ?? "", command: match[3] ?? "" });
  }
  return rows;
}

function aliveWithMarker(marker: string): number[] {
  if (marker === "") return [];
  return processTable()
    .filter(row => row.pid !== process.pid && !row.stat.startsWith("Z") && row.command.includes(marker))
    .map(row => row.pid);
}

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

function running(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  return processTable().some(row => row.pid === pid && !row.stat.startsWith("Z"));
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
    try {
      expect(await until(() => aliveWithMarker(marker).some(pid => pid !== worker.pid), 12_000)).toBe(true);
      killExact(worker.pid); // a timeout's hard stop: the worker's cleanup does not run
      expect(await until(() => !running(worker.pid), 2_000)).toBe(true);
      await delay(3_000);
      const left = aliveWithMarker(marker);
      try {
        expect(left).toEqual([]);
      } finally {
        for (const pid of left) killExact(pid);
      }
    } finally {
      killExact(worker.pid);
      for (const pid of aliveWithMarker(marker)) killExact(pid);
      rmSync(home, { recursive: true, force: true });
      rmSync(keys, { recursive: true, force: true });
    }
  });
});
