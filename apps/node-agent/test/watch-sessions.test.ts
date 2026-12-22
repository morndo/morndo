// A node that watches more than one tmux session (policy.alsoWatch) on a real, isolated tmux server: the lanes of each are
// reported and steered, a session it does not watch stays out of reach, and a new lane still starts in policy.session.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_POLICY, loadPolicy, watchedSessions } from "../src/config.ts";
import { agentPaths } from "../src/paths.ts";
import { isolatedTmux, tempHome, until, type TestTmux } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const SHELL = "bash --norc --noprofile";
let home: { home: string; cleanup: () => void };
let t: TestTmux;
let h: Harness | null;
beforeEach(() => { home = tempHome(); t = isolatedTmux(); h = null; });
afterEach(async () => { h?.close(); await t.kill(); home.cleanup(); });

type Listed = { workerId: string; window: string };
const start = (alsoWatch?: string[]): Harness => {
  h = opsHarness({ home: home.home, socket: t.socket, ...(alsoWatch ? { policy: { alsoWatch } } : {}) });
  return h;
};
const listed = async (x: Harness): Promise<Listed[]> => {
  const r = await x.call("inventory.get", {});
  if (!r.ok) throw new Error(r.error.message);
  return (r.result as { panes: Listed[] }).panes;
};
const stampNow = () => t.tmux("show-options", "-gqv", "@morndo-server").trim().slice(0, 8);
const threeSessions = () => {
  t.tmux("new-session", "-d", "-s", "main", "-n", "api", SHELL);
  t.tmux("new-session", "-d", "-s", "crew", "-n", "docs", SHELL);
  t.tmux("new-session", "-d", "-s", "private", "-n", "diary", SHELL);
};

describe("a node that watches more than one tmux session", () => {
  it("reports only policy.session without alsoWatch", async () => {
    threeSessions();
    expect((await listed(start())).map(p => p.window)).toEqual(["api"]);
  });

  it("reports the lanes of every watched session, policy.session first, and no other session's", async () => {
    threeSessions();
    expect((await listed(start(["crew"]))).map(p => p.window)).toEqual(["api", "docs"]);
  });

  it("reports what is there when a watched session does not exist", async () => {
    t.tmux("new-session", "-d", "-s", "crew", "-n", "docs", SHELL);
    expect((await listed(start(["crew", "absent"]))).map(p => p.window)).toEqual(["docs"]);
  });

  it("reports a window linked into two watched sessions once", async () => {
    threeSessions();
    t.tmux("link-window", "-d", "-s", "=main:api", "-t", "=crew:");
    expect((await listed(start(["crew"]))).map(p => p.window)).toEqual(["api", "docs"]);
  });

  it("types into and draws a lane of a second watched session", async () => {
    threeSessions();
    const x = start(["crew"]);
    const docs = (await listed(x)).find(p => p.window === "docs");
    if (!docs) throw new Error("docs is not reported");
    expect(await x.call("pane.keys", { workerId: docs.workerId, data: "echo reached-$((6*7))\r", expect: { server: stampNow(), window: "docs" } }))
      .toMatchObject({ ok: true, result: { ok: true } });
    expect(await until(async () => {
      const f = await x.call("pane.frame", { workerId: docs.workerId });
      return f.ok && JSON.stringify(f.result).includes("reached-42");
    })).toBe(true);
  });

  it("never types into or draws a pane of a session it does not watch", async () => {
    threeSessions();
    const x = start(["crew"]);
    await listed(x);
    const pane = t.tmux("list-panes", "-t", "=private:diary", "-F", "#{pane_id}").trim().slice(1);
    const workerId = `pc.${stampNow()}.${pane}`;
    expect(await x.call("pane.keys", { workerId, data: "x", expect: { server: stampNow(), window: "diary" } }))
      .toMatchObject({ ok: false, error: { code: "no_pane", executed: "no" } });
    expect(await x.call("pane.frame", { workerId })).toMatchObject({ ok: true, result: { frame: null } });
  });

  it("refuses a new lane whose name a second watched session already uses", async () => {
    threeSessions();
    const x = start(["crew"]);
    await listed(x);
    expect(await x.call("lane.start", { name: "docs", cwd: home.home }, { key: "k-docs" })).toMatchObject({ ok: false, error: { code: "name_taken" } });
  });
});

describe("policy.alsoWatch", () => {
  const parse = (policy: unknown) => {
    const file = agentPaths(home.home).policyFile;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(policy));
    return loadPolicy(file);
  };

  it("is empty by default, and the watched sessions start with policy.session", () => {
    expect(DEFAULT_POLICY.alsoWatch).toEqual([]);
    expect(watchedSessions(parse({}))).toEqual(["main"]);
    expect(watchedSessions(parse({ session: "work", alsoWatch: ["crew", "night"] }))).toEqual(["work", "crew", "night"]);
  });

  it.each([
    ["not a list", "crew"], ["a bad name", ["cr:ew"]], ["an empty name", [""]], ["not a string", [7]],
    ["policy.session itself", ["main"]], ["a name twice", ["crew", "crew"]],
    ["more than eight", ["a", "b", "c", "d", "e", "f", "g", "h", "i"]],
  ])("refuses %s", (_what, alsoWatch) => {
    expect(() => parse({ alsoWatch })).toThrow(/alsoWatch must be/);
  });
});
