// The edges of watching more than one tmux session (policy.alsoWatch), on a real, isolated tmux server: a stall, a lane
// moved during the read, a pane moved out of reach, a session whose name only begins like a watched one, and equal names.
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isolatedTmux, tempHome, until, type TestTmux } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";
import { lanePane } from "../src/ops/job-delivery.ts";

const SHELL = "bash --norc --noprofile";
let home: { home: string; cleanup: () => void };
let t: TestTmux;
let h: Harness;
const path = process.env.PATH;
beforeEach(() => { home = tempHome(); t = isolatedTmux(); h = opsHarness({ home: home.home, socket: t.socket, policy: { alsoWatch: ["crew"] } }); });
afterEach(async () => { process.env.PATH = path; h.close(); await t.kill(); home.cleanup(); });
const names = async () => {
  const r = await h.call("inventory.get", {});
  if (!r.ok) throw new Error(r.error.message);
  return (r.result as { panes: { workerId: string; window: string }[] }).panes;
};
const stamp = () => t.tmux("show-options", "-gqv", "@morndo-server").trim().slice(0, 8);
const two = () => {
  t.tmux("new-session", "-d", "-s", "main", "-n", "api", SHELL);
  t.tmux("new-session", "-d", "-s", "crew", "-n", "docs", SHELL);
};


// A tmux in front of the real one, first in PATH: `body` runs for every list-panes, with $REAL the real tmux.
const shim = (body: string) => {
  const real = execFileSync("bash", ["-c", "command -v tmux"]).toString().trim();
  writeFileSync(join(home.home, "tmux"), `#!/bin/bash\nREAL=${real}\nfor a in "$@"; do if [ "$a" = list-panes ]; then\n${body}\nfi; done\nexec "$REAL" "$@"\n`);
  chmodSync(join(home.home, "tmux"), 0o755);
  process.env.PATH = `${home.home}:${path}`;
};

it("a tmux that does not answer keeps the whole snapshot, both sessions' lanes", async () => {
  two();
  const before = await h.inventory.refresh();
  expect(before.panes.map(p => p.window)).toEqual(["api", "docs"]);
  shim("exit 0");
  await expect(h.inventory.refresh()).rejects.toThrow(/tmux/);
  expect(h.inventory.last().panes.map(p => p.window)).toEqual(["api", "docs"]);
  expect(h.inventory.invVersion).toBe(before.invVersion);
  rmSync(join(home.home, "tmux"));
  expect((await h.inventory.refresh()).panes.map(p => p.window)).toEqual(["api", "docs"]);
});

it("a lane moved between two watched sessions while they are read is not lost", async () => {
  two();
  await h.inventory.refresh();
  const moved = join(home.home, "moved");
  shim(`"$REAL" "$@"; r=$?; [ -e ${moved} ] || { touch ${moved}; "$REAL" -L ${t.socket} move-window -d -s =crew:docs -t =main:; }; exit $r`);
  const during = await h.inventory.refresh();
  expect(existsSync(moved)).toBe(true);
  expect(during.panes.map(p => p.window)).toEqual(["api", "docs"]);
  expect((await h.inventory.refresh()).panes.map(p => p.window)).toEqual(["api", "docs"]);
});

it("a pane moved to an unwatched session is out of reach at once", async () => {
  two();
  t.tmux("new-session", "-d", "-s", "private", "-n", "diary", SHELL);
  const docs = (await names()).find(p => p.window === "docs");
  if (!docs) throw new Error("docs is not reported");
  t.tmux("move-window", "-d", "-s", "=crew:docs", "-t", "=private:");
  expect(await h.call("pane.keys", { workerId: docs.workerId, data: "x", expect: { server: stamp(), window: "docs" } })).toMatchObject({ ok: false, error: { code: "no_pane", executed: "no" } });
  expect(await h.call("pane.frame", { workerId: docs.workerId })).toMatchObject({ ok: true, result: { frame: null } });
});

it("a session whose name only begins like a watched one stays out", async () => {
  two();
  t.tmux("new-session", "-d", "-s", "crew2", "-n", "near", SHELL);
  t.tmux("new-session", "-d", "-s", "main2", "-n", "nearer", SHELL);
  expect((await names()).map(p => p.window)).toEqual(["api", "docs"]);
  t.tmux("kill-session", "-t", "=crew");
  expect((await names()).map(p => p.window)).toEqual(["api"]);
});

it("lane.stop ends a lane of the second session, and only that one", async () => {
  two();
  await names();
  const r = await h.call("lane.stop", { name: "docs" }, { key: "k-stop" });
  expect(r).toMatchObject({ ok: true });
  await until(async () => (await names()).length === 1);
  expect((await names()).map(p => p.window)).toEqual(["api"]);
});

it("stops neither of two lanes with the same name in two watched sessions", async () => {
  t.tmux("new-session", "-d", "-s", "main", "-n", "docs", SHELL);
  t.tmux("new-session", "-d", "-s", "crew", "-n", "docs", SHELL);
  await names();
  const r = await h.call("lane.stop", { name: "docs" }, { key: "k-two" });
  expect(r).toMatchObject({ ok: false, error: { code: "bad_args" } });
  expect((await names()).length).toBe(2);
});

it("a new lane starts in policy.session", async () => {
  two();
  await names();
  const r = await h.call("lane.start", { name: "fresh", cwd: home.home }, { key: "k-new", timeoutMs: 20000 });
  expect(r).toMatchObject({ ok: true });
  expect(t.tmux("list-windows", "-t", "=main", "-F", "#{window_name}")).toContain("fresh");
}, 30000);

it("a job's notice finds its lane by name only when one lane has that name", () => {
  const lanes = [{ window: "api", pane: "%1" }, { window: "docs", pane: "%2" }, { window: "docs", pane: "%3" }];
  expect(lanePane(lanes, "api")).toBe("%1");
  expect(lanePane(lanes, "docs")).toBeNull();
  expect(lanePane(lanes, "gone")).toBeNull();
});

it("two watched sessions, one named like the other's beginning, each keep their lanes", async () => {
  two();
  t.tmux("new-session", "-d", "-s", "crew2", "-n", "near", SHELL);
  h.close();
  h = opsHarness({ home: home.home, socket: t.socket, policy: { alsoWatch: ["crew", "crew2"] } });
  expect((await names()).map(p => p.window)).toEqual(["api", "docs", "near"]);
});
