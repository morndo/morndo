// The switch's operation keys are unique per trip, so window, session, window, session all act.
// A repeated key within one trip still answers once.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_OPS } from "../src/config.ts";
import { openAgentDb } from "../src/db/open.ts";
import { DoneKeys } from "../src/ops/done-keys.ts";
import { OpExecutor, effect, ok } from "../src/ops/executor.ts";
import { switchManager, type SwitchNote, type SwitchWorld } from "../src/manager-switch.ts";

const SID = "c0ffee00-0000-4000-8000-000000000001";
const FOLDER = "/work/harbor";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function stepKey(step: "session" | "release" | "window", sessionId: string, trip: string): string {
  return trip ? `node:manager-${step}-${sessionId}-${trip}` : `node:manager-${step}-${sessionId}`;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), "morndo-trip-"));
  dirs.push(dir);
  const adb = openAgentDb(join(dir, "agent.db"));
  const keys = new DoneKeys(adb.db);
  let window = true;
  let session = false;
  let publish = true;
  const ran: string[] = [];
  const used: string[] = [];
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const x = new OpExecutor({
    ops: {
      "session.create": effect<"session.create">((a) => `session:${a.title}`, async (a) => {
        ran.push("create"); session = publish;
        const sessionId = a.resume ?? "";
        return ok<"session.create">({ sessionId, laneId: `pc.session.${sessionId}` });
      }),
      "session.remove": effect<"session.remove">((a) => `session:${a.sessionId}`, async () => {
        ran.push("release"); session = false;
        return ok<"session.remove">({ ok: true });
      }),
      "lane.start": effect<"lane.start">((a) => `lane:${a.name}`, async () => {
        ran.push("start"); window = true;
        return ok<"lane.start">({ workerId: "pc.3fa2c1d0.2" });
      }),
    },
    allowed: new Set(ALL_OPS), doneKeys: keys, invVersion: () => 0, log: quiet,
  });
  let n = 0;
  const op = async (name: string, args: object, key: string) => {
    used.push(key);
    return x.handle({ id: `r${++n}`, op: name, args, timeoutMs: 5000, key }) as Promise<Record<string, unknown>>;
  };
  let t = 0;
  let note: SwitchNote | null = null;
  const tripOf = (a: object) => {
    const trip = (a as { trip?: unknown }).trip;
    return typeof trip === "string" ? trip : "";
  };
  const box: SwitchWorld = {
    say: () => {},
    now: () => t,
    sleep: async (ms: number) => { t += ms; window = false; },
    claimants: async () => (window && session ? "conflict" : window
      ? [{ kind: "window", workerId: "pc.3fa2c1d0.1", cwd: FOLDER, sessionId: SID }]
      : session ? [{ kind: "session", workerId: `pc.session.${SID}`, sessionId: SID, cwd: FOLDER }] : []),
    windowListed: async () => window,
    folderExists: async () => true,
    hold: async () => {},
    releaseQueue: async () => {},
    createSession: async (a) => {
      const v = await op("session.create", { as: { personId: "owner" }, title: a.title, cwd: a.cwd, engine: "claude", resume: a.resume }, stepKey("session", a.resume, tripOf(a)));
      return v.ok === true ? { ok: true as const, sessionId: (v.result as { sessionId: string }).sessionId } : { ok: false as const, message: "create refused" };
    },
    releaseSession: async (a) => {
      const v = await op("session.remove", { as: { personId: "owner" }, sessionId: a.sessionId, release: true }, stepKey("release", a.sessionId, tripOf(a)));
      return v.ok === true ? { ok: true as const } : { ok: false as const, message: "release refused" };
    },
    startWindow: async (a) => {
      const v = await op("lane.start", { name: a.name, cwd: a.cwd, resume: a.resume }, stepKey("window", a.resume, tripOf(a)));
      return v.ok === true ? { ok: true as const } : { ok: false as const, message: "start refused" };
    },
    note: async (next) => { note = next; },
    noted: async () => note,
  };
  return {
    box, ran, used, adb, close: () => adb.close(),
    flags: () => ({ window, session }),
    setWindowGone() { window = false; },
    setSessionClaimant() { window = false; session = true; },
    hideSession() { publish = false; },
  };
}

describe("switch trips", () => {
  it("acts on window, session, window, and session again", async () => {
    const w = world();
    try {
      const creates: number[] = [];
      for (const direction of ["session", "window", "session"] as const) {
        w.ran.length = 0;
        const out = await switchManager({ direction, name: "manager", dryRun: false, waitMs: 2_000 }, w.box);
        expect(out.ok, JSON.stringify(out)).toBe(true);
        if (direction === "session") creates.push(w.ran.filter(step => step === "create").length);
      }
      expect(creates).toEqual([1, 1]);
      expect(w.flags()).toEqual({ window: false, session: true });
      const sessionKeys = w.used.filter(key => key.includes("manager-session-"));
      expect(sessionKeys).toHaveLength(2);
      expect(sessionKeys[0]).not.toBe(sessionKeys[1]);
    } finally { w.close(); }
  });

  it("answers a repeated key once within one trip", async () => {
    const w = world();
    try {
      w.hideSession();
      let follow = false;
      let t = 0;
      w.box.now = () => t;
      w.box.sleep = async (ms: number) => {
        t += ms;
        w.flags();
        if (follow) w.setSessionClaimant();
        else w.setWindowGone();
      };
      const first = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 200 }, w.box);
      expect(first.ok).toBe(false);
      expect(w.ran.filter(step => step === "create")).toEqual(["create"]);
      follow = true;
      w.ran.length = 0;
      const second = await switchManager({ direction: "session", name: "manager", dryRun: false, waitMs: 2_000 }, w.box);
      expect(second.ok, JSON.stringify(second)).toBe(true);
      expect(w.ran.filter(step => step === "create")).toHaveLength(0);
      const sessionKeys = w.used.filter(key => key.includes("manager-session-"));
      expect(sessionKeys.length).toBeGreaterThanOrEqual(2);
      expect(sessionKeys[0]).toBe(sessionKeys[1]);
      expect(sessionKeys[0]).toMatch(new RegExp(`^node:manager-session-${SID}-`));
    } finally { w.close(); }
  });
});
