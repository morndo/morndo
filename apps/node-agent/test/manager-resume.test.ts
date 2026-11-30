// session.create carries resume through to the daemon as claude.resume, and the session starts in the given folder.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OP_ARGS, parseBody } from "@morndo/protocol";
import type { EffectContext } from "../src/ops/executor.ts";
import { daemonAt, scripted, stopScripted } from "./scripted-sessiond.ts";

const AS = { personId: "ada-lane" };
const RESUME = "c0ffee00-0000-4000-8000-000000000001";
const CTX: EffectContext = { ready: () => null, remainingMs: () => 4000, key: "hub:resume" };

describe("session.create resume", () => {
  afterEach(stopScripted);

  it("keeps resume on the op, and the daemon is asked to resume in the given folder", async () => {
    const parsed = parseBody(OP_ARGS["session.create"], {
      as: AS, title: "notes", cwd: "/work/lane", engine: "claude", resume: RESUME,
    });
    expect(parsed?.resume).toBe(RESUME);

    const rig = await scripted();
    const daemon = daemonAt(rig.path, { protected: ["manager"], windows: () => [] });
    const work = realpathSync(mkdtempSync(join(tmpdir(), "mgr-work-")));
    const create = daemon.ops()["session.create"];
    if (!create) throw new Error("session.create");
    const out = await create.run(
      { as: AS, title: "notes", cwd: work, engine: "claude", resume: RESUME }, CTX,
    );
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const created = rig.calls.find(c => c.method === "session.create");
    expect(created?.params.cwd).toBe(work);
    expect(created?.params.claude).toMatchObject({ resume: RESUME });
  });
});
