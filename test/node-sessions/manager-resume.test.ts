// session.create with resume starts that conversation in the given folder. The node drops resume today,
// so the daemon's argv has no --resume and the session id is a new one.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AS, resumed, startOffice, untilRuns, type Office } from "./manager-office.ts";

const RESUME = "c0ffee00-0000-4000-8000-000000000001";

describe("a resumed manager session", () => {
  let office: Office;
  beforeAll(async () => { office = await startOffice(); });
  afterAll(async () => { await office?.stop(); });

  it("starts with --resume in the given folder, not a new folder under the lanes", async () => {
    const created = await office.ask("session.create", {
      as: AS, title: "notes", cwd: office.work, engine: "claude", resume: RESUME,
    }, "hub:resume");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = String((created.result as { sessionId?: string } | undefined)?.sessionId ?? "");
    expect(sessionId).toBe(RESUME);
    const runs = await untilRuns(office.daemon.logDir, sessionId, 1);
    const argv = runs[0]?.argv ?? [];
    expect(resumed(argv, RESUME), JSON.stringify(argv)).toBe(true);
    expect(runs[0]?.cwd).toBe(office.work);
    expect(runs[0]?.cwd ?? "").not.toContain("/Morndo/lanes");
  });
});
