// Creating a session titled manager while a tmux window of that name is listed is refused before the daemon.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EffectContext } from "../src/ops/executor.ts";
import { daemonAt, scripted, stopScripted, type RpcCall } from "./scripted-sessiond.ts";

const AS = { personId: "ada-lane" };
const CTX: EffectContext = { ready: () => null, remainingMs: () => 4000, key: "hub:m1" };

describe("session.create of a protected title", () => {
  let calls: RpcCall[] = [];
  afterEach(stopScripted);

  async function create(windows: readonly string[], title = "manager") {
    const rig = await scripted();
    calls = rig.calls;
    const daemon = daemonAt(rig.path, { protected: ["manager"], windows: () => windows });
    const work = realpathSync(mkdtempSync(join(tmpdir(), "mgr-work-")));
    const op = daemon.ops()["session.create"];
    if (!op) throw new Error("session.create");
    const out = await op.run({ as: AS, title, cwd: work, engine: "claude" }, CTX);
    return out;
  }

  it("is refused while a window of that name is listed, and the daemon is not asked", async () => {
    const out = await create(["manager"]);
    expect(out.ok, JSON.stringify(out)).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe("lane_conflict");
    expect(calls.map(c => c.method)).toEqual([]);
  });

  it("is refused when no window is listed, unless the switch on this machine is creating it", async () => {
    const out = await create([]);
    expect(out.ok, JSON.stringify(out)).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe("denied");
    expect(calls.map(c => c.method)).toEqual([]);
  });
});
