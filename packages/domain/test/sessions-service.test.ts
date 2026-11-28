// Ship slice S4 and S6, the domain's half: the session runtime is one of Morndo's own services, so an Update may
// stop, swap and start it (RL13), and its health is judged like the others' (RL7): the Version it reports must be the
// target. The updater's own tests (apps/updater/test/sessions-*.test.ts) hold the rest.
import { describe, expect, it } from "vitest";
import { judgeHealth, parseVersion, UPDATE_SCOPE_SERVICES, updateTouches, type Version } from "../src/releases.ts";

const v = (s: string): Version => {
  const p = parseVersion(s);
  if (!p) throw new Error(`${s} did not parse`);
  return p;
};

describe("the sessions service is in Morndo's own scope (S4)", () => {
  it("UPDATE_SCOPE_SERVICES names hub, fleet, node and sessions, in that order", () => {
    expect([...UPDATE_SCOPE_SERVICES]).toEqual(["hub", "fleet", "node", "sessions"]);
  });

  it("an Update may touch it, and still refuses anything else", () => {
    expect(updateTouches(["node", "sessions"])).toEqual({ ok: true, value: ["node", "sessions"] });
    expect(updateTouches(["sessions", "tmux"])).toEqual({ ok: false, error: { outside: "tmux" } });
    expect(updateTouches(["morndo-sessiond"])).toEqual({ ok: false, error: { outside: "morndo-sessiond" } });
  });
});

describe("the sessions service is judged like the others (S6, RL7)", () => {
  const baseline = { sessions: ["ready"] };
  it("passes at the target Version with its check true", () => {
    expect(judgeHealth({ baseline, after: [{ service: "sessions", version: "0.5.0", checks: { ready: true } }], target: v("0.5.0") }))
      .toEqual({ ok: true, value: true });
  });
  it("a daemon still reporting the old Version is wrong_version, whatever its checks say", () => {
    expect(judgeHealth({ baseline, after: [{ service: "sessions", version: "0.1.0", checks: { ready: true } }], target: v("0.5.0") }))
      .toEqual({ ok: false, error: { service: "sessions", check: "wrong_version" } });
  });
  it("a daemon that does not answer is no_report", () => {
    expect(judgeHealth({ baseline, after: [], target: v("0.5.0") })).toEqual({ ok: false, error: { service: "sessions", check: "no_report" } });
  });
});
