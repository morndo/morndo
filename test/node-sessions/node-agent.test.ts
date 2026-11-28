// The node agent against a real morndo-sessiond and the scripted CLI (ADR-0046, D12). The daemon is found through
// MORNDO_SESSIONS_BIN. Unset, these tests fail before they start a process. With the daemon, each one fails because
// the session op is not implemented yet.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinedConfig, runAgent } from "../../apps/node-agent/test/agent-harness.ts";
import { startFakeFleet, type FakeFleet, type Msg } from "../../apps/node-agent/test/fake-fleet.ts";
import { sessionsBin } from "./bin.ts";
import { claudeConfigDirs, claudeWrapper, nextSessionEvent, pathWithSessiond, startRealSessiond, untilTurnEnds, type LiveDaemon } from "./daemon.ts";

const ADA = "ada-lane";
const AS = { personId: ADA };
const BIG = 3 * 1024 * 1024;

type HistItem = { itemId?: string; kind?: string; text?: string; truncated?: boolean; input?: unknown };

function visibleBytes(item: HistItem): number {
  if (typeof item.text === "string") return Buffer.byteLength(item.text);
  if (typeof item.input === "string") return Buffer.byteLength(item.input);
  if (item.input !== undefined) return Buffer.byteLength(JSON.stringify(item.input));
  return 0;
}

function payload(item: unknown): string {
  let best = "";
  const walk = (value: unknown) => {
    if (typeof value === "string") { if (value.length > best.length) best = value; return; }
    if (Array.isArray(value)) { for (const entry of value) walk(entry); return; }
    if (value && typeof value === "object") for (const entry of Object.values(value)) walk(entry);
  };
  walk(item);
  return best;
}

function allY(text: string): boolean {
  if (text.length !== BIG) return false;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) !== 121) return false;
  return true;
}

// `part` frames are slices of one JSON message. `n` is the 0-based index and `of` is how many there are.
function reassemble(msgs: Msg[], id: string): Msg | null {
  const parts = msgs.filter(m => m.t === "part" && m.id === id);
  if (parts.length === 0) return null;
  const of = Number(parts[0]?.of);
  if (!Number.isInteger(of) || of < 1 || parts.length < of) return null;
  const ordered = [...parts].sort((a, b) => Number(a.n) - Number(b.n));
  for (let i = 0; i < of; i++) if (Number(ordered[i]?.n) !== i) return null;
  const text = ordered.slice(0, of).map(p => typeof p.data === "string" ? p.data : "").join("");
  return JSON.parse(text) as Msg;
}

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
    // The welcome is sent once, when the agent joins. The 3 MB item is over a frame, so this fleet names `parts`
    // and that test reassembles the frames itself.
    if (typeof fleet.script.welcome === "object") Object.assign(fleet.script.welcome, { caps: ["parts"] });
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
    // The scripted CLI writes its run line once it has started, a moment after create answers.
    const loggedBy = Date.now() + 5_000;
    while (Date.now() < loggedBy && claudeConfigDirs(daemon.logDir).length === 0) await delay(50);
    expect(claudeConfigDirs(daemon.logDir)).toEqual([join(home, ".claude-accounts", "ada")]);
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const deadline = Date.now() + 5_000;
    let users: string[] = [];
    while (Date.now() < deadline) {
      const history = await ask("session.history", { as: AS, sessionId });
      expect(history.ok, JSON.stringify({ t: history.t, ok: history.ok, error: history.error })).toBe(true);
      if (!history.ok) return;
      const items = (history.result as { items?: HistItem[] } | undefined)?.items ?? [];
      users = items.filter(item => item.kind === "user").map(item => item.text ?? "");
      if (users.length > 0) break;
      await delay(50);
    }
    expect(users).toEqual(["remember the note"]);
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
    if (!daemon) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    // A person presses Stop on a turn they see running: wait until the scripted count has started.
    const stateOf = async () => {
      const got = await ask("session.get", { as: AS, sessionId });
      return got.ok && got.result && typeof got.result === "object" ? (got.result as { state?: unknown }).state : undefined;
    };
    const runningBy = Date.now() + 5_000;
    while (Date.now() < runningBy && (await stateOf()) !== "running") await delay(50);
    expect(await stateOf(), "the count turn never started").toBe("running");
    const interrupted = await ask("session.interrupt", { as: AS, sessionId }, "hub:count-stop");
    expect(interrupted.ok, JSON.stringify(interrupted)).toBe(true);
    const ended = await untilTurnEnds(daemon.socketPath, sessionId, async () => {
      const got = await ask("session.get", { as: AS, sessionId });
      if (!got.ok || !got.result || typeof got.result !== "object") return undefined;
      const state = (got.result as { state?: unknown }).state;
      return typeof state === "string" ? state : undefined;
    });
    expect(ended, "the turn was still running 5s after session.interrupt").toBe(true);
  });

  it("returns a 3 MB item whole while history stays cut", async () => {
    sessionsBin();
    const created = await ask("session.create", {
      as: AS, title: "big", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO bigpermission",
    }, "hub:big");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    if (!fleet) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const deadline = Date.now() + 10_000;
    let cut: HistItem | undefined;
    while (Date.now() < deadline && !cut) {
      const history = await ask("session.history", { as: AS, sessionId });
      expect(history.ok, JSON.stringify({ t: history.t, ok: history.ok, error: history.error })).toBe(true);
      if (!history.ok) return;
      const items = (history.result as { items?: HistItem[] } | undefined)?.items ?? [];
      cut = items.find(item => item.truncated === true && typeof item.itemId === "string");
      if (!cut) await delay(50);
    }
    if (!cut) throw new Error("history has no truncated item");
    expect(visibleBytes(cut)).toBeLessThanOrEqual(65_536);
    const from = fleet.received.length;
    const closesBefore = fleet.closes.length;
    const id = `r${++n}`;
    fleet.send({ t: "req", id, op: "session.item", args: { as: AS, sessionId, itemId: cut.itemId }, timeoutMs: 20_000, key: "hub:big-item" });
    const until = Date.now() + 15_000;
    let assembled: Msg | null = null;
    while (Date.now() < until && !assembled) {
      if (fleet.closes.length > closesBefore) throw new Error(`the fleet closed ${fleet.closes[fleet.closes.length - 1]?.code} before the item's parts finished`);
      const msgs = fleet.received.slice(from).map(r => r.msg);
      const direct = msgs.find(m => m.t === "res" && m.id === id);
      if (direct) {
        expect(direct.ok, JSON.stringify({ t: direct.t, ok: direct.ok, error: direct.error })).toBe(true);
        assembled = direct;
        break;
      }
      assembled = reassemble(msgs, id);
      if (!assembled) await delay(40);
    }
    expect(assembled, "session.item did not come back as part frames").not.toBeNull();
    if (!assembled) return;
    const result = assembled.result;
    const item = result && typeof result === "object" && "item" in result ? (result as { item: unknown }).item : assembled.item;
    const text = payload(item);
    expect(text.length).toBe(BIG);
    expect(allY(text)).toBe(true);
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
