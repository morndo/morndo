// S21: a sessions unit the released updater rendered and never started is brought up on the next run, once.
// S22: a service the update adds is judged, so a daemon that never answers rolls the update back.
// S23: a rollback starts the old Version's services that were running and judges that set.
// S25: retiring the runtime ends its sessions before the unit goes.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A, B, STALE, buildApplyWorld } from "./helpers/apply-fakes.ts";
import { wipe } from "./helpers/fakes.ts";

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { wipe(scratch); });

function plantSessiond(releases: string, version: string): void {
  const root = join(releases, version);
  const bin = join(root, "bin");
  chmodSync(root, 0o755);
  chmodSync(bin, 0o755);
  writeFileSync(join(bin, "morndo-sessiond"), "", { mode: 0o755 });
  chmodSync(bin, 0o555);
  chmodSync(root, 0o555);
}

describe("a service the released updater left stopped is brought up once (S21)", () => {
  it("starts sessions when an earlier committed Version did not ship it, and does not start a node that was left off", async () => {
    const w = await buildApplyWorld(scratch, {
      running: ["hub", "fleet", "node", "sessions"],
      active: ["hub", "fleet"],
    });
    plantSessiond(w.releases, A);
    plantSessiond(w.releases, B);
    w.store.recordCommitted(STALE, 1, null);
    w.store.recordCommitted(A, 2, null);
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    expect(w.tape).toContain("start:sessions");
    expect(w.tape.some(line => line.startsWith("enable:") && line.includes("morndo-sessions.service"))).toBe(true);
    expect(w.tape.filter(line => line === "start:node")).toEqual([]);
  });

  it("leaves sessions stopped once the updater has recorded that it brought the service up", async () => {
    const w = await buildApplyWorld(scratch, {
      running: ["hub", "fleet", "node", "sessions"],
      active: ["hub", "fleet", "node"],
    });
    plantSessiond(w.releases, A);
    plantSessiond(w.releases, B);
    w.store.recordCommitted(STALE, 1, null);
    w.store.recordCommitted(A, 2, null);
    const store = w.store as typeof w.store & { recordBrought(service: "sessions", at: number): void };
    store.recordBrought("sessions", 3);
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    expect(w.tape.filter(line => line === "start:sessions")).toEqual([]);
  });
});

describe("an added service is judged (S22)", () => {
  it("rolls back when the runtime the target adds never answers", async () => {
    const w = await buildApplyWorld(scratch, { running: ["hub", "fleet", "node"] });
    plantSessiond(w.releases, B);
    w.probe.healthScript = (s) => {
      if (s === "sessions") return null;
      return { service: s, version: w.current() ?? A, checks: { ready: true, database: true } };
    };
    const out = await w.apply().apply({ now: false });
    expect(out.kind).toBe("rolled_back");
  });
});

describe("a rollback restores the old Version's services (S23)", () => {
  it("starts the runtime the old Version was running and does not judge a service it did not start", async () => {
    const w = await buildApplyWorld(scratch, { running: ["hub", "fleet", "node", "sessions"] });
    plantSessiond(w.releases, A);
    w.probe.healthScript = (s) => {
      const at = w.current();
      if (at === B && s === "hub") return { service: s, version: A, checks: { ready: true, database: true } };
      return { service: s, version: at ?? A, checks: { ready: true, database: true } };
    };
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "rolled_back", version: A });
    expect(w.tape).toContain("start:sessions");
  });
});

describe("retiring the runtime ends its sessions first (S25)", () => {
  it("asks the daemon to stop sessions before the unit is removed", async () => {
    const w = await buildApplyWorld(scratch, { running: ["hub", "fleet", "node", "sessions"] });
    plantSessiond(w.releases, A);
    await w.apply().apply({ now: false });
    const end = w.tape.findIndex(line => line.startsWith("end-sessions"));
    const retire = w.tape.indexOf("retire:sessions");
    expect(end).toBeGreaterThanOrEqual(0);
    expect(retire).toBeGreaterThan(end);
  });
});
