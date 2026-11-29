// The hub's session lanes over the fleet (ADR-0046). One principal, `owner`. The roster is the inventory's
// sessions on a node whose session daemon is still installed. The relay, the three cockpit commands and an
// ask's answer all go through here; a tmux lane never does.
import { FleetClient, type FleetEvent } from "@morndo/fleet-client";
import { parseSessionLaneId } from "@morndo/protocol";
import { offersStructuredLanes } from "./session-offer.ts";
import { cockpitLaneId } from "./cockpit.ts";

const PERSON = "owner";
type Engine = "claude" | "pty";
type Life = "starting" | "idle" | "running" | "waiting" | "exited" | "failed";

export type LiveSession = {
  node: string;
  sessionId: string;
  laneId: string;
  title: string;
  engine: Engine;
  state: Life;
};

export type SessionAnswer = { sessionId: string; actionId: string; text: string; title: string };
export type SessionCommandResult = { ok: true } | { ok: false; status: number; detail: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

function sessiondState(health: unknown): string | null {
  if (!isRecord(health) || !isRecord(health.sessiond) || typeof health.sessiond.state !== "string") return null;
  return health.sessiond.state;
}

function lifeOf(state: string, pending: number): Life {
  const known = state === "starting" || state === "idle" || state === "running" || state === "waiting" || state === "exited" || state === "failed";
  if (known && !(state === "idle" && pending > 0)) return state;
  return pending > 0 ? "waiting" : "idle";
}

function rowOf(node: string, raw: unknown): LiveSession | null {
  if (!isRecord(raw)) return null;
  const sessionId = text(raw.sessionId);
  const laneId = text(raw.laneId);
  const parsed = laneId === null ? null : parseSessionLaneId(laneId);
  if (sessionId === null || laneId === null || parsed === null || parsed.node !== node || parsed.sessionId !== sessionId) return null;
  const engine = raw.engine === "pty" ? "pty" : "claude";
  const pending = typeof raw.pendingActions === "number" ? raw.pendingActions : 0;
  return {
    node, sessionId, laneId, title: text(raw.title) ?? "session", engine,
    state: lifeOf(text(raw.state) ?? "", pending),
  };
}

function rpcCodeOf(value: unknown): number | null {
  if (!isRecord(value) || !isRecord(value.error) || !isRecord(value.error.detail)) return null;
  return typeof value.error.detail.rpcCode === "number" ? value.error.detail.rpcCode : null;
}

export type SessionWatch = {
  snapshot(snapshot: unknown): void;
  event(event: unknown): void;
  end(reason: string): void;
};

export type CockpitSessions = {
  displayName: string;
  live(sessionId: string): LiveSession | null;
  byLane(cockpitId: string): LiveSession | null;
  hostUp(): Promise<boolean>;
  onGone(listener: (sessionId: string) => void): () => void;
  onHostDown(listener: (node: string) => void): () => void;
  call(node: string, op: string, args: Record<string, unknown>, key?: string): Promise<unknown>;
  watch(node: string, sessionId: string, handlers: SessionWatch): { close(): void };
  command(body: unknown, key: string | null): Promise<SessionCommandResult>;
  answer(ask: SessionAnswer): Promise<{ ok: true } | { ok: false; rpcCode: number }>;
  close(): void;
};

// `name` is the principal's display name. The fleet still sees the id `owner`.
export async function startCockpitSessions(socketPath: string, name: () => string): Promise<CockpitSessions> {
  const client = new FleetClient(socketPath, { log: { warn() {}, error() {} } });
  const sessions = new Map<string, LiveSession>();
  const sessiond = new Map<string, string>();
  const gone = new Set<(sessionId: string) => void>();
  const hostDown = new Set<(node: string) => void>();
  const sent = new Set<string>();
  let unsubscribe = () => {};

  const drop = (sessionId: string) => {
    if (!sessions.delete(sessionId)) return;
    for (const listener of gone) listener(sessionId);
  };

  const replace = (node: string, raw: unknown) => {
    const next = new Map<string, LiveSession>();
    if (Array.isArray(raw)) for (const item of raw) {
      const row = rowOf(node, item);
      if (row) next.set(row.sessionId, row);
    }
    for (const [id, row] of sessions) if (row.node === node && !next.has(id)) drop(id);
    for (const [id, row] of next) sessions.set(id, row);
  };

  const noteHealth = (node: string, health: unknown) => {
    const next = sessiondState(health);
    if (next === null) return;
    const prev = sessiond.get(node);
    sessiond.set(node, next);
    if (prev === "up" && (next === "down" || next === "stuck")) for (const listener of hostDown) listener(node);
    if (!offersStructuredLanes({ sessiond: { state: next } })) for (const [id, row] of [...sessions]) if (row.node === node) drop(id);
  };

  const readNodes = async () => {
    const nodes = await client.nodes();
    for (const node of nodes) noteHealth(node.name, node.health);
    return nodes;
  };

  await readNodes();
  // The roster is the inventory the events socket replays. An inventory.get would be a fleet op, and a command
  // test counts every op. A frame that omits sessions has none: the lane has left.
  await new Promise<void>(resolve => {
    let seen = false;
    const timer = setTimeout(() => resolve(), 800);
    unsubscribe = client.events((event: FleetEvent) => {
      if (event.t === "health") noteHealth(event.node, event.body);
      else if (event.t === "inventory" && isRecord(event.body)) {
        replace(event.node, event.body.sessions);
        if (!seen) { seen = true; clearTimeout(timer); resolve(); }
      }
    });
  });

  const nodeForCreate = (): string | null => {
    for (const [node, state] of sessiond) if (state === "up") return node;
    for (const [node, state] of sessiond) if (offersStructuredLanes({ sessiond: { state } })) return node;
    return null;
  };

  const fail = (detail: string): SessionCommandResult => ({ ok: false, status: 400, detail });

  return {
    live: sessionId => sessions.get(sessionId) ?? null,
    byLane(cockpitId) {
      for (const row of sessions.values()) if (cockpitLaneId(row.laneId) === cockpitId) return row;
      return null;
    },
    async hostUp() {
      try { await readNodes(); } catch { return false; }
      for (const state of sessiond.values()) if (state === "up") return true;
      return false;
    },
    onGone(listener) { gone.add(listener); return () => { gone.delete(listener); }; },
    onHostDown(listener) { hostDown.add(listener); return () => { hostDown.delete(listener); }; },
    call(node, op, args, key) {
      return client.sessionOp({ node }, op, args, { personId: PERSON, ...(key === undefined ? {} : { key }) });
    },
    watch(node, sessionId, handlers) {
      return client.sessions({
        node, sessionId,
        onSnapshot: snapshot => handlers.snapshot(snapshot),
        onEvent: ev => handlers.event(ev.event),
        onEnd: end => handlers.end(end.reason),
      });
    },
    async command(body, key) {
      if (!isRecord(body) || typeof body.type !== "string") return fail("The hub does not carry out cockpit commands yet.");
      const idem = key === null || key === "" ? null : `${body.type}:${key}`;
      if (idem !== null && sent.has(idem)) return { ok: true };
      if (body.type === "lane.file") {
        const engine = body.engine === "claude" || body.engine === "pty" ? body.engine : null;
        const prompt = text(body.text);
        if (engine === null || prompt === null) return fail("A new lane needs an engine and some text.");
        const node = nodeForCreate();
        if (node === null) return fail("No session host is connected.");
        const answered = await client.sessionOp({ node }, "session.create", {
          title: prompt.slice(0, 80) || "New lane", cwd: "/work", engine, ...(engine === "claude" ? { prompt } : {}),
        }, { personId: PERSON, ...(key ? { key } : {}) });
        if (!isRecord(answered) || answered.ok !== true) return fail("The session host did not open the lane.");
        if (idem !== null) sent.add(idem);
        return { ok: true };
      }
      if (body.type === "lane.act" || body.type === "lane.undoFile") {
        const lane = text(body.laneId);
        const row = lane === null ? null : [...sessions.values()].find(item => cockpitLaneId(item.laneId) === lane) ?? null;
        if (row === null) return fail("No session lane with that id.");
        const op = body.type === "lane.undoFile" ? "session.remove" : body.act === "stop" ? "session.stop" : body.act === "restart" ? "session.restart" : null;
        if (op === null) return fail("That lane action is not carried out.");
        const answered = await client.sessionOp({ node: row.node }, op, { sessionId: row.sessionId }, { personId: PERSON, ...(key ? { key } : {}) });
        if (!isRecord(answered) || answered.ok !== true) return fail("The session host did not take the action.");
        if (idem !== null) sent.add(idem);
        return { ok: true };
      }
      return fail("The hub does not carry out cockpit commands yet.");
    },
    async answer(ask) {
      const row = sessions.get(ask.sessionId);
      if (!row) return { ok: false, rpcCode: -32050 };
      const answered = await client.sessionOp({ node: row.node }, "session.answer", {
        sessionId: ask.sessionId, actionId: ask.actionId,
        answer: { kind: "answers", answers: { [ask.title]: ask.text } },
      }, { personId: PERSON, key: `answer:${ask.sessionId}:${ask.actionId}` });
      const code = rpcCodeOf(answered);
      if (code !== null) return { ok: false, rpcCode: code };
      if (!isRecord(answered) || answered.ok !== true) return { ok: false, rpcCode: -32000 };
      return { ok: true };
    },
    close() { unsubscribe(); },
    // `name` is read by the relay when it rewrites a person's `by`. Kept on the object so a caller can show it.
    displayName: name(),
  };
}
