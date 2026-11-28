// S22: an update judges every service the target ships. A service the baseline does not name (it is new in
// this Version) must still answer at the target's version, and a check it reports must pass.
import { describe, expect, it } from "vitest";
import { judgeHealth, parseVersion } from "../src/releases.ts";

describe("a service an update adds is judged (S22)", () => {
  it("a report the baseline does not name fails when it is another version", () => {
    const target = parseVersion("0.2.0");
    if (target === null) throw new Error("0.2.0");
    const judged = judgeHealth({
      baseline: { hub: ["ready"] },
      after: [
        { service: "hub", version: "0.2.0", checks: { ready: true } },
        { service: "sessions", version: "9.9.9", checks: { ready: true } },
      ],
      target,
    });
    expect(judged.ok).toBe(false);
    if (judged.ok) return;
    expect(judged.error).toEqual({ service: "sessions", check: "wrong_version" });
  });
});
