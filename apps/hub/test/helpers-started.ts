// A guard for tests that start helper processes (the transcriber plugin and whatever it starts). It reads the process
// table with ps, so it works on macOS and Linux alike (no /proc). A helper is a child of the worker for as long as it
// lives, and its process group (the host starts each run detached) holds the grandchildren a signal to the leader would
// miss. The registry watches from the moment a file starts, not only at its end: a member that outlives its reaped
// leader is reparented away from the worker and could not be found afterwards. Each process is remembered by its pid
// and start time, so a pid or group id that the machine hands to a stranger later never reads as a leak.
import { execFileSync } from "node:child_process";

export type Row = { pid: number; ppid: number; pgid: number; stat: string; start: string };

export function parseRows(out: string): Row[] {
  const rows: Row[] = [];
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const [pid, ppid, pgid] = cols.slice(0, 3).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
    rows.push({ pid: pid as number, ppid: ppid as number, pgid: pgid as number, stat: cols[3] ?? "", start: cols.slice(4).join(" ") });
  }
  return rows;
}

export function table(): Row[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return parseRows(out);
}

const key = (row: Row) => `${row.pid}|${row.start}`;
const isZombie = (row: Row) => row.stat.startsWith("Z");

/** The process groups of this worker's children, other than the worker's own group. */
export function helperGroups(rows: Row[] = table()): number[] {
  const own = rows.find(row => row.pid === process.pid)?.pgid;
  return [...new Set(rows.filter(row => row.ppid === process.pid && row.pgid !== own).map(row => row.pgid))];
}

/** The pids that still live in any of the groups. A zombie waiting to be reaped is not a helper left running. */
export function aliveIn(groups: Iterable<number>, rows: Row[] = table()): number[] {
  const wanted = new Set(groups);
  return rows.filter(row => wanted.has(row.pgid) && !isZombie(row)).map(row => row.pid);
}

export type HelperRegistry = {
  /** Take a sample now (also done on a timer). */
  sample(rows?: Row[]): void;
  /** The pids of recorded helpers that are still running (zombies excluded). */
  alive(rows?: Row[]): number[];
  /** Stop the timer. The record stays. */
  stop(): void;
};

/** Start watching: every `intervalMs` it records each group of the worker's children and the rows inside it. */
export function trackHelpers(intervalMs = 25): HelperRegistry {
  const recorded = new Map<string, Row>();            // pid|start of every helper process seen
  const leaders = new Map<number, string>();          // group id -> start time of its leader

  const sample = (rows: Row[] = table()) => {
    for (const group of helperGroups(rows)) {
      const leader = rows.find(row => row.pid === group);
      if (leader !== undefined && !leaders.has(group)) leaders.set(group, leader.start);
    }
    for (const row of rows) {
      const leaderStart = leaders.get(row.pgid);
      if (leaderStart === undefined) continue;
      const leader = rows.find(other => other.pid === row.pgid);
      // The group id still names the run's group only while its leader (or, once that is reaped, a recorded parent) is the same process.
      const mine = leader !== undefined ? leader.start === leaderStart
        : [...recorded.values()].some(known => known.pid === row.ppid) || recorded.has(key(row));
      if (mine) recorded.set(key(row), row);
    }
  };
  const timer = setInterval(() => { try { sample(); } catch { /* ps unavailable for a tick */ } }, intervalMs);
  timer.unref();
  sample();
  return {
    sample,
    alive: (rows = table()) => rows.filter(row => recorded.has(key(row)) && !isZombie(row)).map(row => row.pid),
    stop: () => clearInterval(timer),
  };
}
