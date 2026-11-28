// The node agent against a real morndo-sessiond and the scripted CLI (ADR-0046, D12). The daemon is found through
// MORNDO_SESSIONS_BIN. Unset, these tests fail before they start a process. With the daemon, each one fails because
// the session op is not implemented yet.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinedConfig, runAgent } from "../../apps/node-agent/test/agent-harness.ts";
import { startFakeFleet, type FakeFleet, type Msg } from "../../apps/node-agent/test/fake-fleet.ts";
import { sessionsBin } from "./bin.ts";
import { claudeConfigDirs, claudeWrapper, nextSessionEvent, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";

const ADA = "ada-lane";
const AS = { personId: ADA };

describe("MORNDO_SESSIONS_BIN", () => {
  it("fails with a clear message when MORNDO_SESSIONS_BIN is unset", () => {
    const had = process.env.MORNDO_SESSIONS_BIN;
    delete process.env.MORNDO_SESSIONS_BIN;
    try {
      expect(() => sessionsBin()).toThrow(/MORNDO_SESSIONS_BIN is unset/);
    } finally {
      if (had === undefined) delete process.env.MORNDO_SESSIONS_BIN;
      else process.env.MORNDO_SESSIONS_BIN = had;
    }
  });
});

describe("a node agent against morndo-sessiond", () => {
  let home = "";
  let work = "";
  let cleanup: () => void = () => {};
  let daemon: LiveDaemon | null = null;
  let fleet: FakeFleet | null = null;
  let stopAgent: (() => Promise<void>) | null = null;
  let saved: Record<string, string | undefined> = {};
  let n = 0;

  beforeAll(async () => {
    if (!process.env.MORNDO_SESSIONS_BIN) return;
    sessionsBin();
    // Short on purpose: the agent's job socket has to fit in a Unix socket path.
    const homeDir = realpathSync(mkdtempSync(join("/tmp", "ns-")));
    home = homeDir;
    cleanup = () => rmSync(homeDir, { recursive: true, force: true });
    work = join(home, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".claude-accounts", "ada"), { recursive: true });
    const logDir = join(home, "fake-log");
    daemon = await startRealSessiond({
      home, dataDir: join(home, "session-data"), logDir, claudeBin: claudeWrapper(join(home, "bin")),
    });
    const listed = await daemon.call("session.list", {});
    if (!listed || typeof listed !== "object" || !("sessions" in (listed as object))) {
      throw new Error("morndo-sessiond did not answer session.list");
    }
    saved = { PATH: process.env.PATH, HOME: process.env.HOME, MORNDO_SESSIOND_SOCKET: process.env.MORNDO_SESSIOND_SOCKET };
    process.env.HOME = home;
    process.env.PATH = pathWithSessiond(home);
    process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
    fleet = await startFakeFleet();
    fleet.script.autoAck = true;
    const config = await joinedConfig(home, fleet, `s${randomBytes(3).toString("hex")}`);
    const running = await runAgent(config, { healthMs: 100, pollMs: 100 });
    stopAgent = () => running.agent.stop();
    await fleet.waitFor(m => m.t === "ev.health" || m.t === "ev.inventory");
  });

  afterAll(async () => {
    await stopAgent?.().catch(() => {});
    await fleet?.close().catch(() => {});
    await daemon?.stop().catch(() => {});
    cleanup();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function ask(op: string, args: unknown, key?: string): Promise<Msg> {
    const f = fleet;
    if (!f) throw new Error("the agent is not running");
    const id = `r${++n}`;
    const from = f.received.length;
    f.send({ t: "req", id, op, args, timeoutMs: 20_000, ...(key ? { key } : {}) });
    return f.waitFor(m => m.t === "res" && m.id === id, 15_000, from);
  }

  it("creates one session in that account's Claude home and sends the prompt once", async () => {
    sessionsBin();
    const args = { as: AS, title: "notes", cwd: work, engine: "claude", account: "ada", prompt: "remember the note" };
    const created = await ask("session.create", args, "hub:notes");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon) return;
    const again = await ask("session.create", args, "hub:notes");
    expect(again.ok, JSON.stringify(again)).toBe(true);
    if (again.ok) expect(again.result).toEqual(created.result);
    expect(claudeConfigDirs(daemon.logDir)).toEqual([join(home, ".claude-accounts", "ada")]);
  });

  it("answers a permission as the person who was asked", async () => {
    sessionsBin();
    const created = await ask("session.create", {
      as: AS, title: "permit", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO permissionfold",
    }, "hub:permit");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const requested = await nextSessionEvent(daemon.socketPath, sessionId, "action.requested");
    const actionId = (requested.action as { actionId?: string } | undefined)?.actionId;
    const answered = await ask("session.answer", { as: AS, sessionId, actionId, answer: { kind: "allow" } }, "hub:permit-answer");
    expect(answered.ok, JSON.stringify(answered)).toBe(true);
    const resolved = await nextSessionEvent(daemon.socketPath, sessionId, "action.resolved");
    expect(resolved.by).toBe(ADA);
  });

  it("interrupts a long count without waiting the turn out", async () => {
    sessionsBin();
    const created = await ask("session.create", {
      as: AS, title: "count", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO count 150",
    }, "hub:count");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const interrupted = await ask("session.interrupt", { as: AS, sessionId }, "hub:count-stop");
    expect(interrupted.ok, JSON.stringify(interrupted)).toBe(true);
  });

  it("returns a 3 MB item whole while history stays cut", async () => {
    sessionsBin();
    const created = await ask("session.create", {
      as: AS, title: "big", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO bigpermission",
    }, "hub:big");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const history = await ask("session.history", { as: AS, sessionId });
    expect(history.ok, JSON.stringify({ t: history.t, ok: history.ok, error: history.error })).toBe(true);
    if (!history.ok) return;
    const items = (history.result as { items?: { itemId?: string; text?: string; truncated?: boolean }[] }).items ?? [];
    const cut = items.find(item => item.truncated === true || (item.text?.length ?? 0) > 60_000);
    expect(cut?.itemId).toEqual(expect.any(String));
    expect((cut?.text?.length ?? 0)).toBeLessThanOrEqual(65_536);
    const whole = await ask("session.item", { as: AS, sessionId, itemId: cut?.itemId }, "hub:big-item");
    expect(whole.ok, JSON.stringify({ t: whole.t, ok: whole.ok, error: whole.error })).toBe(true);
    if (!whole.ok) return;
    const text = (whole.result as { item?: { text?: string } }).item?.text ?? "";
    expect(text.length).toBe(3 * 1024 * 1024);
  });

  it("writes and resizes a pty session", async () => {
    sessionsBin();
    const created = await ask("session.create", { as: AS, title: "shell", cwd: work, engine: "pty" }, "hub:shell");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const input = await ask("session.input", { as: AS, sessionId, data: "aGk=" });
    expect(input.ok, JSON.stringify(input)).toBe(true);
    const resized = await ask("session.resize", { as: AS, sessionId, cols: 100, rows: 40 });
    expect(resized.ok, JSON.stringify(resized)).toBe(true);
  });

  it("keeps the lane when the daemon restarts and subscribes again from the last seq", async () => {
    sessionsBin();
    const created = await ask("session.create", {
      as: AS, title: "again", cwd: work, engine: "claude", account: "ada", prompt: "remember the note",
    }, "hub:again");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon || !fleet) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const from = fleet.received.length;
    fleet.send({ t: "session.sub", subId: "sub-again", sessionId, credit: 4 });
    const snap = await fleet.waitFor(m => m.t === "ev.session.snapshot", 5000, from);
    expect(snap.t).toBe("ev.session.snapshot");
    const hooks = fleet.received.length;
    await daemon.restart();
    const ended = await fleet.waitFor(m => m.t === "ev.session.end", 5000, from);
    expect(ended).toMatchObject({ reason: "daemon_restart" });
    const paths = fleet.received.slice(hooks).map(r => r.msg).filter(m => m.t === "ev.hook").map(m => (m.event as { path?: string }).path);
    expect(paths.filter(path => path === "/hook/stop" || path === "/hook/failure")).toEqual([]);
    const listed = await daemon.call("session.list", {}) as { sessions?: { sessionId?: string }[] };
    expect(listed.sessions?.some(s => s.sessionId === sessionId)).toBe(true);
  });
});
