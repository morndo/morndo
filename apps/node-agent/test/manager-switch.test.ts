// The operator command that moves the manager between its window and its session.
import { describe, expect, it } from "vitest";
import { switchManager, type Claimant, type SwitchNote, type SwitchWorld } from "../src/manager-switch.ts";

const SID = "c0ffee00-0000-4000-8000-000000000001";
const FOLDER = "/work/harbor";

const windowClaim = (): Claimant => ({ kind: "window", workerId: "pc.3fa2c1d0.1", cwd: FOLDER, sessionId: SID });
const sessionClaim = (): Claimant => ({ kind: "session", workerId: `pc.session.${SID}`, sessionId: SID, cwd: FOLDER });

type Box = SwitchWorld & {
  calls: string[];
  setListed(v: boolean): void;
  setClaims(v: Claimant[] | "conflict"): void;
};

function world(over: Partial<SwitchWorld> = {}): Box {
  const calls: string[] = [];
  let listed = true;
  let claims: Claimant[] | "conflict" = [windowClaim()];
  let note: SwitchNote | null = null;
  let t = 0;
  const base: SwitchWorld = {
    claimants: async () => claims,
    windowListed: async () => listed,
    folderExists: async () => true,
    hold: async () => { calls.push("hold"); },
    releaseQueue: async () => { calls.push("release-queue"); },
    createSession: async (a) => { calls.push(`create:${a.resume}:${a.cwd}`); return { ok: true, sessionId: a.resume }; },
    releaseSession: async (a) => { calls.push(`release-session:${a.sessionId}`); return { ok: true }; },
    startWindow: async (a) => { calls.push(`start:${a.resume}:${a.cwd}`); return { ok: true }; },
    note: async (next) => { note = next; calls.push(next === null ? "note:clear" : `note:${next.next}`); },
    noted: async () => note,
    sleep: async () => { listed = false; claims = []; },
    now: () => t,
    say: () => {},
  };
  return {
    ...base, ...over, calls,
    setListed: (v: boolean) => { listed = v; },
    setClaims: (v: Claimant[] | "conflict") => { claims = v; },
  };
}

describe("switchManager", () => {
  it("prints the plan and changes nothing on a dry run", async () => {
    const w = world();
    const out = await switchManager({ direction: "session", name: "manager", dryRun: true, waitMs: 1_000 }, w);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    if (!out.ok) return;
    expect(out.lines.join("\n")).toContain(FOLDER);
    expect(out.lines.join("\n")).toContain(SID);
    expect(out.lines.join("\n")).toMatch(/dry run/i);
    expect(w.calls).toEqual([]);
  });

  it("refuses when the name has two claimants", async () => {
    const w = world({ claimants: async () => "conflict" });
    const out = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 1_000 }, w);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toMatch(/more than one claimant/);
    expect(w.calls).toEqual([]);
  });

  it("refuses an unknown session id", async () => {
    const w = world({
      claimants: async () => [{ kind: "window", workerId: "pc.3fa2c1d0.1", cwd: FOLDER, sessionId: null }],
    });
    const out = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 1_000 }, w);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toMatch(/session id/i);
    expect(w.calls).toEqual([]);
  });

  it("refuses a folder that does not exist", async () => {
    const w = world({ folderExists: async () => false });
    const out = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 1_000 }, w);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toMatch(/folder/i);
    expect(w.calls).toEqual([]);
  });

  it("refuses when the window is still listed after the wait, and does not create", async () => {
    const w = world();
    let t = 0;
    w.now = () => t;
    w.sleep = async (ms) => { t += ms; };
    const out = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 500 }, w);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toMatch(/still listed/);
    expect(w.calls.some(c => c.startsWith("create:"))).toBe(false);
  });

  it("moves a window to a session, and a second run does not create again", async () => {
    const w = world();
    let phase = 0;
    w.sleep = async () => {
      phase += 1;
      if (phase === 1) w.setClaims([]);
      else w.setClaims([sessionClaim()]);
      w.setListed(false);
    };
    const first = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 2_000 }, w);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(w.calls).toContain("hold");
    expect(w.calls).toContain(`create:${SID}:${FOLDER}`);
    expect(w.calls).toContain("release-queue");
    expect(w.calls.some(c => c.startsWith("release-session:"))).toBe(false);
    const before = w.calls.filter(c => c.startsWith("create:")).length;
    const second = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 2_000 }, w);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(w.calls.filter(c => c.startsWith("create:")).length).toBe(before);
  });

  it("moves a session back to a window", async () => {
    const w = world();
    w.setClaims([sessionClaim()]);
    let phase = 0;
    w.sleep = async () => {
      phase += 1;
      if (phase > 0) w.setClaims([windowClaim()]);
    };
    const out = await switchManager({ direction: "window", name: "manager", dryRun: false, waitMs: 2_000 }, w);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(w.calls).toContain(`release-session:${SID}`);
    expect(w.calls).toContain(`start:${SID}:${FOLDER}`);
    expect(w.calls.filter(c => c === "release-session:" + SID).length).toBe(1);
    expect(w.calls).toContain("release-queue");
  });

  it("continues a create after the window is already gone", async () => {
    const w = world();
    w.setClaims([]);
    w.setListed(false);
    await w.note({ name: "manager", cwd: FOLDER, sessionId: SID, next: "create" });
    w.calls.length = 0;
    let phase = 0;
    w.sleep = async () => {
      phase += 1;
      if (phase > 0) w.setClaims([sessionClaim()]);
    };
    const out = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 2_000 }, w);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(w.calls).toContain(`create:${SID}:${FOLDER}`);
  });
});
