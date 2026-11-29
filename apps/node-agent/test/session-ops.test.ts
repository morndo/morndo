// Session ops on the node (ADR-0046, D2–D4). The executor is the fleet's request. The daemon is in-process. Each
// refusal below is the op's own code; today the executor answers unknown_op because the ops are not wired.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePolicy } from "../src/config.ts";
import type { Reply } from "../src/ops/executor.ts";
import { CHECK } from "../src/ops/args.ts";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";
import { tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const ADA = "ada-lane";
const BEA = "bea-cole";
const AS = { personId: ADA };
const SESSION_OPS = [
  "session.create", "session.list", "session.get", "session.send", "session.answer", "session.interrupt",
  "session.stop", "session.restart", "session.remove", "session.setModel", "session.setPermissionMode",
  "session.history", "session.item", "session.action", "session.input", "session.resize",
];

const stops: (() => Promise<void> | void)[] = [];
let snap: Record<string, string | undefined> = {};

beforeEach(() => {
  snap = { PATH: process.env.PATH, HOME: process.env.HOME, MORNDO_SESSIOND_SOCKET: process.env.MORNDO_SESSIOND_SOCKET };
});
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type World = { home: string; work: string; daemon: FakeSessiond; h: Harness; lanesRoot: string };

async function world(o: { refuse?: boolean; account?: string; lanesRoot?: string } = {}): Promise<World> {
  const { home, cleanup } = tempHome("morndo-sop-");
  const work = join(home, "work");
  const lanesRoot = o.lanesRoot === undefined ? join(home, "Morndo", "lanes") : join(home, o.lanesRoot);
  mkdirSync(work, { recursive: true });
  if (o.account) mkdirSync(join(home, ".claude-accounts", o.account), { recursive: true });
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  const daemon = await startFakeSessiond(join("/tmp", `sd-${randomBytes(3).toString("hex")}`, "s.sock"), { refuse: o.refuse === true });
  process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
  const h = opsHarness({
    home, socket: `s${randomBytes(3).toString("hex")}`,
    ...(o.lanesRoot !== undefined ? { policy: { lanesRoot } } : {}),
  });
  if (!o.refuse) {
    const listed = await daemon.direct("session.list", {});
    if (!listed || typeof listed !== "object" || !("sessions" in listed)) throw new Error("the in-process session daemon did not answer session.list");
  }
  stops.push(async () => { h.close(); await daemon.close(); cleanup(); });
  return { home, work, daemon, h, lanesRoot };
}

function createdCwd(daemon: FakeSessiond): string | null {
  const call = daemon.calls.find(c => c.method === "session.create");
  return typeof call?.params.cwd === "string" ? call.params.cwd : null;
}

function shown(reply: Reply): string {
  return JSON.stringify(reply);
}

function createArgs(work: string, over: Record<string, unknown> = {}) {
  return { as: AS, title: "notes", cwd: work, engine: "claude", ...over };
}

describe("session ops against the daemon", () => {
  it("checks every session op's arguments", async () => {
    const checkers = CHECK as Record<string, ((a: unknown) => unknown) | undefined>;
    expect(SESSION_OPS.filter(op => typeof checkers[op] !== "function")).toEqual([]);
    const check = checkers["session.create"];
    if (!check) return;
    const good = { as: AS, title: "notes", cwd: "/work/notes", engine: "claude" };
    expect(check(good)).not.toBeNull();
    expect(check({ ...good, title: "a\u0001b" })).toBeNull();
    expect(check({ ...good, title: "n".repeat(201) })).toBeNull();
    expect(check({ ...good, title: "" })).toBeNull();
  });

  it("opens one daemon connection per person and reuses it", async () => {
    const { daemon, h } = await world();
    const first = await h.call("session.list", { as: AS });
    expect(first.ok, shown(first)).toBe(true);
    const again = await h.call("session.list", { as: AS });
    expect(again.ok, shown(again)).toBe(true);
    expect(daemon.calls.filter(c => c.method === "initialize" && c.by === ADA)).toHaveLength(1);
    const other = await h.call("session.list", { as: { personId: BEA } });
    expect(other.ok, shown(other)).toBe(true);
    expect(daemon.calls.filter(c => c.method === "initialize" && c.by === BEA)).toHaveLength(1);
  });

  it("keeps at most 32 daemon connections and closes the least recently used", async () => {
    const { daemon, h } = await world();
    const first = await h.call("session.list", { as: { personId: "person-00" } });
    expect(first.ok, shown(first)).toBe(true);
    for (let i = 1; i < 33; i++) {
      const reply = await h.call("session.list", { as: { personId: `person-${String(i).padStart(2, "0")}` } });
      expect(reply.ok, shown(reply)).toBe(true);
    }
    expect(daemon.openNames().length).toBeLessThanOrEqual(32);
    expect(daemon.openNames()).not.toContain("person-00");
  });

  it("closes a person's daemon connection after 10 minutes without use", async () => {
    const { daemon, h } = await world();
    vi.useFakeTimers();
    const reply = await h.call("session.list", { as: AS });
    expect(reply.ok, shown(reply)).toBe(true);
    expect(daemon.openNames()).toContain(ADA);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(daemon.openNames()).not.toContain(ADA);
  });

  it("maps a daemon refusal to rejected, not executed, and keeps the daemon's code and message", async () => {
    const { daemon, h, work } = await world();
    daemon.failNext("session.create", { code: -32602, message: "cwd is not a path" });
    const reply = await h.call("session.create", createArgs(work), { key: "hub:reject" });
    expect(reply.ok, shown(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.error).toMatchObject({
      code: "rejected", executed: "no", message: "cwd is not a path", detail: { rpcCode: -32602 },
    });
  });

  it("maps a lost daemon connection to internal, executed maybe", async () => {
    const { daemon, h } = await world();
    daemon.dropNext("session.send");
    const reply = await h.call("session.send", { as: AS, sessionId: "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", text: "hello" }, { key: "hub:drop" });
    expect(reply.ok, shown(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.error).toMatchObject({ code: "internal", executed: "maybe" });
  });

  it("answers unavailable and does not open a tmux window when the daemon is not answering", async () => {
    const { h, work } = await world({ refuse: true });
    const reply = await h.call("session.create", createArgs(work), { key: "hub:down" });
    expect(reply.ok, shown(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.error).toMatchObject({ code: "unavailable", executed: "no" });
    let windows = "";
    try { windows = execFileSync("tmux", ["-L", h.config.policy.tmuxSocket ?? "", "list-windows", "-F", "#{window_name}"], { encoding: "utf8" }); }
    catch { windows = ""; }
    expect(windows).toBe("");
  });

  it("refuses a session in a deny-root directory and a path that is not a directory", async () => {
    const { home, h, daemon } = await world();
    const ssh = join(home, ".ssh");
    mkdirSync(ssh);
    const denied = await h.call("session.create", createArgs(ssh), { key: "hub:denied" });
    expect(denied.ok, shown(denied)).toBe(false);
    if (!denied.ok) expect(denied.error).toMatchObject({ code: "denied", executed: "no" });
    expect(daemon.calls.filter(c => c.method === "session.create")).toHaveLength(0);
    const file = join(home, "work", "notes.txt");
    writeFileSync(file, "x");
    const notDir = await h.call("session.create", createArgs(file), { key: "hub:file" });
    expect(notDir.ok, shown(notDir)).toBe(false);
    if (!notDir.ok) expect(notDir.error.code).toBe("bad_args");
    const missing = await h.call("session.create", createArgs(join(home, "missing-dir")), { key: "hub:missing" });
    expect(missing.ok, shown(missing)).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("bad_args");
  });

  it("refuses a title that is empty, longer than 200 characters, or contains a control character", async () => {
    const { h, work, daemon } = await world();
    for (const title of ["", "n".repeat(201), "a\u0001b"]) {
      const reply = await h.call("session.create", createArgs(work, { title }), { key: `hub:title-${title.length}` });
      expect(reply.ok, shown(reply)).toBe(false);
      if (!reply.ok) expect(reply.error.code).toBe("bad_args");
    }
    expect(daemon.calls.filter(c => c.method === "session.create")).toHaveLength(0);
  });

  it("refuses an account the node does not have", async () => {
    const { h, work } = await world();
    const reply = await h.call("session.create", createArgs(work, { account: "nope" }), { key: "hub:nope" });
    expect(reply.ok, shown(reply)).toBe(false);
    if (reply.ok) return;
    expect(reply.error.code).toBe("bad_args");
  });

  it("starts claude with that account's home as CLAUDE_CONFIG_DIR and nothing else from the hub", async () => {
    const { home, h, work, daemon } = await world({ account: "ada" });
    const accountHome = join(home, ".claude-accounts", "ada");
    const reply = await h.call("session.create", createArgs(work, {
      account: "ada", model: "sonnet-test", effort: "low", permissionMode: "default", prompt: "remember the note",
    }), { key: "hub:ada" });
    expect(reply.ok, shown(reply)).toBe(true);
    if (!reply.ok) return;
    expect(reply.result).toMatchObject({ sessionId: expect.any(String), laneId: expect.stringMatching(/^pc\.session\.[A-Za-z0-9_-]+$/) });
    const created = daemon.calls.filter(c => c.method === "session.create");
    expect(created).toHaveLength(1);
    const env = created[0]?.params.env as Record<string, unknown> | undefined;
    expect(env?.CLAUDE_CONFIG_DIR).toBe(accountHome);
    expect(Object.keys(env ?? {}).filter(key => key !== "CLAUDE_CONFIG_DIR")).toEqual([]);
    expect(created[0]?.params.claude).toEqual({ model: "sonnet-test", effort: "low", permissionMode: "default" });
    const sent = daemon.calls.filter(c => c.method === "session.send");
    expect(sent.map(c => c.params.text)).toEqual(["remember the note"]);
  });

  // D2 (amended in round 07): `main` runs with no CLAUDE_CONFIG_DIR, Claude Code's own default home; setting it to
  // ~/.claude signs the CLI out on macOS.
  it("runs the main account with no CLAUDE_CONFIG_DIR", async () => {
    const { home, h, work, daemon } = await world();
    const main = join(home, ".claude");
    mkdirSync(main, { recursive: true });
    const reply = await h.call("session.create", createArgs(work, { account: "main" }), { key: "hub:main" });
    expect(reply.ok, shown(reply)).toBe(true);
    if (!reply.ok) return;
    const created = daemon.calls.find(c => c.method === "session.create");
    expect((created?.params.env as { CLAUDE_CONFIG_DIR?: string } | undefined)?.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("creates one session and sends the prompt once when the same key is retried", async () => {
    const { h, work, daemon } = await world({ account: "ada" });
    const args = createArgs(work, { account: "ada", prompt: "remember the note" });
    const first = await h.call("session.create", args, { key: "hub:once" });
    expect(first.ok, shown(first)).toBe(true);
    const second = await h.call("session.create", args, { key: "hub:once" });
    expect(second.ok, shown(second)).toBe(true);
    if (first.ok && second.ok) expect(second.result).toEqual(first.result);
    expect(daemon.calls.filter(c => c.method === "session.create")).toHaveLength(1);
    expect(daemon.calls.filter(c => c.method === "session.send")).toHaveLength(1);
  });

  it("does not create a second session when the same key is retried with a different prompt", async () => {
    const { h, work, daemon } = await world({ account: "ada" });
    const first = await h.call("session.create", createArgs(work, { account: "ada", prompt: "one" }), { key: "hub:diff" });
    expect(first.ok, shown(first)).toBe(true);
    const second = await h.call("session.create", createArgs(work, { account: "ada", prompt: "two" }), { key: "hub:diff" });
    expect(second.ok, shown(second)).toBe(false);
    if (!second.ok) expect(second.error).toMatchObject({ code: "uncertain", executed: "maybe" });
    expect(daemon.calls.filter(c => c.method === "session.create")).toHaveLength(1);
    expect(daemon.calls.filter(c => c.method === "session.send").map(c => c.params.text)).toEqual(["one"]);
  });

  it("runs session.input and session.resize without a key", async () => {
    const { daemon, h } = await world();
    const made = await daemon.direct("session.create", { title: "shell", cwd: h.config.home, engine: "pty", pty: { cols: 80, rows: 24, command: ["sh"] } }) as { sessionId?: string };
    expect(typeof made.sessionId).toBe("string");
    const input = await h.call("session.input", { as: AS, sessionId: made.sessionId, data: "aGk=" });
    expect(input.ok, shown(input)).toBe(true);
    const resize = await h.call("session.resize", { as: AS, sessionId: made.sessionId, cols: 100, rows: 40 });
    expect(resize.ok, shown(resize)).toBe(true);
    expect(daemon.calls.filter(c => c.method === "session.input").map(c => c.params.data)).toEqual(["aGk="]);
    expect(daemon.calls.filter(c => c.method === "session.resize").map(c => ({ cols: c.params.cols, rows: c.params.rows }))).toEqual([{ cols: 100, rows: 40 }]);
  });

  it("makes a private folder under the lanes root when create names none, and the session runs there", async () => {
    const { daemon, h, lanesRoot } = await world();
    const reply = await h.call("session.create", { as: AS, title: "notes", engine: "claude" }, { key: "hub:fresh" });
    expect(reply.ok, shown(reply)).toBe(true);
    const cwd = createdCwd(daemon);
    expect(typeof cwd).toBe("string");
    if (cwd === null) return;
    expect(cwd.startsWith(`${lanesRoot}${sep}`), "the session runs in the folder the node made under its lanes root").toBe(true);
    const st = statSync(cwd);
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o777).toBe(0o700);
  });

  it("makes that folder under the lanes root the node is set to", async () => {
    const { daemon, h, lanesRoot } = await world({ lanesRoot: "annex-lanes" });
    expect(parsePolicy({ lanesRoot }, "policy.json").lanesRoot).toBe(lanesRoot);
    expect(() => parsePolicy({ lanesRoot: "annex-lanes" }, "policy.json")).toThrow(/absolute path/);
    const reply = await h.call("session.create", { as: AS, title: "notes", engine: "pty" }, { key: "hub:root" });
    expect(reply.ok, shown(reply)).toBe(true);
    const cwd = createdCwd(daemon);
    expect(cwd?.startsWith(`${lanesRoot}${sep}`), "a configured lanes root is the folder's parent").toBe(true);
  });

  // Hub relay round 05, ruled on its test 40: a lane's folder goes with it only when the node made it and it holds
  // nothing. A folder with the agent's work in it is kept, and so is any folder the node did not make.
  it("removes the empty folder it made for a lane once the lane is removed", async () => {
    const { daemon, h } = await world();
    const made = await h.call("session.create", { as: AS, title: "notes", engine: "claude" }, { key: "hub:folder-empty" });
    expect(made.ok, shown(made)).toBe(true);
    const cwd = createdCwd(daemon);
    const sessionId = made.ok ? String((made.result as { sessionId?: unknown }).sessionId) : "";
    const removed = await h.call("session.remove", { as: AS, sessionId }, { key: "hub:folder-empty-remove" });
    expect(removed.ok, shown(removed)).toBe(true);
    expect({ made: cwd !== null, left: cwd !== null && existsSync(cwd) }).toEqual({ made: true, left: false });
  });

  it("keeps the folder it made when the agent wrote a file in it", async () => {
    const { daemon, h } = await world();
    const made = await h.call("session.create", { as: AS, title: "notes", engine: "claude" }, { key: "hub:folder-work" });
    expect(made.ok, shown(made)).toBe(true);
    const cwd = createdCwd(daemon);
    if (cwd === null) throw new Error("no folder was made");
    writeFileSync(join(cwd, "notes.md"), "the agent's work\n");
    const sessionId = made.ok ? String((made.result as { sessionId?: unknown }).sessionId) : "";
    const removed = await h.call("session.remove", { as: AS, sessionId }, { key: "hub:folder-work-remove" });
    expect(removed.ok, shown(removed)).toBe(true);
    expect({ folder: existsSync(cwd), file: existsSync(join(cwd, "notes.md")) }).toEqual({ folder: true, file: true });
  });

  it("keeps a folder the caller named, even an empty one, when the lane is removed", async () => {
    const { daemon, h, work, lanesRoot } = await world();
    const named = await h.call("session.create", createArgs(work), { key: "hub:folder-named" });
    expect(named.ok, shown(named)).toBe(true);
    // Named in the node's own pattern, but not in its lanes root: the node did not make it.
    const lookalike = join(work, "0123456789abcdef");
    mkdirSync(lookalike);
    const odd = await h.call("session.create", { ...createArgs(lookalike), title: "odd" }, { key: "hub:folder-lookalike" });
    expect(odd.ok, shown(odd)).toBe(true);
    // In the lanes root, but not named as the node names its folders.
    const inRoot = join(lanesRoot, "kept-by-hand");
    mkdirSync(inRoot, { recursive: true });
    const hand = await h.call("session.create", { ...createArgs(inRoot), title: "hand" }, { key: "hub:folder-hand" });
    expect(hand.ok, shown(hand)).toBe(true);
    for (const [answer, key] of [[named, "hub:r-named"], [odd, "hub:r-odd"], [hand, "hub:r-hand"]] as const) {
      const sessionId = answer.ok ? String((answer.result as { sessionId?: unknown }).sessionId) : "";
      const removed = await h.call("session.remove", { as: AS, sessionId }, { key });
      expect(removed.ok, shown(removed)).toBe(true);
    }
    expect({ work: existsSync(work), lookalike: existsSync(lookalike), inRoot: existsSync(inRoot) }).toEqual({ work: true, lookalike: true, inRoot: true });
    expect(daemon.calls.filter(c => c.method === "session.remove")).toHaveLength(3);
  });

  // Hub relay round 07 (F10, the folder ruling): the node never deletes a folder recursively. A create the daemon
  // refused takes its folder with it only while that folder is empty.
  it("keeps the folder of a refused create when something is in it, and removes it when it is empty", async () => {
    const { daemon, h } = await world();
    daemon.failNext("session.create", { code: -32602, message: "the scripted daemon refuses" });
    const empty = await h.call("session.create", { as: AS, title: "refused", engine: "claude" }, { key: "hub:refused-empty" });
    const emptyDir = createdCwd(daemon);
    daemon.beforeNext("session.create", params => { writeFileSync(join(String(params.cwd), "kept.md"), "work\n"); });
    daemon.failNext("session.create", { code: -32602, message: "the scripted daemon refuses" });
    const full = await h.call("session.create", { as: AS, title: "refused-full", engine: "claude" }, { key: "hub:refused-full" });
    const fullDir = daemon.calls.filter(c => c.method === "session.create").map(c => String(c.params.cwd))[1] ?? "";
    expect({
      answers: [empty, full].map(r => (r.ok ? "ok" : `${r.error.code}/${r.error.executed}`)),
      empty: emptyDir !== null && existsSync(emptyDir),
      full: existsSync(fullDir) && existsSync(join(fullDir, "kept.md")),
    }).toEqual({ answers: ["rejected/no", "rejected/no"], empty: false, full: true });
  });

  // F10: a create whose daemon link dropped may have made the session: its folder stays, the answer is in doubt, and
  // the same key again answers what became of it.
  it("keeps the folder of a create whose link dropped, answers in doubt, and answers the session it made to the same key", async () => {
    const { daemon, h } = await world();
    daemon.dropAfterNext("session.create");
    const first = await h.call("session.create", { as: AS, title: "dropped", engine: "claude" }, { key: "hub:dropped" });
    const cwd = createdCwd(daemon);
    const made = (await daemon.direct("session.list", {}) as { sessions?: { sessionId: string; cwd: string }[] }).sessions ?? [];
    const again = await h.call("session.create", { as: AS, title: "dropped", engine: "claude" }, { key: "hub:dropped" });
    expect({
      first: first.ok ? "ok" : `${first.error.code}/${first.error.executed}`,
      kept: cwd !== null && existsSync(cwd),
      again: again.ok ? (again.result as { sessionId?: unknown }).sessionId : `${again.error.code}/${again.error.executed}`,
      creates: daemon.calls.filter(c => c.method === "session.create").length,
    }).toEqual({
      first: "internal/maybe", kept: true, again: made.find(s => s.cwd === cwd)?.sessionId ?? "no session", creates: 1,
    });
  });

  // F10: a create the daemon never answered may have run as well; once the daemon shows no session in its folder, the
  // same key creates it, and the empty folder from the first try goes.
  it("keeps the folder of a create the daemon never answered, and creates the session when the same key comes again", async () => {
    const { daemon, h } = await world();
    daemon.stallNext("session.create");
    const first = await h.call("session.create", { as: AS, title: "stalled", engine: "claude" }, { key: "hub:stalled" });
    const firstDir = createdCwd(daemon);
    const kept = firstDir !== null && existsSync(firstDir);
    const again = await h.call("session.create", { as: AS, title: "stalled", engine: "claude" }, { key: "hub:stalled" });
    const dirs = daemon.calls.filter(c => c.method === "session.create").map(c => String(c.params.cwd));
    expect({
      first: first.ok ? "ok" : `${first.error.code}/${first.error.executed}`,
      kept,
      again: again.ok ? "ok" : `${again.error.code}/${again.error.executed}`,
      firstGone: firstDir !== null && !existsSync(firstDir),
      creates: dirs.length,
    }).toEqual({ first: "internal/maybe", kept: true, again: "ok", firstGone: true, creates: 2 });
  });

  // F10's guard: nothing under apps/node-agent/src/sessions deletes a folder recursively. A removal there is rmdir of
  // a folder without the recursive option: rm and rmSync (which delete a folder only with it), rimraf, a recursive
  // rmdir and a shell's rm -r all fail it.
  it("deletes no folder recursively anywhere in the node's session code", () => {
    const dir = fileURLToPath(new URL("../src/sessions/", import.meta.url));
    const recursive = /\brmSync\s*\(|\brm\s*\(|\brimraf\b|\brmdir(?:Sync)?\s*\([^)]*recursive|\brm\s+-[a-zA-Z]*[rR]/;
    const found = readdirSync(dir, { recursive: true }).map(String).filter(f => f.endsWith(".ts")).flatMap(f => {
      const source = readFileSync(join(dir, f), "utf8");
      return recursive.test(source) ? [f] : [];
    });
    expect(found).toEqual([]);
  });

  it("still refuses a named folder that is missing or denied", async () => {
    const { home, h, daemon } = await world();
    const ssh = join(home, ".ssh");
    mkdirSync(ssh);
    const denied = await h.call("session.create", { as: AS, title: "notes", cwd: ssh, engine: "claude" }, { key: "hub:named-denied" });
    expect(denied.ok, shown(denied)).toBe(false);
    if (!denied.ok) expect(denied.error).toMatchObject({ code: "denied", executed: "no" });
    const missing = await h.call("session.create", { as: AS, title: "notes", cwd: join(home, "missing-dir"), engine: "claude" }, { key: "hub:named-missing" });
    expect(missing.ok, shown(missing)).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("bad_args");
    expect(daemon.calls.filter(c => c.method === "session.create")).toHaveLength(0);
  });

  it("rejects a key on session.input and session.resize", async () => {
    const { h } = await world();
    const sessionId = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
    const input = await h.call("session.input", { as: AS, sessionId, data: "aGk=" }, { key: "hub:keys" });
    expect(input.ok, shown(input)).toBe(false);
    if (!input.ok) expect(input.error.code).toBe("bad_args");
    const resize = await h.call("session.resize", { as: AS, sessionId, cols: 80, rows: 24 }, { key: "hub:size" });
    expect(resize.ok, shown(resize)).toBe(false);
    if (!resize.ok) expect(resize.error.code).toBe("bad_args");
  });
});
