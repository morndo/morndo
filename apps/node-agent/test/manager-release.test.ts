// On a protected title, stop and remove stay denied. A release from the fleet is refused, and the
// daemon is not asked to stop or remove the session.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OP_ARGS, parseBody } from "@morndo/protocol";
import type { EffectContext } from "../src/ops/executor.ts";
import { daemonAt, scripted, stopScripted } from "./scripted-sessiond.ts";

const AS = { personId: "ada-lane" };
const ctx = (key: string): EffectContext => ({ ready: () => null, remainingMs: () => 4000, key });

describe("a protected session's remove", () => {
  afterEach(stopScripted);

  it("stays denied without release, and refuses a release the fleet forwarded", async () => {
    const parsed = parseBody(OP_ARGS["session.remove"], { as: AS, sessionId: "11111111-1111-4111-8111-111111111111", release: true });
    expect(parsed?.release).toBe(true);

    const rig = await scripted();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "mgr-home-")));
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const work = realpathSync(mkdtempSync(join(tmpdir(), "mgr-work-")));
    const resume = "11111111-1111-4111-8111-111111111111";
    writeFileSync(join(stateDir, "manager-switch.json"), JSON.stringify({
      name: "manager", cwd: work, sessionId: resume, next: "create", trip: "trip-1",
    }), { mode: 0o600 });
    const daemon = daemonAt(rig.path, { protected: ["manager"], windows: () => [], home, stateDir });
    const ops = daemon.ops();
    const create = ops["session.create"];
    const stop = ops["session.stop"];
    const remove = ops["session.remove"];
    if (!create || !stop || !remove) throw new Error("session ops");
    const made = await create.run({ as: AS, title: "manager", cwd: work, engine: "claude", resume }, ctx("hub:make"));
    expect(made.ok, JSON.stringify(made)).toBe(true);
    if (!made.ok) return;
    const sessionId = made.result.sessionId;
    const stopped = await stop.run({ as: AS, sessionId }, ctx("hub:stop"));
    expect(stopped.ok).toBe(false);
    if (!stopped.ok) expect(stopped.error.code).toBe("denied");
    const removed = await remove.run({ as: AS, sessionId }, ctx("hub:remove"));
    expect(removed.ok).toBe(false);
    if (!removed.ok) expect(removed.error.code).toBe("denied");
    const before = rig.calls.filter(c => c.method === "session.remove").length;
    const released = await remove.run({ as: AS, sessionId, release: true }, ctx("fleet:release"));
    expect(released.ok).toBe(false);
    if (!released.ok) expect(released.error.code).toBe("not_allowed");
    expect(rig.calls.filter(c => c.method === "session.stop" || c.method === "session.remove")).toHaveLength(before);
  });
});
