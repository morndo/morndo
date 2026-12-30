// One session lane followed on one long-lived fleet stream (ADR-0046; hub relay R6a). The hub holds the session's
// latest snapshot and the events since it, for two readers: the board, which reads the open actions, and the relay,
// whose clients are each served from here (R1b): a snapshot with the events after it, or a replay from a seq the hub
// still holds. When what the hub holds no longer reaches back to its snapshot (it dropped the oldest events), a client
// that wants a snapshot waits for a fresh one, which the hub asks of the fleet by subscribing again: the fleet then
// answers from its own ring, or refreshes from the node.

import { CONVERSATION_CAP } from "@morndo/domain";
import type { SessionExit } from "./ports.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SIGNAL_WORD = /^SIG[A-Z0-9]{1,16}$/u;

function exitOf(value: Record<string, unknown>, at: string): SessionExit {
  const signal = value.signal;
  return {
    at,
    code: typeof value.code === "number" && Number.isSafeInteger(value.code) ? value.code : null,
    signal: signal == null ? null : typeof signal === "string" && SIGNAL_WORD.test(signal) ? signal : "a signal",
  };
}

// Above the fleet's own ring (2000 events, LIMITS.eventsBufferBytes): whatever the fleet replays to a joiner fits here,
// so a fresh subscription never comes back already out of reach.
const RING_EVENTS = 2500;
const RING_BYTES = 10 * 1024 * 1024;
// A subscribe that waits for a snapshot gives up after this. The Mac core's own call waits 30 s.
const SERVE_WAIT_MS = 20_000;
// A stream the fleet ended (not removed) is opened again after this, growing while it keeps ending.
const REOPEN_MS = [1000, 2000, 5000, 10_000, 30_000] as const;

/** The session protocol's EventEnvelope: the params of every session.event. */
export type Envelope = { sessionId: string; seq: number; at: string; event: Record<string, unknown> };
export type SubscribeResult = { mode: "snapshot"; snapshot: Record<string, unknown>; nextSeq: number } | { mode: "replay"; nextSeq: number };
export type PendingAction = Record<string, unknown> & { actionId: string };
/** One line of the session's main conversation, as the relay already carries it. */
export type SpokenLine = { id: string; at: number; role: "agent" | "principal"; text: string; by?: string };

/** One relay client's subscription to this session. Each call is made in order, and never after the sink is detached. */
export type FollowSink = {
  /** The subscribe's answer, sent before the first event. */
  answer(result: SubscribeResult): void;
  /** The next event: its seq is always the one after the last this sink got. */
  event(envelope: Envelope): void;
  /** The sink fell behind what the hub can give it, and is detached: the client subscribes again. */
  resync(lastSeq: number): void;
  /** The subscribe could not be served, and the sink is detached. */
  fail(code: number, message: string): void;
};
export type Attached = { detach(): void };

export type FollowHandlers = {
  onSnapshot(snapshot: unknown): void;
  onEvent(ev: { seq: number; event: unknown; at?: string }): void;
  onEnd(end: { reason: string }): void;
};
/** A fleet stream of one session (FleetClient.sessions, without fromSeq). */
export type OpenStream = (handlers: FollowHandlers) => { close(): void };

type Held = { env: Envelope; bytes: number };
type Sink = { sink: FollowSink; fromSeq: number | null; next: number; live: boolean; done: boolean; timer: ReturnType<typeof setTimeout> | null };

export class SessionFollow {
  readonly node: string;
  readonly sessionId: string;
  readonly createdAt: number;
  #open: OpenStream;
  #now: () => number;
  #onRemoved: () => void;
  #onIdle: () => void;
  #onLine: (line: SpokenLine) => void;
  #stream: { close(): void } | null = null;
  #token: object | null = null;
  #snapshot: Record<string, unknown> | null = null;
  #snapSeq = 0;
  #ring: Held[] = [];
  #ringBytes = 0;
  #lastSeq = 0;
  #pending = new Map<string, PendingAction>();
  // Each line with its place in the conversation: the order the daemon gave, then the order they came after it.
  #lines = new Map<string, SpokenLine & { n: number }>();
  #lineN = 0;
  #state: string | null = null;
  #exit: SessionExit | null = null;
  #sinks = new Set<Sink>();
  #ready: (() => void)[] = [];
  #refreshing = false;
  #closed = false;
  #reopen: ReturnType<typeof setTimeout> | null = null;
  #ends = 0;

  constructor(o: { node: string; sessionId: string; open: OpenStream; now: () => number; onRemoved: () => void; onIdle?: () => void; onLine?: (line: SpokenLine) => void }) {
    this.node = o.node;
    this.sessionId = o.sessionId;
    this.#open = o.open;
    this.#now = o.now;
    this.#onRemoved = o.onRemoved;
    this.#onIdle = o.onIdle ?? (() => {});
    this.#onLine = o.onLine ?? (() => {});
    this.createdAt = o.now();
    this.#connect();
  }

  /** Whether the hub has had a snapshot of this session. */
  get ready(): boolean { return this.#snapshot !== null; }
  /** The session's state as of the last snapshot and the events since, or null before the first snapshot. */
  get state(): string | null { return this.#state; }
  get exit(): SessionExit | null { return this.#exit; }
  get lastSeq(): number { return this.#lastSeq; }
  get sinks(): number { return this.#sinks.size; }
  get closed(): boolean { return this.#closed; }

  /** The open actions, oldest first. */
  pending(): PendingAction[] {
    const at = (a: PendingAction) => (typeof a.requestedAt === "string" ? Date.parse(a.requestedAt) : Number.NaN);
    return [...this.#pending.values()].sort((a, b) => (at(a) || 0) - (at(b) || 0));
  }

  action(actionId: string): PendingAction | null { return this.#pending.get(actionId) ?? null; }

  /** Resolves once there is a snapshot, or after `ms`, or at once when this follow is older than `ms` already. */
  whenReady(ms: number): Promise<void> {
    const left = this.createdAt + ms - this.#now();
    if (this.#snapshot !== null || this.#closed || left <= 0) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, left);
      this.#ready.push(finish);
    });
  }

  /**
   * A relay client's subscription: a replay from `fromSeq` when the hub holds every event from there, else a snapshot.
   * The answer, the events it is owed and the live events after them reach the sink in that order.
   */
  attach(fromSeq: number | null, sink: FollowSink): Attached {
    const s: Sink = { sink, fromSeq, next: 0, live: false, done: false, timer: null };
    if (this.#closed) {
      s.done = true;
      safely(() => sink.fail(-32050, "This person cannot use that session."));
      return { detach() {} };
    }
    this.#sinks.add(s);
    if (!this.#serve(s)) {
      s.timer = setTimeout(() => {
        if (s.live || s.done) return;
        this.#drop(s);
        safely(() => sink.fail(-32000, "The session host did not send the session in time."));
      }, SERVE_WAIT_MS);
      s.timer.unref?.();
    }
    return { detach: () => this.#drop(s) };
  }

  /** The stream ends here: no more events, no reconnect. Sinks still waiting for an answer are told. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#reopen) clearTimeout(this.#reopen);
    this.#reopen = null;
    this.#token = null;
    this.#stream?.close();
    this.#stream = null;
    for (const s of [...this.#sinks]) {
      const waiting = !s.live;
      this.#drop(s, false);
      if (waiting) safely(() => s.sink.fail(-32050, "This person cannot use that session."));
    }
    for (const done of this.#ready.splice(0)) done();
  }

  #connect(): void {
    if (this.#closed) return;
    this.#stream?.close();
    const token = {};
    this.#token = token;
    this.#stream = this.#open({
      onSnapshot: snap => { if (this.#token === token) this.#takeSnapshot(snap); },
      onEvent: ev => { if (this.#token === token) this.#takeEvent(ev); },
      onEnd: end => { if (this.#token === token) this.#ended(end.reason); },
    });
  }

  // A fresh snapshot for whoever waits for one: subscribe again, without fromSeq.
  #refresh(): void {
    if (this.#refreshing || this.#closed) return;
    this.#refreshing = true;
    this.#connect();
  }

  #ended(reason: string): void {
    if (reason === "removed") {
      this.close();
      this.#onRemoved();
      return;
    }
    // The fleet stopped this stream (resync, or its node no longer offers sessions): open it again, more slowly each
    // time it keeps ending. The fleet's client keeps the socket open after such an end, so this is the only reconnect.
    this.#token = null;
    this.#stream?.close();
    this.#stream = null;
    this.#refreshing = false;
    const wait = REOPEN_MS[Math.min(this.#ends, REOPEN_MS.length - 1)] ?? 30_000;
    this.#ends += 1;
    if (this.#reopen) clearTimeout(this.#reopen);
    this.#reopen = setTimeout(() => { this.#reopen = null; this.#connect(); }, wait);
    this.#reopen.unref?.();
  }

  #takeSnapshot(raw: unknown): void {
    if (!isRecord(raw)) return;
    const session = isRecord(raw.session) ? raw.session : {};
    const seq = typeof session.lastSeq === "number" && Number.isSafeInteger(session.lastSeq) && session.lastSeq >= 0 ? session.lastSeq : 0;
    this.#ends = 0;
    this.#refreshing = false;
    this.#snapshot = raw;
    this.#snapSeq = seq;
    // Events already here past the snapshot stay only when they follow it without a gap. The node can hand the first
    // live events on before the snapshot they come after.
    const after = this.#ring.filter(h => h.env.seq > seq);
    const joined = after.every((h, i) => h.env.seq === seq + 1 + i);
    this.#ring = joined ? after : [];
    this.#ringBytes = this.#ring.reduce((n, h) => n + h.bytes, 0);
    this.#lastSeq = this.#ring.at(-1)?.env.seq ?? seq;
    this.#pending = new Map();
    for (const item of Array.isArray(raw.pendingActions) ? raw.pendingActions : []) {
      if (isRecord(item) && typeof item.actionId === "string") this.#pending.set(item.actionId, item as PendingAction);
    }
    // The snapshot lists the conversation oldest first: that order stands, and a line already held keeps its time.
    const before = this.#lines;
    this.#lines = new Map();
    this.#lineN = 0;
    for (const item of Array.isArray(raw.items) ? raw.items : []) this.#keepLine(item, this.#now(), before);
    this.#state = typeof session.state === "string" ? session.state : null;
    this.#exit = isRecord(session.exit) && typeof session.exit.at === "string" ? exitOf(session.exit, session.exit.at) : null;
    for (const h of this.#ring) this.#apply(h.env);
    // A client that misses events this snapshot now stands for subscribes again; the others carry on.
    for (const s of [...this.#sinks]) {
      if (!s.live || s.done) continue;
      if (s.next <= this.#snapSeq || s.next > this.#lastSeq + 1) { this.#resync(s); continue; }
      this.#feed(s, s.next);
    }
    for (const s of [...this.#sinks]) if (!s.live) this.#serve(s);
    for (const done of this.#ready.splice(0)) done();
  }

  #takeEvent(ev: { seq: number; event: unknown; at?: string }): void {
    const seq = ev.seq;
    if (!Number.isSafeInteger(seq) || seq < 1 || !isRecord(ev.event)) return;
    // Before the first snapshot and the first event, any seq may come first.
    const known = this.#snapshot !== null || this.#ring.length > 0;
    if (known && seq <= this.#lastSeq) return;
    const env: Envelope = {
      sessionId: this.sessionId, seq,
      at: typeof ev.at === "string" ? ev.at : new Date(this.#now()).toISOString(),
      event: ev.event,
    };
    const gap = known && seq !== this.#lastSeq + 1;
    if (gap) {
      // What the hub holds no longer adds up to the session. Every client behind it subscribes again, and the hub asks
      // for a fresh snapshot, so its open actions and state are right again.
      this.#ring = [];
      this.#ringBytes = 0;
    }
    const bytes = Buffer.byteLength(JSON.stringify(env));
    this.#ring.push({ env, bytes });
    this.#ringBytes += bytes;
    while (this.#ring.length > RING_EVENTS || this.#ringBytes > RING_BYTES) {
      const dropped = this.#ring.shift();
      if (!dropped) break;
      this.#ringBytes -= dropped.bytes;
    }
    this.#lastSeq = seq;
    if (this.#snapshot !== null) this.#apply(env, !gap && !this.#refreshing);
    for (const s of [...this.#sinks]) {
      if (!s.live || s.done) continue;
      if (s.next === seq) { s.next = seq + 1; safely(() => s.sink.event(env)); }
      else if (s.next < seq) this.#resync(s);
    }
    if (gap && this.#snapshot !== null) this.#refresh();
  }

  /** The main conversation, assistant text and the person's, from the snapshot and item.completed. */
  lines(): SpokenLine[] {
    return [...this.#lines.values()].sort((a, b) => a.at - b.at || a.n - b.n).map(({ n: _n, ...line }) => line);
  }

  // What an event changes in the open actions, the state, and the conversation.
  #apply({ event, at }: Envelope, notify = true): void {
    if (event.type === "action.requested" && isRecord(event.action) && typeof event.action.actionId === "string") {
      this.#pending.set(event.action.actionId, event.action as PendingAction);
    } else if (event.type === "action.resolved" && typeof event.actionId === "string") {
      this.#pending.delete(event.actionId);
    } else if (event.type === "state" && typeof event.state === "string") {
      this.#state = event.state;
      if (event.state === "starting") this.#exit = null;
    } else if (event.type === "started") {
      this.#exit = null;
    } else if (event.type === "exited") {
      this.#exit = exitOf(event, at);
    } else if (event.type === "item.completed") {
      this.#keepLine(event.item, this.#now(), undefined, notify);
    }
  }

  // A complete assistant line, or a person's line, in the main conversation. A subagent's line stays under its call.
  #keepLine(item: unknown, at: number, earlier?: ReadonlyMap<string, SpokenLine>, notify = true): void {
    if (!isRecord(item)) return;
    const id = typeof item.itemId === "string" ? item.itemId : "";
    const text = typeof item.text === "string" ? item.text : "";
    const parent = item.parentToolUseId;
    if (id === "" || text === "" || (typeof parent === "string" && parent !== "")) return;
    if (item.kind === "assistant" && item.complete === false) return;
    const role = item.kind === "assistant" ? "agent" : item.kind === "user" ? "principal" : null;
    if (role === null) return;
    const had = this.#lines.get(id);
    const was = had ?? earlier?.get(id);
    const line: SpokenLine = { id, at: was?.at ?? at, role, text, ...(typeof item.by === "string" ? { by: item.by } : {}) };
    this.#lines.set(id, { ...line, n: had?.n ?? this.#lineN++ });
    if (notify && (had?.text !== text || had.role !== role)) safely(() => this.#onLine(line));
    while (this.#lines.size > CONVERSATION_CAP) {
      let oldest: (SpokenLine & { n: number }) | null = null;
      for (const line of this.#lines.values()) {
        if (oldest === null || line.at < oldest.at || (line.at === oldest.at && line.n < oldest.n)) oldest = line;
      }
      if (oldest === null) break;
      this.#lines.delete(oldest.id);
    }
  }

  // The snapshot and the events held reach the newest seq without a gap.
  #usable(): boolean {
    if (this.#snapshot === null) return false;
    const first = this.#ring[0];
    return first === undefined ? this.#lastSeq === this.#snapSeq : first.env.seq === this.#snapSeq + 1;
  }

  #serve(s: Sink): boolean {
    if (s.done || s.live) return true;
    if (this.#snapshot === null) return false;
    const from = s.fromSeq;
    if (from !== null) {
      const first = this.#ring[0]?.env.seq;
      if (from === this.#lastSeq + 1 || (first !== undefined && from >= first && from <= this.#lastSeq)) {
        return this.#go(s, { mode: "replay", nextSeq: from }, from);
      }
    }
    if (!this.#usable()) { this.#refresh(); return false; }
    return this.#go(s, { mode: "snapshot", snapshot: this.#snapshot, nextSeq: this.#snapSeq + 1 }, this.#snapSeq + 1);
  }

  #go(s: Sink, result: SubscribeResult, from: number): true {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.live = true;
    s.next = from;
    safely(() => s.sink.answer(result));
    this.#feed(s, from);
    return true;
  }

  // The events held from `from` on, then nothing more until the next live one.
  #feed(s: Sink, from: number): void {
    for (const h of this.#ring) {
      if (s.done) return;
      if (h.env.seq < from || h.env.seq < s.next) continue;
      s.next = h.env.seq + 1;
      safely(() => s.sink.event(h.env));
    }
    if (!s.done) s.next = this.#lastSeq + 1;
  }

  #resync(s: Sink): void {
    this.#drop(s);
    safely(() => s.sink.resync(this.#lastSeq));
  }

  #drop(s: Sink, idle = true): void {
    if (s.done) return;
    s.done = true;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    this.#sinks.delete(s);
    if (idle && this.#sinks.size === 0) this.#onIdle();
  }
}

// One client's failure never stops the others.
function safely(f: () => void): void {
  try { f(); } catch { /* the relay closes a socket it cannot write to */ }
}
