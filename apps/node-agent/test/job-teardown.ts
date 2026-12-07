// Shared teardown and writer fixtures for the job tests. A detached helper records its child only after the
// child is running, and a timed-out test used to delete the log while that child still wrote. Teardown has to reap
// the whole group first, and a writer has to stop on its own if the runner is already gone.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WRITER_MAX_MS = 30_000;
export const WRITER_MAX_BYTES = 64 * 1024 * 1024;

export type JobSlot = {
  adb: { close(): void };
  cleanup: () => void;
  dir: string;
  sup: { close(): void };
  /** Substrings of a command line started for this slot. A child with no pid file is found by these. */
  markers?: readonly string[];
};

type Proc = { pid: number; ppid: number; command: string };

// Full width: a marker in a long `-e` script is past the default command column.
function processTable(): Proc[] {
  const out = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const rows: Proc[] = [];
  for (const line of out.split("\n")) {
    const match = /^ *(\d+) +(\d+) +(.*)$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? "" });
  }
  return rows;
}

export function pidsWithCommand(needle: string): number[] {
  if (needle === "") return [];
  return processTable().filter(row => row.command.includes(needle)).map(row => row.pid);
}

export function descendantPids(root: number): number[] {
  return descendantsOf(processTable(), root);
}

// The guard test kills what it found by this, one pid at a time. Never a group: pid 1's group is every process.
export function killExact(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

function recordedPids(dir: string): number[] {
  if (!existsSync(dir)) return [];
  const pids: number[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".pid") && !name.endsWith(".child")) continue;
    const pid = Number(readFileSync(join(dir, name), "utf8"));
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    pids.push(pid);
  }
  return pids;
}

function stillRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const state = execFileSync("/bin/ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch { return false; }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function descendantsOf(rows: readonly Proc[], root: number): number[] {
  if (!Number.isInteger(root) || root <= 1) return [];
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const stack = [...(children.get(root) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid) || pid <= 1 || pid === process.pid) continue;
    seen.add(pid);
    out.push(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return out;
}

// Recorded pids, their descendants, and any process whose command carries a marker (plus that process's parent,
// which is the helper when the child was started and not yet written down).
function pidsToReap(slot: JobSlot, rows: readonly Proc[]): number[] {
  const pids = new Set<number>();
  const addTree = (root: number) => {
    if (!Number.isInteger(root) || root <= 1 || root === process.pid) return;
    pids.add(root);
    for (const pid of descendantsOf(rows, root)) pids.add(pid);
  };
  for (const pid of recordedPids(slot.dir)) addTree(pid);
  for (const marker of slot.markers ?? []) {
    if (marker === "") continue;
    for (const row of rows) {
      if (!row.command.includes(marker)) continue;
      addTree(row.pid);
      addTree(row.ppid);
    }
  }
  return [...pids];
}

function killGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* not a group leader */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

// Reap every process this slot started, then delete its directory. The directory holds the log; unlinking that
// while a child still has it open is what let a writer fill a deleted file.
export async function releaseJobs(slots: readonly JobSlot[]): Promise<void> {
  // Every slot is released even when one is not: a throw on the first would leave the later slots' supervisors,
  // databases and temp homes open.
  const failures: string[] = [];
  for (const slot of slots) {
    try { await releaseJob(slot); }
    catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
}

async function releaseJob(slot: JobSlot): Promise<void> {
  slot.sup.close();
  const wanted = new Set<number>();
  const deadline = Date.now() + 5_000;
  let left: number[] = [];
  do {
    for (const pid of pidsToReap(slot, processTable())) wanted.add(pid);
    for (const pid of wanted) if (stillRunning(pid)) killGroup(pid);
    left = [...wanted].filter(stillRunning);
    if (left.length === 0) break;
    await delay(40);
  } while (Date.now() < deadline);
  if (left.length > 0) {
    slot.adb.close();
    throw new Error(`job teardown left ${left.join(", ")}`);
  }
  slot.adb.close();
  slot.cleanup();
}

// Writes `prelude` and then fills stdout until the cap, the clock, or the parent is gone. The loop does not yield, so
// a SIGTERM from the helper waits; SIGKILL still lands, which is what the log-cap tests rely on.
export function floodWriter(prelude = ""): string {
  const head = prelude === "" ? "" : `require("node:fs").writeSync(1, ${JSON.stringify(prelude)});`;
  return `${head}const fs=require("node:fs");const b=Buffer.alloc(64,97);const parent=process.ppid;const started=Date.now();let n=0;const maxBytes=${WRITER_MAX_BYTES};const maxMs=${WRITER_MAX_MS};while(process.ppid===parent&&Date.now()-started<maxMs){if(n<maxBytes){fs.writeSync(1,b);n+=b.length;}else{break;}}if(process.ppid!==parent||Date.now()-started>=maxMs)process.exit(0);setInterval(()=>{if(process.ppid!==parent||Date.now()-started>=maxMs)process.exit(0);},${100});`;
}

// Keeps the event loop free so a SIGTERM handler can exit 0, which the cap tests distinguish from a code of their own.
export function intervalWriter(intervalMs: number): string {
  return `process.on("SIGTERM",()=>process.exit(0));const fs=require("node:fs");const b=Buffer.alloc(64,97);const parent=process.ppid;const started=Date.now();let n=0;const maxBytes=${WRITER_MAX_BYTES};const maxMs=${WRITER_MAX_MS};const timer=setInterval(()=>{if(process.ppid!==parent||Date.now()-started>=maxMs){clearInterval(timer);process.exit(0);return;}if(n>=maxBytes)return;fs.writeSync(1,b);n+=b.length;},${intervalMs});`;
}

// The guard's writer. One mebibyte is enough to prove it is still writing; the cap tests use the larger bound. It does
// not leave when its parent does, unlike the other writers: a teardown that killed only the helper must still fail the
// guard. Its time and byte bounds still stop it, and the guard kills what it finds.
export function markedWriter(marker: string): string {
  const maxBytes = 1024 * 1024;
  return `const marker=${JSON.stringify(marker)};const fs=require("node:fs");const started=Date.now();let n=0;const maxBytes=${maxBytes};const maxMs=${WRITER_MAX_MS};const b=Buffer.alloc(64,97);const timer=setInterval(()=>{if(Date.now()-started>=maxMs||n>=maxBytes){clearInterval(timer);process.exit(0);return;}fs.writeSync(1,b);n+=b.length;},50);void marker;`;
}

// Stops writing at 256 KiB, under the 1 MiB per-job cap the pool tests set (their pool budget is 32). argv[1] is a
// file it writes its pid to, so the test knows it is running. It exits when its parent is gone or 30s have passed,
// so a runner that died cannot leave it writing.
export const POOL_WRITER = `require("node:fs").writeFileSync(process.argv[1], String(process.pid));const b=Buffer.alloc(64,97);let n=0;const parent=process.ppid;const started=Date.now();setInterval(()=>{if(process.ppid!==parent||Date.now()-started>=${WRITER_MAX_MS})process.exit(0);if(n>=262144)return;require("node:fs").writeSync(1,b);n+=b.length;},20);`;
