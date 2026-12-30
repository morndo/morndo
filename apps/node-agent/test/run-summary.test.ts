import { mkdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isolatedTmux, tempHome, type TestTmux } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

vi.mock("node:fs/promises", { spy: true });
const calls = vi.hoisted(() => ({
  open: vi.fn<(path: string) => void>(),
  opened: vi.fn<(path: string, fh: import("node:fs/promises").FileHandle) => void>(),
}));
vi.mock("../src/ops/node-files.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/ops/node-files.ts")>();
  return {
    ...actual,
    nodeOpener: (options: Parameters<typeof actual.nodeOpener>[0]) => {
      const open = actual.nodeOpener(options);
      return async (path: string) => {
        calls.open(path);
        const result = await open(path);
        if (result.ok) calls.opened(path, result.fh);
        return result;
      };
    },
  };
});

const sid = "11111111-1111-4111-8111-111111111111";
const otherSid = "22222222-2222-4222-8222-222222222222";
const shell = "sleep 600";
let home: ReturnType<typeof tempHome>;
let tmux: TestTmux;
let h: Harness;
let repo: string;
let runs: string;

beforeEach(() => {
  calls.open.mockReset();
  calls.opened.mockReset();
  vi.clearAllMocks();
  home = tempHome();
  tmux = isolatedTmux();
  h = opsHarness({ home: home.home, socket: tmux.socket });
  repo = join(realpathSync(home.home), "sample-repo");
  runs = join(repo, ".keryx/runs");
  mkdirSync(join(repo, ".git"), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  h.close();
  await tmux.kill();
  home.cleanup();
});

function put(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
  return path;
}
function summary(slug: string, fields: Record<string, unknown> = {}, root = runs) {
  return put(join(root, slug, "summary.json"), JSON.stringify({
    v: 1, slug, repo: "sample-repo", lane: { sessionId: null, pane: "%0" }, updatedAt: new Date(Date.now() + 5000).toISOString(),
    size: "small", steps: [], checks: [], review: null, qa: false, report: null, finished: null, waiting: 0,
    ...fields,
  }));
}
function start(cwd = repo) {
  tmux.tmux("new-session", "-d", "-s", "main", "-n", "sample-build", "-c", cwd, shell);
}

it("resolves the main checkout from a linked worktree and chooses the newest matching session", async () => {
  const tree = join(home.home, "sample-tree");
  const admin = join(repo, ".git/worktrees/sample-tree");
  put(join(tree, ".git"), "gitdir: ../sample-repo/.git/worktrees/sample-tree\n");
  put(join(admin, "commondir"), "../..\n");
  put(join(admin, "gitdir"), join(tree, ".git") + "\n");
  mkdirSync(join(tree, "src"));
  start(join(tree, "src"));
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-neighbor", "-c", repo, shell);
  const pid = Number(tmux.tmux("display-message", "-p", "-t", "%0", "#{pane_pid}"));
  put(join(home.home, ".claude/sessions", `${pid}.json`), JSON.stringify({ tmux: "main:@0.%0", pid, sessionId: sid }));
  summary("older", { lane: { sessionId: sid, pane: "%0" }, updatedAt: new Date(Date.now() - 3000).toISOString() });
  summary("current", { lane: { sessionId: sid, pane: "%7" }, updatedAt: new Date().toISOString() });
  summary("other-session", { lane: { sessionId: otherSid, pane: "%1" } });
  summary("pane-only", { lane: { sessionId: null, pane: "%0" } });
  const reply = await h.call("inventory.get", {});
  expect(reply).toMatchObject({ ok: true, result: { panes: [
    { window: "sample-build", sessionId: sid, run: { slug: "current" } }, { window: "sample-neighbor" },
  ] } });
  expect(h.inventory.last().panes[1]).not.toHaveProperty("run");
});

it("only falls back to a pane number for files newer than the pane process", async () => {
  start();
  const old = summary("old-pane", { updatedAt: new Date(Date.now() - 60_000).toISOString() });
  utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  summary("other-session", { lane: { sessionId: otherSid, pane: "%0" } });
  const fresh = summary("fresh-pane", { lane: { pane: "%1" } });
  const later = new Date(Date.now() + 5000);
  utimesSync(fresh, later, later);
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-fresh", "-c", repo, shell);
  const { panes } = await h.inventory.refresh();
  expect(panes[0]).not.toHaveProperty("run");
  expect(panes[1]).toHaveProperty("run.slug", "fresh-pane");
});

it("skips unsafe, oversize, malformed and unknown files and projects only bounded redacted fields", async () => {
  start();
  const path = summary("sample-run", {
    steps: [
      ...Array.from({ length: 13 }, (_, i) => ({ state: "done", name: `Finished ${i}`, note: "" })),
      { state: "running", name: "Build", note: "First\nAPI_TOKEN=sample-value\u2028next" },
      { state: "todo", name: "Pack", note: "é".repeat(240) },
    ],
    checks: Array.from({ length: 6 }, (_, i) => ({ kind: "check", text: `Sample check ${i}`, result: "passed", at: new Date().toISOString() })),
    report: "sample-report.md",
  });
  const later = new Date(Date.now() + 5000);
  utimesSync(path, later, later);
  const outside = summary("outside", {}, join(home.home, "sample-outside"));
  mkdirSync(join(runs, "file-link"));
  symlinkSync(outside, join(runs, "file-link/summary.json"));
  symlinkSync(dirname(outside), join(runs, "folder-link"));
  symlinkSync(dirname(path), join(runs, "inside-link"));
  mkdirSync(join(runs, "directory/summary.json"), { recursive: true });
  put(join(runs, "broken/summary.json"), "{");
  summary("future-version", { v: 2 });
  summary("invalid", { lane: { sessionId: 7, pane: "%0" } });
  put(join(runs, "large/summary.json"), " ".repeat(32 * 1024 + 1));
  const { panes } = await h.inventory.refresh();
  const run = (panes[0] as { run?: Record<string, unknown> } | undefined)?.run;
  expect.soft(run).toMatchObject({
    slug: "sample-run",
    steps: [
      ...Array.from({ length: 10 }, (_, i) => ({ name: `Finished ${i + 3}` })),
      { name: "Build", note: "First API_TOKEN=[redacted] next" }, { name: "Pack", note: "é".repeat(160) },
    ],
    checks: [2, 3, 4, 5].map(i => ({ text: `Sample check ${i}` })),
  });
  expect(run ?? {}).not.toHaveProperty("repo");
  expect(run ?? {}).not.toHaveProperty("report");
  expect(calls.open.mock.calls.map(([p]) => p).sort()).toEqual([
    "broken", "future-version", "invalid", "sample-run",
  ].map(name => join(runs, name, "summary.json")));
});

it("shares one scan across panes, skips old files and only opens changed files on a later scan", async () => {
  const elapsed = vi.spyOn(performance, "now");
  const tick = Math.ceil(performance.now());
  elapsed.mockReturnValue(tick);
  start();
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-neighbor", "-c", repo, shell);
  const paths = Array.from({ length: 4 }, (_, i) => summary(`sample-${i}`));
  const old = new Date(Date.now() - 15 * 86_400_000);
  utimesSync(summary("old"), old, old);
  const scans = () => vi.mocked(fs.readdir).mock.calls.filter(([p]) => p === runs).length;
  const stats = () => vi.mocked(fs.lstat).mock.calls.filter(([p]) => typeof p === "string" && p.startsWith(runs) && p.endsWith("/summary.json")).length;

  await h.inventory.refresh();
  expect.soft([scans(), stats(), calls.open.mock.calls.length]).toEqual([1, 5, 4]);
  elapsed.mockReturnValue(tick + 14_999);
  await h.inventory.refresh();
  expect.soft([scans(), stats(), calls.open.mock.calls.length]).toEqual([1, 5, 4]);

  const changedAt = new Date(Date.now() + 5000);
  utimesSync(paths[0]!, changedAt, changedAt);
  const sameTime = (await fs.stat(paths[1]!)).mtime;
  summary("sample-1", { waiting: 10 });
  utimesSync(paths[1]!, sameTime, sameTime);
  elapsed.mockReturnValue(tick + 15_000);
  await h.inventory.refresh();
  expect.soft([scans(), stats(), calls.open.mock.calls.length]).toEqual([2, 10, 6]);
  expect(calls.open.mock.calls.slice(4).map(([p]) => p).sort()).toEqual(paths.slice(0, 2));
});

it("keeps all unfinished steps ahead of done steps when the JSON byte budget is tight", async () => {
  start();
  const detail = '"🌱'.repeat(160);
  const path = summary("large-run", {
    steps: Array.from({ length: 16 }, (_, i) => ({ state: i < 12 ? "todo" : "done", name: `Step ${i}`, note: detail })),
    checks: Array.from({ length: 4 }, () => ({ kind: "qa", text: detail, result: detail, at: new Date().toISOString() })),
  });
  const later = new Date(Date.now() + 5000);
  utimesSync(path, later, later);
  const pane = (await h.inventory.refresh()).panes[0] as { run?: unknown } | undefined;
  expect(pane?.run).toMatchObject({ steps: Array.from({ length: 12 }, (_, i) => ({ name: `Step ${i}`, state: "todo" })) });
  expect(Buffer.byteLength(JSON.stringify(pane?.run))).toBeLessThanOrEqual(3 * 1024);
});

it("reports a pane-only run with null size, review, report and finish", async () => {
  start();
  const path = summary("sample-unmeasured", { size: null });
  const later = new Date(Date.now() + 5000);
  utimesSync(path, later, later);
  const { panes } = await h.inventory.refresh();
  expect(panes[0]).toHaveProperty("run", {
    slug: "sample-unmeasured", size: null, updatedAt: expect.any(String),
    steps: [], checks: [], review: null, finished: null, waiting: 0,
  });
});

it("keeps each session's run on its own pane in a shared checkout", async () => {
  start();
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-neighbor", "-c", repo, shell);
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-untracked", "-c", repo, shell);
  const noRunSid = "33333333-3333-4333-8333-333333333333";
  for (const [index, sessionId] of [sid, otherSid, noRunSid].entries()) {
    const pane = `%${index}`;
    const pid = Number(tmux.tmux("display-message", "-p", "-t", pane, "#{pane_pid}"));
    put(join(home.home, ".claude/sessions", `${pid}.json`), JSON.stringify({ tmux: `main:@${index}.${pane}`, pid, sessionId }));
  }
  summary("sample-first", { lane: { sessionId: sid, pane: "%1" }, updatedAt: "2026-02-04T12:05:00Z" });
  summary("sample-newer", { lane: { sessionId: otherSid, pane: "%2" }, updatedAt: "2026-02-04T12:06:00Z" });

  const { panes } = await h.inventory.refresh();
  expect(panes).toMatchObject([
    { sessionId: sid, run: { slug: "sample-first" } },
    { sessionId: otherSid, run: { slug: "sample-newer" } },
    { sessionId: noRunSid },
  ]);
  expect(panes[2]).not.toHaveProperty("run");
});

it("retries an unreadable or moving file on the next scan and keeps a stable parse failure cached", async () => {
  const elapsed = vi.spyOn(performance, "now");
  const tick = Math.ceil(performance.now());
  elapsed.mockReturnValue(tick);
  start();
  const at = new Date(Date.now() + 5000);
  const retry = summary("sample-retry", { updatedAt: at.toISOString() });
  const moving = summary("sample-moving", { updatedAt: new Date(at.getTime() + 1000).toISOString() });
  const malformed = put(join(runs, "sample-broken/summary.json"), "{");
  for (const path of [retry, moving]) utimesSync(path, at, at);

  calls.open.mockImplementation(path => { if (path === retry) throw new Error("sample read refusal"); });
  calls.opened.mockImplementation((path, fh) => {
    if (path !== moving) return;
    const read = fh.read.bind(fh);
    vi.spyOn(fh, "read").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      writeFileSync(path, readFileSync(path, "utf8").replace('"small"', '"large"'));
      utimesSync(path, at, at);
      return result;
    });
  });
  const first = await h.inventory.refresh();
  expect.soft(first.panes[0]).not.toHaveProperty("run");

  calls.open.mockReset();
  calls.opened.mockReset();
  elapsed.mockReturnValue(tick + 15_000);
  const second = await h.inventory.refresh();
  expect.soft(calls.open.mock.calls.map(([path]) => path).sort()).toEqual([moving, retry].sort());
  expect.soft(second.panes[0]).toMatchObject({ run: { slug: "sample-moving", size: "large" } });

  calls.open.mockClear();
  put(malformed, "{}");
  elapsed.mockReturnValue(tick + 30_000);
  await h.inventory.refresh();
  expect(calls.open.mock.calls.map(([path]) => path)).toEqual([malformed]);
});

it("reports recent changes from the same opens and uses every current check", async () => {
  start();
  const at = new Date(Date.now() + 5000);
  const old = new Date(Date.now() - 15 * 86_400_000);
  const pull = { number: 7, url: "https://github.com/sample-owner/sample-repo/pull/7", at: at.toISOString() };
  const path = summary("pack-sample", {
    pull, title: "Pack\nAPI_TOKEN=sample-value", qa: true,
    checks: [
      { kind: "check", text: "Sample build", result: "failed", at: at.toISOString() },
      ...Array.from({ length: 5 }, (_, i) => ({ kind: "check", text: `Sample suite ${i}`, result: "passed", at: at.toISOString() })),
    ],
  });
  utimesSync(path, at, at);
  const unbound = summary("label-sample", {
    lane: {}, pull: { ...pull, number: 8, url: "https://sample-user@github.com/sample-owner/sample-repo/pull/8" },
    updatedAt: at.toISOString(), waiting: 2,
  });
  const stale = summary("stale-sample", { lane: {}, pull: { ...pull, number: 9, url: null } });
  utimesSync(stale, old, old);
  const broken = put(join(runs, "broken/summary.json"), "{");
  const legacy = summary("legacy-sample", { lane: {} });
  const snapshot = await h.inventory.refresh();
  expect(snapshot).toMatchObject({
    panes: [{ run: { slug: "pack-sample" } }],
    changes: expect.arrayContaining([
      expect.objectContaining({
        repo: "sample-repo", slug: "pack-sample", number: 7, url: pull.url, openedAt: pull.at,
        workerId: snapshot.panes[0]?.workerId, tests: "failed", title: "Pack API_TOKEN=[redacted]", qa: true,
      }),
      expect.objectContaining({ slug: "label-sample", number: 8, url: null, workerId: null, title: null, waiting: 2 }),
    ]),
  });
  expect(snapshot).toHaveProperty("changes.length", 2);
  expect(calls.open.mock.calls.map(([p]) => p).sort()).toEqual([path, unbound, broken, legacy].sort());
});

it("sorts recent changes by update time, limits the list and keeps large text within the wire budget", async () => {
  start();
  for (let i = 0; i < 63; i++) {
    const at = new Date(Date.now() - (63 - i) * 1000).toISOString();
    summary(`sample-${i}`, {
      lane: {}, updatedAt: at, title: "🪁".repeat(240), pull: { number: i + 1, at, url: null },
      finished: { at, head: "abcdef12", text: "🪁".repeat(240) },
    });
  }
  const snapshot = await h.inventory.refresh();
  expect(snapshot).toHaveProperty("changes.length", 60);
  expect(snapshot.changes.map(change => change.number)).toEqual(Array.from({ length: 60 }, (_, i) => 63 - i));
  for (const change of snapshot.changes) {
    expect(Buffer.byteLength(JSON.stringify(change))).toBeLessThanOrEqual(1024);
    expect(Array.from(change.finished?.text ?? "")).not.toHaveLength(0);
    expect(Array.from(change.finished?.text ?? "").length).toBeLessThanOrEqual(160);
  }
});

it("attributes every change of the exact session and keeps its newest pane run", async () => {
  start();
  const pid = Number(tmux.tmux("display-message", "-p", "-t", "%0", "#{pane_pid}"));
  put(join(home.home, ".claude/sessions", `${pid}.json`), JSON.stringify({ tmux: "main:@0.%0", pid, sessionId: sid }));

  const before = Date.now() - 60_000;
  for (const number of [1, 2, 3, 4]) {
    const at = new Date(number === 4 ? Date.now() + 4000 : before + number * 1000);
    const lane = number === 4 ? { sessionId: otherSid, pane: "%0" } : { sessionId: sid, pane: "%7" };
    const path = summary(`sample-change-${number}`, { lane, updatedAt: at.toISOString(), pull: { number, at: at.toISOString(), url: null } });
    utimesSync(path, at, at);
  }

  const fresh = new Date(Date.now() + 5000);
  const at = fresh.toISOString();
  const fallback = summary("sample-pane-only", { updatedAt: at, pull: { number: 5, at, url: null } });
  utimesSync(fallback, fresh, fresh);

  const otherRepo = join(dirname(repo), "sample-reports");
  mkdirSync(join(otherRepo, ".git"), { recursive: true });
  tmux.tmux("new-window", "-d", "-t", "=main:", "-n", "sample-reports", "-c", otherRepo, shell);
  const earlier = new Date(before).toISOString();
  summary("sample-earlier-checkout", {
    repo: "sample-reports", lane: { sessionId: sid, pane: "%7" }, updatedAt: earlier,
    pull: { number: 6, at: earlier, url: null },
  }, join(otherRepo, ".keryx/runs"));

  const { panes, changes } = await h.inventory.refresh();
  expect(panes).toMatchObject([{ sessionId: sid, run: { slug: "sample-change-3" } }, { window: "sample-reports" }]);
  expect(panes[1]).not.toHaveProperty("run");
  const workerId = panes[0]!.workerId;
  expect(changes.map(change => [change.number, change.workerId])).toEqual([[5, workerId], [4, null], [3, workerId], [2, workerId], [1, workerId], [6, workerId]]);
});

it("checks file and update times for each pane-only change and shows the newest eligible run", async () => {
  start();
  const old = Date.now() - 60_000;
  const fresh = Date.now() + 5000;
  for (const [number, mtime, updated] of [
    [1, fresh, fresh], [2, fresh, fresh + 1000], [3, fresh, old], [4, old, fresh + 2000],
  ] as const) {
    const at = new Date(updated).toISOString();
    const path = summary(`sample-fallback-${number}`, { updatedAt: at, pull: { number, at, url: null } });
    utimesSync(path, new Date(mtime), new Date(mtime));
  }

  const { panes, changes } = await h.inventory.refresh();
  expect(panes).toMatchObject([{ run: { slug: "sample-fallback-2" } }]);
  const workerId = panes[0]!.workerId;
  expect(changes.map(change => [change.number, change.workerId])).toEqual([[4, null], [2, workerId], [1, workerId], [3, null]]);
});
