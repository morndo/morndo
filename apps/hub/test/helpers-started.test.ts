// The leak guard itself (helpers-started.ts), on macOS and Linux: it must see a helper group from the moment the run
// starts, so a stubborn member that outlives its reaped leader is still found.
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { alive, until } from "../../../packages/protocol/test/proc.ts";
import { aliveIn, helperGroups, trackHelpers } from "./helpers-started.ts";

const live: ChildProcess[] = [];
const registries: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.stop();
  for (const child of live.splice(0)) {
    // Only groups this file started: the leader's pid is the group id (detached).
    if (child.pid !== undefined) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } }
  }
});

// A leader that stays a moment, starts a member that ignores SIGTERM, and then ends: the member is reparented.
const stubbornLeader = () => {
  const child = spawn("sh", ["-c", "trap '' TERM; sleep 25 & sleep 0.5"], { detached: true, stdio: "ignore" });
  live.push(child);
  return child;
};
const exited = (child: ChildProcess) => new Promise<void>(resolve => child.once("exit", () => resolve()));

describe("the leak guard", () => {
  it("end-only sampling misses a member that outlives its reaped leader (the gap the registry closes)", async () => {
    const child = stubbornLeader();
    await exited(child);
    expect(helperGroups()).toEqual([]);                       // the leader is gone: nothing to sample any more
    const member = child.pid ?? 0;
    expect(await until(() => aliveIn([member]).length > 0, 2000)).toBe(true);   // yet the member lives
  });

  it("a registry started before the run records the group and still reports its orphaned member", async () => {
    const registry = trackHelpers(20);
    registries.push(registry);
    const child = stubbornLeader();
    await exited(child);
    const orphans = registry.alive();
    expect(orphans.length).toBeGreaterThan(0);
    for (const pid of orphans) expect(alive(pid)).toBe(true);
    process.kill(-(child.pid ?? 0), "SIGKILL");
    expect(await until(() => registry.alive().length === 0, 5000)).toBe(true);
  });

  it("a zombie is not a helper left running", () => {
    const base = { ppid: 1, pgid: 4242, start: "Thu  1 Jan 00:00:00 2026" };
    const rows = [{ ...base, pid: 4242, stat: "Z" }, { ...base, pid: 4243, stat: "S" }];
    expect(aliveIn([4242], rows)).toEqual([4243]);
    const registry = trackHelpers(60_000);
    registries.push(registry);
    expect(registry.alive(rows)).toEqual([]);
  });

  it("a recorded group id that a different process now uses is not a leak", () => {
    const registry = trackHelpers(60_000);
    registries.push(registry);
    const mine = { ppid: process.pid, pgid: 5151, start: "Thu  1 Jan 00:00:00 2026" };
    const first = [{ ...mine, pid: 5151, stat: "S" }, { ...mine, pid: 5152, stat: "S" }];
    registry.sample(first);
    expect(registry.alive(first)).toEqual([5151, 5152]);
    // The group ended; a stranger got the same numbers later, with another start time.
    const stranger = { ppid: 1, pgid: 5151, start: "Fri  2 Jan 00:00:00 2026" };
    const later = [{ ...stranger, pid: 5151, stat: "S" }, { ...stranger, pid: 5153, stat: "S" }];
    registry.sample(later);
    expect(registry.alive(later)).toEqual([]);
  });
});
