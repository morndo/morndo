// A job test that times out leaves the helper's child running when the pid files are not written yet. Teardown has
// to reap that child before it deletes the log the child still has open.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAgentDb } from "../src/db/open.ts";
import { JobStore } from "../src/ops/job-store.ts";
import { JobSupervisor, type JobStart } from "../src/ops/job-supervisor.ts";
import { agentPaths } from "../src/paths.ts";
import { tempHome, until, wait } from "./helpers.ts";
import { descendantPids, killExact, markedWriter, pidsWithCommand, releaseJobs, type JobSlot } from "./job-teardown.ts";

const open: JobSlot[] = [];
afterEach(async () => {
  await releaseJobs(open.splice(0));
});

const value = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r.error)}`);
  return r.value;
};

// Holds the helper inside the start-time read (`ps`) after the child exists and before `<id>.child` is written.
// That read is `ps` on macOS only: on Linux the helper reads /proc and records the child at once, so the test
// removes the record itself. Either way teardown finds no recorded child.
function blockingPs(home: string): string {
  const bin = join(home, "bin");
  const gate = join(home, "ps-gate");
  mkdirSync(bin);
  writeFileSync(join(bin, "ps"), `#!/bin/sh
while [ ! -f '${gate}' ]; do
  sleep 0.05
done
exec /bin/ps "$@"
`, { mode: 0o755 });
  chmodSync(join(bin, "ps"), 0o755);
  return `${bin}${delimiter}${process.env.PATH ?? ""}`;
}

function rig(marker: string): { dir: string; start: (over: Partial<JobStart> & Pick<JobStart, "id" | "command">) => Promise<unknown> } {
  const h = tempHome();
  const adb = openAgentDb(join(h.home, "agent.db"));
  const dir = join(h.home, "job-logs");
  const work = join(h.home, "work");
  mkdirSync(work, { recursive: true });
  const store = new JobStore(adb.db, dir, () => Date.now(), { home: h.home, logBytes: 0 });
  const paths = agentPaths(h.home);
  const sup = new JobSupervisor(store, {
    home: h.home, stateDir: paths.stateDir, socketPath: paths.jobSock,
    env: { ...process.env, PATH: blockingPs(h.home) },
  });
  const slot: JobSlot = { adb, cleanup: h.cleanup, dir, sup, markers: [marker] };
  open.push(slot);
  const start = async (over: Partial<JobStart> & Pick<JobStart, "id" | "command">) => value(await sup.start({
    lane: "builder", name: "pack", jobClass: "default", notify: { kind: "lane", name: "builder" }, cwd: work, ...over,
  }));
  return { dir, start };
}

function reap(helper: number, marker: string): void {
  const pids = new Set<number>([helper, ...descendantPids(helper), ...pidsWithCommand(marker)]);
  for (const pid of pids) killExact(pid);
}

describe("job teardown", () => {
  it("a writer started by a job test is gone after teardown, even when it was never recorded", async () => {
    const marker = `mjw${randomBytes(8).toString("hex")}`;
    const id = "job-unrecorded";
    const { dir, start } = rig(marker);
    let helper = 0;
    try {
      await start({ id, command: [process.execPath, "-e", markedWriter(marker)] });
      const pidPath = join(dir, `${id}.pid`);
      expect(await until(() => existsSync(pidPath) && pidsWithCommand(marker).length > 0)).toBe(true);
      helper = Number(readFileSync(pidPath, "utf8"));
      // The child is running. Remove its record, if the helper wrote one, and the helper's pid file too: teardown
      // must find the child without either, as it must after a test that timed out before the record was written.
      for (const name of [`${id}.pid`, `${id}.pid.at`, `${id}.child`, `${id}.child.at`]) {
        if (existsSync(join(dir, name))) unlinkSync(join(dir, name));
      }
      await releaseJobs(open.splice(0));
      await wait(3000);
      const left = pidsWithCommand(marker);
      try {
        expect(left).toEqual([]);
      } finally {
        for (const pid of left) killExact(pid);
      }
    } finally {
      reap(helper, marker);
    }
  });
});
