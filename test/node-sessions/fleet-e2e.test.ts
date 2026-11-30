// A real fleet, a real node agent and a real morndo-sessiond (ADR-0046, D12). MORNDO_SESSIONS_BIN unset fails
// these before any process starts. With the daemon, each one fails because the fleet has no session op yet.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinAgent, startFleet, stopAll, tempDir, tmuxServer, type Agent, type Fleet } from "../fleet-harness.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, pathWithSessiond, startRealSessiond, untilTurnEnds, type LiveDaemon } from "./daemon.ts";

const ADA = { personId: "ada-lane" };
const BIG = 3 * 1024 * 1024;

type Answer = { ok: boolean; result?: unknown; error?: { code?: string; executed?: string; message?: string } };

type Sessions = (this: Fleet["client"], o: {
  node: string; sessionId: string; fromSeq?: number;
  onSnapshot: (snapshot: unknown) => void;
  onEvent: (ev: { seq: number; event: unknown }) => void;
  onEnd: (end: { reason: string }) => void;
}) => { close(): void; lastSeq(): number | null };

type LiveEvent = { seq: number; event: Record<string, unknown> };

type Watch = {
  events: LiveEvent[];
  ends: { reason: string }[];
  snapshot(): unknown;
  close(): void;
};

type HistItem = { itemId?: string; kind?: string; text?: string; truncated?: boolean; input?: unknown };

function sessionOp(client: Fleet["client"], op: string, args: unknown, key?: string): Promise<Answer> {
  const widened = client as unknown as { op(target: { node: string }, name: string, args: unknown, opts?: { key?: string }): Promise<Answer> };
  return widened.op({ node: "pc" }, op, args, key ? { key } : {});
}

function idsOf(value: unknown): string[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as { pendingActions?: unknown }).pendingActions)) return [];
  const ids: string[] = [];
  for (const item of (value as { pendingActions: unknown[] }).pendingActions) {
    if (item && typeof item === "object" && typeof (item as { actionId?: unknown }).actionId === "string") ids.push((item as { actionId: string }).actionId);
  }
  return ids;
}

function requestedId(event: Record<string, unknown>): string | undefined {
  if (event.type !== "action.requested" || !event.action || typeof event.action !== "object") return undefined;
  const id = (event.action as { actionId?: unknown }).actionId;
  return typeof id === "string" ? id : undefined;
}

function resolvedBy(event: Record<string, unknown>, actionId: string): string | undefined {
  if (event.type !== "action.resolved" || event.actionId !== actionId || typeof event.by !== "string") return undefined;
  return event.by;
}

function eventText(event: Record<string, unknown>): string {
  if (typeof event.text === "string") return event.text;
  const item = event.item;
  if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") return (item as { text: string }).text;
  return "";
}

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

describe("session lanes across the fleet", () => {
  let fleet: Fleet | null = null;
  let agent: Agent | null = null;
  let daemon: LiveDaemon | null = null;
  let work = "";

  beforeAll(async () => {
    if (!process.env.MORNDO_SESSIONS_BIN) return;
    sessionsBin();
    fleet = await startFleet();
    const tmux = tmuxServer();
    agent = await joinAgent(fleet, "pc", { tmux });
    work = join(agent.home, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(agent.home, ".claude-accounts", "ada"), { recursive: true });
    const home = tempDir("morndo-sd-");
    daemon = await startRealSessiond({
      home, dataDir: join(home, "data"), logDir: join(home, "fake-log"), claudeBin: claudeWrapper(join(home, "bin")),
    });
    const listed = await daemon.call("session.list", {});
    if (!listed || typeof listed !== "object" || !("sessions" in (listed as object))) {
      throw new Error("morndo-sessiond did not answer session.list");
    }
    await agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: daemon.socketPath, PATH: pathWithSessiond(agent.home) } });
    await agent.waitOnline();
  });

  afterAll(async () => {
    await daemon?.stop().catch(() => {});
    await stopAll();
  });

  function op(name: string, args: unknown, key?: string): Promise<Answer> {
    if (!fleet) throw new Error("the fleet is not running");
    return sessionOp(fleet.client, name, args, key);
  }

  function openWatch(sessionId: string, fromSeq?: number): Watch | null {
    if (!fleet) throw new Error("the fleet is not running");
    const sessions = (fleet.client as { sessions?: Sessions }).sessions;
    expect(typeof sessions).toBe("function");
    if (!sessions) return null;
    const events: LiveEvent[] = [];
    const ends: { reason: string }[] = [];
    let shot: unknown;
    const handle = sessions.call(fleet.client, {
      node: "pc", sessionId, ...(fromSeq === undefined ? {} : { fromSeq }),
      onSnapshot: snapshot => { shot = snapshot; },
      onEvent: ev => { events.push({ seq: ev.seq, event: (ev.event ?? {}) as Record<string, unknown> }); },
      onEnd: end => { ends.push(end); },
    });
    return { events, ends, snapshot: () => shot, close: () => handle.close() };
  }

  async function sessionState(sessionId: string): Promise<string | undefined> {
    const got = await op("session.get", { as: ADA, sessionId });
    if (!got.ok || !got.result || typeof got.result !== "object") return undefined;
    const state = (got.result as { state?: unknown }).state;
    return typeof state === "string" ? state : undefined;
  }

  async function waitForAction(sessionId: string, watch: Watch): Promise<string> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const got = await op("session.get", { as: ADA, sessionId });
      const fromGet = got.ok ? idsOf(got.result) : [];
      const fromSnap = idsOf(watch.snapshot());
      const fromEvent = watch.events.map(ev => requestedId(ev.event)).find((id): id is string => id !== undefined);
      const id = fromGet[0] ?? fromSnap[0] ?? fromEvent;
      if (id) return id;
      await delay(50);
    }
    throw new Error("the session never showed a pending action");
  }

  async function waitForTruncated(sessionId: string): Promise<HistItem> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const history = await op("session.history", { as: ADA, sessionId });
      expect(history.ok, JSON.stringify({ ok: history.ok, error: history.error })).toBe(true);
      if (!history.ok) return {};
      const items = (history.result as { items?: HistItem[] } | undefined)?.items ?? [];
      const cut = items.find(item => item.truncated === true && typeof item.itemId === "string");
      if (cut) {
        expect(visibleBytes(cut)).toBeLessThanOrEqual(65_536);
        return cut;
      }
      await delay(50);
    }
    throw new Error("history has no truncated item");
  }

  it("starts a session lane", async () => {
    sessionsBin();
    const created = await op("session.create", { as: ADA, title: "notes", cwd: work, engine: "claude", account: "ada", prompt: "remember the note" }, "hub:notes");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    expect(created.result).toMatchObject({ sessionId: expect.any(String), laneId: expect.stringMatching(/^pc\.session\./) });
  });

  it("answers a permission on that lane", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "permit", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO permissionfold",
    }, "hub:permit");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const watch = openWatch(sessionId);
    if (!watch) return;
    try {
      const actionId = await waitForAction(sessionId, watch);
      const answered = await op("session.answer", { as: ADA, sessionId, actionId, answer: { kind: "allow" } }, "hub:permit-answer");
      expect(answered.ok, JSON.stringify(answered)).toBe(true);
      const deadline = Date.now() + 10_000;
      let by: string | undefined;
      while (Date.now() < deadline && by === undefined) {
        by = watch.events.map(ev => resolvedBy(ev.event, actionId)).find((name): name is string => name !== undefined);
        if (by === undefined) await delay(50);
      }
      expect(by).toBe(ADA.personId);
    } finally {
      watch.close();
    }
  });

  it("fetches a 3 MB session item", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "big", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO bigpermission",
    }, "hub:big");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const cut = await waitForTruncated(sessionId);
    const whole = await op("session.item", { as: ADA, sessionId, itemId: cut.itemId }, "hub:big-item");
    expect(whole.ok, JSON.stringify({ ok: whole.ok, error: whole.error })).toBe(true);
    if (!whole.ok) return;
    const item = whole.result && typeof whole.result === "object" ? (whole.result as { item?: unknown }).item : undefined;
    const text = payload(item);
    expect(text.length).toBe(BIG);
    expect(allY(text)).toBe(true);
  });

  it("interrupts a long count without waiting the turn out", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "count", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO count 150",
    }, "hub:count");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    // A person presses Stop on a turn they see running: wait until the scripted count has started.
    const runningBy = Date.now() + 5_000;
    while (Date.now() < runningBy && (await sessionState(sessionId)) !== "running") await new Promise(r => setTimeout(r, 50));
    expect(await sessionState(sessionId), "the count turn never started").toBe("running");
    const interrupted = await op("session.interrupt", { as: ADA, sessionId }, "hub:count-stop");
    expect(interrupted.ok, JSON.stringify(interrupted)).toBe(true);
    const ended = await untilTurnEnds(daemon.socketPath, sessionId, () => sessionState(sessionId));
    expect(ended, "the turn was still running 5s after session.interrupt").toBe(true);
  });

  it("catches a session up after the daemon restarts", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "again", cwd: work, engine: "claude", account: "ada", prompt: "remember the note",
    }, "hub:again");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon || !fleet) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    await daemon.restart();
    const listed = await daemon.call("session.list", {}) as { sessions?: { sessionId?: string; title?: string }[] };
    expect(listed.sessions?.some(s => s.sessionId === sessionId && s.title === "again")).toBe(true);
    const got = await op("session.get", { as: ADA, sessionId });
    expect(got.ok, JSON.stringify(got)).toBe(true);
  });

  // Review round 01, item 7: the daemon answers a fromSeq it cannot replay from (past its log's end) with a snapshot.
  // The fleet hands that to the client as a snapshot and goes on from it; it never closes the node for it.
  it("hands a client the daemon's snapshot for a fromSeq past the session's end, and events go on from it", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "past", cwd: work, engine: "claude", account: "ada", prompt: "remember the note",
    }, "hub:past");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const idleBy = Date.now() + 10_000;
    while (Date.now() < idleBy && (await sessionState(sessionId)) !== "idle") await delay(50);
    const got = await op("session.get", { as: ADA, sessionId });
    const last = got.ok ? (got.result as { session?: { lastSeq?: unknown } }).session?.lastSeq : undefined;
    expect(last, "session.get names the session's last seq").toEqual(expect.any(Number));
    if (typeof last !== "number") return;
    // a client that last saw a seq this daemon never had
    const watch = openWatch(sessionId, last + 50);
    if (!watch) return;
    try {
      const shownBy = Date.now() + 10_000;
      while (Date.now() < shownBy && watch.snapshot() === undefined) await delay(50);
      expect(watch.snapshot(), "the client was not handed the daemon's snapshot").toBeTruthy();
      const floor = snapLast(watch.snapshot());
      expect(floor).toBeGreaterThanOrEqual(last);
      const sent = await op("session.send", { as: ADA, sessionId, text: "after the snapshot" }, "hub:past-send");
      expect(sent.ok, JSON.stringify(sent)).toBe(true);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !watch.events.some(ev => eventText(ev.event) === "after the snapshot")) await delay(50);
      const message = watch.events.find(ev => eventText(ev.event) === "after the snapshot");
      expect(message?.seq, "the events after the snapshot reach the client").toBeGreaterThan(floor ?? 0);
      expect(watch.ends).toEqual([]);
    } finally {
      watch.close();
    }
  });

  it("keeps one subscription across a daemon restart, with the seq continuing and no end", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "live", cwd: work, engine: "claude", account: "ada", prompt: "remember the note",
    }, "hub:live");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    const watch = openWatch(sessionId);
    if (!watch) return;
    try {
      const opened = Date.now() + 10_000;
      while (Date.now() < opened && watch.snapshot() === undefined) await delay(50);
      expect(watch.snapshot(), "sessions() sent no snapshot").toBeTruthy();
      const prior = watch.events.map(ev => ev.seq);
      expect(prior.every((seq, i) => i === 0 || seq > (prior[i - 1] ?? seq))).toBe(true);
      const floor = prior.length > 0 ? prior[prior.length - 1] : snapLast(watch.snapshot());
      expect(floor, "no seq to continue from").toEqual(expect.any(Number));
      if (typeof floor !== "number") return;
      await daemon.restart();
      const sent = await op("session.send", { as: ADA, sessionId, text: "still here" }, "hub:live-send");
      expect(sent.ok, JSON.stringify(sent)).toBe(true);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !watch.events.some(ev => eventText(ev.event) === "still here")) await delay(50);
      const seqs = watch.events.map(ev => ev.seq);
      expect(watch.ends, "a daemon restart ended the client's subscription").toEqual([]);
      expect(seqs.every((seq, i) => i === 0 || seq === seqs[i - 1]! + 1), `seqs ${seqs.join(",")}`).toBe(true);
      const message = watch.events.find(ev => eventText(ev.event) === "still here");
      expect(message?.seq).toBeGreaterThan(floor);
      expect(seqs[prior.length]).toBe(floor + 1);
    } finally {
      watch.close();
    }
  });
});

function snapLast(snapshot: unknown): number | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  const rec = snapshot as { lastSeq?: unknown; session?: { lastSeq?: unknown } };
  if (typeof rec.session?.lastSeq === "number") return rec.session.lastSeq;
  if (typeof rec.lastSeq === "number") return rec.lastSeq;
  return undefined;
}
