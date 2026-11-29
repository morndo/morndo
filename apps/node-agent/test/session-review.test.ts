// The review of the session lanes: presence does not read PATH, a title cannot sink the inventory, main has no
// Claude config dir, a refused first prompt does not invite a second session, history pages, and lane events stay
// on the node's own daemon connection.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { sessiondInstalled, SessionDaemon } from "../src/sessions/daemon.ts";
import { restoreSessionEnv, startSessionAgent } from "./session-harness.ts";

const AS = { personId: "ada-lane" };

const stops: (() => Promise<void>)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  restoreSessionEnv();
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join("/tmp", "rv-")));
  dirs.push(dir);
  return dir;
}

describe("whether a session daemon is installed", () => {
  it("is the updater's link, not a directory on PATH", () => {
    const home = scratch();
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin";
    try { expect(sessiondInstalled(home)).toBe(true); }
    finally { process.env.PATH = saved; }
  });

  it("is a binary the agent's config names, when the updater's link is absent", () => {
    const home = scratch();
    const configured = join(home, "opt", "morndo-sessiond");
    mkdirSync(join(home, "opt"), { recursive: true });
    writeFileSync(configured, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(sessiondInstalled(home, configured)).toBe(true);
    expect(sessiondInstalled(home)).toBe(false);
  });
});

describe("the agent's listen hook", () => {
  it("does not patch net.Server", () => {
    const listen = Object.getOwnPropertyDescriptor(Server.prototype, "listen")?.value as unknown;
    const home = scratch();
    const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(home, "state"), log: { warn() {} } });
    daemon.watch();
    daemon.stop();
    expect(Object.getOwnPropertyDescriptor(Server.prototype, "listen")?.value).toBe(listen);
  });
});

describe("a session the daemon already holds", () => {
  it("reaches the fleet with a title that fits the inventory", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    await w.daemon.direct("session.create", { title: "a\tb", cwd: w.work, engine: "claude" });
    await w.daemon.direct("session.create", { title: "", cwd: w.work, engine: "claude" });
    await w.daemon.direct("session.create", { title: "x".repeat(201), cwd: w.work, engine: "claude" });
    const from = w.fleet.received.length;
    w.fleet.send({ t: "req", id: "r-list", op: "session.list", args: { as: AS }, timeoutMs: 4000 });
    const res = await w.fleet.waitFor(m => m.t === "res" && m.id === "r-list", 4000, from);
    const sessions = (res.ok === true ? (res.result as { sessions?: { title?: string }[] }).sessions : []) ?? [];
    const titles = sessions.map(s => s.title);
    expect(titles).toContain("a b");
    expect(titles).toContain("x".repeat(200));
    expect(titles.every(t => typeof t === "string" && t.length >= 1 && t.length <= 200 && !/\p{Cc}/u.test(t))).toBe(true);
  });

  it("starts the main account with no CLAUDE_CONFIG_DIR", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    const from = w.fleet.received.length;
    w.fleet.send({
      t: "req", id: "r-main", op: "session.create", key: "hub:main",
      args: { as: AS, title: "notes", cwd: w.work, engine: "claude", account: "main" }, timeoutMs: 4000,
    });
    const res = await w.fleet.waitFor(m => m.t === "res" && m.id === "r-main", 4000, from);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const created = w.daemon.calls.find(c => c.method === "session.create");
    expect(created?.params.env).toBeUndefined();
  });

  it("keeps the session when the first prompt is refused, so the same key does not create another", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    w.daemon.failNext("session.send", { code: -32003, message: "the cli failed at once" });
    const args = { as: AS, title: "notes", cwd: w.work, engine: "claude", prompt: "remember the note" };
    const firstFrom = w.fleet.received.length;
    w.fleet.send({ t: "req", id: "r-1", op: "session.create", key: "hub:once", args, timeoutMs: 4000 });
    const first = await w.fleet.waitFor(m => m.t === "res" && m.id === "r-1", 4000, firstFrom);
    expect(first.ok).toBe(false);
    if (first.ok) return;
    const refused = first.error as { executed?: string };
    expect(refused.executed).toBe("maybe");
    const secondFrom = w.fleet.received.length;
    w.fleet.send({ t: "req", id: "r-2", op: "session.create", key: "hub:once", args, timeoutMs: 4000 });
    await w.fleet.waitFor(m => m.t === "res" && m.id === "r-2", 4000, secondFrom);
    expect(w.daemon.calls.filter(c => c.method === "session.create")).toHaveLength(1);
  });

  it("passes history before and limit through to the daemon", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    const made = await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    const from = w.fleet.received.length;
    w.fleet.send({
      t: "req", id: "r-hist", op: "session.history",
      args: { as: AS, sessionId: made.sessionId, before: "item-9", limit: 20 }, timeoutMs: 4000,
    });
    await w.fleet.waitFor(m => m.t === "res" && m.id === "r-hist", 4000, from);
    const call = w.daemon.calls.find(c => c.method === "session.history");
    expect(call?.params).toMatchObject({ sessionId: made.sessionId, before: "item-9", limit: 20 });
  });

  it("keeps the session in the inventory after the daemon stops answering", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" });
    const until = Date.now() + 4000;
    let id = "";
    while (Date.now() < until && id === "") {
      const last = [...w.fleet.received].reverse().find(r => r.msg.t === "ev.inventory");
      const sessions = (last?.msg as { sessions?: { sessionId?: string }[] } | undefined)?.sessions ?? [];
      id = typeof sessions[0]?.sessionId === "string" ? sessions[0].sessionId : "";
      if (id === "") await delay(40);
    }
    expect(id).not.toBe("");
    const from = w.fleet.received.length;
    await w.daemon.close();
    await delay(2500);
    const lost = w.fleet.received.slice(from).some(r => {
      if (r.msg.t !== "ev.inventory") return false;
      const sessions = (r.msg as { sessions?: { sessionId?: string }[] }).sessions ?? [];
      return !sessions.some(s => s.sessionId === id);
    });
    expect(lost).toBe(false);
  });

  it("keeps lane events after a fleet subscription ends", async () => {
    const w = await startSessionAgent();
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    const from = w.fleet.received.length;
    w.fleet.send({
      t: "req", id: "r-watch", op: "session.create", key: "hub:watch",
      args: { as: AS, title: "notes", cwd: w.work, engine: "claude" }, timeoutMs: 4000,
    });
    const created = await w.fleet.waitFor(m => m.t === "res" && m.id === "r-watch", 4000, from);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = created.ok === true ? String((created.result as { sessionId?: string }).sessionId ?? "") : "";
    expect(w.daemon.calls.filter(c => c.method === "session.subscribe").every(c => c.by === "morndo-node")).toBe(true);
    w.fleet.send({ t: "session.sub", v: 1, subId: "sub-lane", sessionId, credit: 4 });
    await delay(50);
    w.fleet.send({ t: "session.unsub", v: 1, subId: "sub-lane" });
    await delay(50);
    const hooksBefore = w.fleet.received.length;
    w.daemon.push(sessionId, { type: "action.requested" });
    const until = Date.now() + 2000;
    let lane = false;
    while (Date.now() < until && !lane) {
      lane = w.fleet.received.slice(hooksBefore).some(r => r.msg.t === "ev.hook" && (r.msg as { event?: { path?: string } }).event?.path === "/lane");
      if (!lane) await delay(20);
    }
    expect(lane).toBe(true);
    expect(w.daemon.calls.some(c => c.method === "session.subscribe" && c.by === "morndo-node")).toBe(true);
  });
});
