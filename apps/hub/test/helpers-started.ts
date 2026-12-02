// A guard for tests that start helper processes (the transcriber plugin and whatever it starts). It lists the
// process groups of the worker's own children, so it works on macOS and Linux alike (no /proc), and it answers
// which of those groups still hold a live process. A helper is a child of the worker for as long as it lives,
// and its process group (the host starts each run detached) holds the grandchildren a signal to the leader would miss.
import { execFileSync } from "node:child_process";

type Row = { pid: number; ppid: number; pgid: number };

function table(): Row[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8" });
  return out.split("\n").map(line => line.trim().split(/\s+/).map(Number))
    .filter(cols => cols.length === 3 && cols.every(Number.isInteger))
    .map(([pid, ppid, pgid]) => ({ pid: pid as number, ppid: ppid as number, pgid: pgid as number }));
}

/** The process groups of this worker's children, other than the worker's own group. */
export function helperGroups(): number[] {
  const own = table().find(row => row.pid === process.pid)?.pgid;
  return [...new Set(table().filter(row => row.ppid === process.pid && row.pgid !== own).map(row => row.pgid))];
}

/** The pids that still live in any of the groups. A zombie waiting to be reaped is not a helper left running. */
export function aliveIn(groups: Iterable<number>): number[] {
  const wanted = new Set(groups);
  return table().filter(row => wanted.has(row.pgid)).map(row => row.pid);
}
