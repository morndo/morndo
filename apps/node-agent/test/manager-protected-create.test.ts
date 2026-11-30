// A session titled with a protected name is made only by the switch, and releasing it does not kill the turn.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EffectContext } from "../src/ops/executor.ts";
import { daemonAt, scripted, stopScripted } from "./scripted-sessiond.ts";

const AS = { personId: "ada-lane" };
const RESUME = "11111111-1111-4111-8111-111111111111";
const ctx = (key: string): EffectContext => ({ ready: () => null, remainingMs: () => 4000, key });

describe("a protected title", () => {
  afterEach(stopScripted);

  it("is refused unless the switch on this machine is creating that session", async () => {
    const rig = await scripted();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "mgr-home-")));
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const daemon = daemonAt(rig.path, { protected: ["manager"], windows: () => [], home, stateDir });
    const work = realpathSync(mkdtempSync(join(tmpdir(), "mgr-work-")));
    const create = daemon.ops()["session.create"];
    if (!create || create.kind !== "effect") throw new Error("session.create");
    const cockpit = await create.run({ as: AS, title: "manager", cwd: work, engine: "claude" }, ctx("cockpit:make"));
    expect(cockpit.ok, JSON.stringify(cockpit)).toBe(false);
    if (!cockpit.ok) expect(cockpit.error.code).toBe("denied");
    expect(rig.calls.filter(c => c.method === "session.create")).toHaveLength(0);

    writeFileSync(join(stateDir, "manager-switch.json"), JSON.stringify({
      name: "manager", cwd: work, sessionId: RESUME, next: "create", trip: "trip-1",
    }), { mode: 0o600 });
    const switched = await create.run({ as: AS, title: "manager", cwd: work, engine: "claude", resume: RESUME }, ctx("node:manager-session"));
    expect(switched.ok, JSON.stringify(switched)).toBe(true);
  });

  it("releases the session with a stop that is not a kill", async () => {
    const rig = await scripted();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "mgr-home-")));
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const work = realpathSync(mkdtempSync(join(tmpdir(), "mgr-work-")));
    writeFileSync(join(stateDir, "manager-switch.json"), JSON.stringify({
      name: "manager", cwd: work, sessionId: RESUME, next: "create", trip: "trip-1",
    }), { mode: 0o600 });
    const daemon = daemonAt(rig.path, { protected: ["manager"], windows: () => [], home, stateDir });
    const create = daemon.ops()["session.create"];
    const remove = daemon.ops()["session.remove"];
    if (!create || create.kind !== "effect" || !remove || remove.kind !== "effect") throw new Error("session ops");
    const made = await create.run({ as: AS, title: "manager", cwd: work, engine: "claude", resume: RESUME }, ctx("node:manager-session"));
    expect(made.ok, JSON.stringify(made)).toBe(true);
    if (!made.ok) return;
    const released = await remove.run({ as: AS, sessionId: made.result.sessionId, release: true }, ctx("node:manager-release"));
    expect(released.ok, JSON.stringify(released)).toBe(true);
    const stop = rig.calls.find(c => c.method === "session.stop");
    expect(stop?.params.force).not.toBe(true);
    expect(rig.calls.some(c => c.method === "session.remove")).toBe(true);
  });
});
