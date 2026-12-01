// One node subscription per session, fanned out to every client of WS /v1/sessions (ADR-0046). Credit is granted
// when a client of that subscription has drained: the ones that keep up set the pace. A client that falls more
// than eventsBufferBytes behind is ended with resync; the others keep the subscription. The replay ring is the
// last 2000 events and at most eventsBufferBytes, and a joiner is served from it only when that cache has no gap.
// A reconnect of the node subscribes again from the last seq delivered to a client, plus one.
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import { isNodeName, LIMITS, type FleetMessage } from "@morndo/protocol";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const GRANT = 8;

// `at` on an event is the daemon's time for it, as the node passed it on; absent from a node from before it.
export type SessionClientMsg =
  | { t: "snapshot"; node: string; sessionId: string; snapshot: unknown }
  | { t: "ev"; node: string; sessionId: string; seq: number; event: unknown; at?: string }
  | { t: "end"; node: string; sessionId: string; reason: string };

type Client = { ws: WebSocket; node: string; sessionId: string; lastSent: number; watching: boolean };
type Held = { seq: number; event: unknown; at: string | undefined; bytes: number };
type NodeSub = {
  node: string; sessionId: string; subId: string; credit: number; lastDelivered: number; clients: Set<Client>;
  held: boolean; snapshot?: unknown; snapSeq: number; events: Held[]; bytes: number; gapped: boolean; refreshing: boolean;
  // True when this subId was opened without fromSeq, so the next snapshot is the one that was asked for.
  expectSnapshot: boolean;
  // Whether this subId has sent a snapshot or an event: a snapshot is only ever its first frame.
  framed: boolean;
  // The one terminal end this subId may send. A second one is an event the fleet did not ask for.
  ended: boolean;
};

export class SessionLanes {
  #subs = new Map<string, NodeSub>();
  #bySub = new Map<string, NodeSub>();
  #send: (node: string, m: FleetMessage) => boolean;
  #grantTimers = new Set<ReturnType<typeof setTimeout>>();
  // Sub ids that already took their one terminal end. A second end for one of them closes the node.
  #finished = new Set<string>();

  #sessions: (node: string) => boolean;

  constructor(send: (node: string, m: FleetMessage) => boolean, sessions?: (node: string) => boolean) {
    this.#send = send;
    this.#sessions = sessions ?? (() => true);
  }

  stop(): void {
    for (const t of this.#grantTimers) clearTimeout(t);
    this.#grantTimers.clear();
  }

  // A client socket. `send` is the first frame it asked for. False when the frame is not a subscription.
  client(ws: WebSocket, raw: unknown): boolean {
    const msg = raw as { t?: unknown; node?: unknown; sessionId?: unknown; fromSeq?: unknown };
    if (msg.t !== "sub" && msg.t !== "unsub") return false;
    if (typeof msg.node !== "string" || typeof msg.sessionId !== "string") return false;
    if (!isNodeName(msg.node) || !SESSION_ID.test(msg.sessionId)) return false;
    if (msg.fromSeq !== undefined && (typeof msg.fromSeq !== "number" || !Number.isInteger(msg.fromSeq) || msg.fromSeq < 0)) return false;
    const key = `${msg.node}\n${msg.sessionId}`;
    if (msg.t === "unsub") {
      const sub = this.#subs.get(key);
      if (!sub) return true;
      for (const client of [...sub.clients]) if (client.ws === ws) sub.clients.delete(client);
      if (sub.clients.size === 0) this.#drop(sub);
      return true;
    }
    if (!this.#sessions(msg.node)) {
      this.#write(ws, { t: "end", node: msg.node, sessionId: msg.sessionId, reason: "resync" });
      return true;
    }
    const fromSeq = typeof msg.fromSeq === "number" ? msg.fromSeq : 0;
    const seen = fromSeq > 0 ? fromSeq - 1 : 0;
    const client: Client = { ws, node: msg.node, sessionId: msg.sessionId, lastSent: seen, watching: false };
    let sub = this.#subs.get(key);
    if (!sub) {
      sub = {
        node: msg.node, sessionId: msg.sessionId, subId: randomBytes(8).toString("hex"), credit: GRANT, lastDelivered: seen,
        clients: new Set(), held: false, snapSeq: 0, events: [], bytes: 0, gapped: false, refreshing: false,
        expectSnapshot: fromSeq === 0, framed: false, ended: false,
      };
      this.#subs.set(key, sub);
      this.#bySub.set(sub.subId, sub);
      this.#send(sub.node, {
        v: 1, t: "session.sub", subId: sub.subId, sessionId: sub.sessionId, credit: GRANT,
        ...(fromSeq > 0 ? { fromSeq } : {}),
      });
    } else this.#catchUp(ws, sub, client, fromSeq);
    sub.clients.add(client);
    ws.on("close", () => {
      sub?.clients.delete(client);
      if (sub && sub.clients.size === 0 && this.#subs.get(key) === sub) this.#drop(sub);
    });
    return true;
  }

  // The node's daemon answered again. Subscriptions ended by its restart subscribe from the last seq, plus one.
  daemonUp(node: string): void {
    for (const sub of [...this.#subs.values()]) {
      if (sub.node !== node || !sub.held || sub.clients.size === 0) continue;
      if (!this.#sessions(sub.node)) { this.#release(sub); continue; }
      sub.held = false;
      this.#resub(sub);
    }
  }

  // The node connected again. A hello that does not name sessions ends the subscription here, with no frame to the node.
  welcome(node: string): void {
    for (const sub of [...this.#subs.values()]) {
      if (sub.node !== node || sub.clients.size === 0) continue;
      if (!this.#sessions(sub.node)) { this.#release(sub); continue; }
      this.#resub(sub);
    }
  }

  #resub(sub: NodeSub): void {
    // A refresh that met a restart still has no snapshot. Ask again without fromSeq so this viewer, and the next, get one.
    if (sub.refreshing) {
      this.#refresh(sub);
      return;
    }
    const fromSeq = sub.lastDelivered > 0 ? sub.lastDelivered + 1 : 0;
    this.#bySub.delete(sub.subId);
    sub.subId = randomBytes(8).toString("hex");
    this.#bySub.set(sub.subId, sub);
    sub.credit = GRANT;
    sub.expectSnapshot = fromSeq === 0;
    sub.framed = false;
    sub.ended = false;
    this.#send(sub.node, {
      v: 1, t: "session.sub", subId: sub.subId, sessionId: sub.sessionId, credit: GRANT,
      ...(fromSeq > 0 ? { fromSeq } : {}),
    });
  }

  // A session frame from the node. "close" means the node sent an event past the credit it was granted.
  fromNode(node: string, msg: { t: string; subId?: unknown; seq?: unknown; event?: unknown; at?: unknown; snapshot?: unknown; reason?: unknown }): "ok" | "close" {
    const subId = typeof msg.subId === "string" ? msg.subId : "";
    const sub = this.#bySub.get(subId);
    if (msg.t === "ev.session.end") {
      if (!sub || sub.node !== node) return this.#finished.has(subId) ? "close" : "ok";
      if (msg.reason === "daemon_restart") {
        // The lane is still there. Hold the clients and subscribe again once the daemon is up.
        sub.held = true;
        return "ok";
      }
      if (sub.ended) return "close";
      sub.ended = true;
      this.#finished.add(sub.subId);
      if (this.#finished.size > 4000) {
        const first = this.#finished.values().next().value;
        if (first !== undefined) this.#finished.delete(first);
      }
      this.#fan(sub, { t: "end", node: sub.node, sessionId: sub.sessionId, reason: typeof msg.reason === "string" ? msg.reason : "resync" });
      this.#subs.delete(`${sub.node}\n${sub.sessionId}`);
      this.#bySub.delete(sub.subId);
      return "ok";
    }
    if (msg.t === "ev.session.snapshot") {
      if (!sub || sub.node !== node) return "ok";
      // A snapshot is a subscription's first frame: the one a subscription without fromSeq asked for, or the daemon's
      // answer to a fromSeq it cannot replay from (a seq past its log's end). A second, or one after an event, is the
      // same as an event past the granted credit.
      if (sub.framed) return "close";
      sub.framed = true;
      const snap = msg.snapshot as { session?: { lastSeq?: unknown } } | null;
      const floor = snap && typeof snap.session?.lastSeq === "number" ? snap.session.lastSeq : 0;
      if (!sub.expectSnapshot) {
        // The daemon could not replay from the seq asked. Its snapshot replaces what the clients hold, and what follows
        // goes on from it: seqs past it that a client saw before belong to a record the daemon no longer has.
        sub.lastDelivered = floor;
        sub.events = [];
        sub.bytes = 0;
        for (const client of sub.clients) client.lastSent = floor;
      } else if (floor > sub.lastDelivered) sub.lastDelivered = floor;
      sub.expectSnapshot = false;
      sub.snapshot = msg.snapshot;
      sub.snapSeq = floor;
      while (sub.events.length > 0 && sub.events[0]!.seq <= floor) sub.bytes -= sub.events.shift()!.bytes;
      sub.gapped = sub.events.length > 0 && sub.events[0]!.seq !== floor + 1;
      sub.refreshing = false;
      this.#fan(sub, { t: "snapshot", node: sub.node, sessionId: sub.sessionId, snapshot: msg.snapshot });
      return "ok";
    }
    if (msg.t !== "ev.session") return "ok";
    if (!sub || sub.node !== node) return "ok";
    const seq = typeof msg.seq === "number" ? msg.seq : 0;
    sub.framed = true;
    if (seq <= sub.lastDelivered) return "ok";
    if (sub.credit <= 0) return "close";
    sub.credit -= 1;
    sub.lastDelivered = seq;
    const at = typeof msg.at === "string" ? msg.at : undefined;
    this.#remember(sub, seq, msg.event, at);
    this.#fan(sub, { t: "ev", node: sub.node, sessionId: sub.sessionId, seq, event: msg.event, ...(at === undefined ? {} : { at }) });
    if (sub.clients.size === 0) { this.#drop(sub); return "ok"; }
    if (sub.credit === 0) this.#grant(sub);
    return "ok";
  }

  #over(client: Client): boolean {
    return client.ws.bufferedAmount > LIMITS.eventsBufferBytes;
  }

  // A socket can sit over the limit until this turn returns to the event loop. Notice it after the write, and end
  // it on the check a moment later only if it is still over.
  #end(sub: NodeSub, client: Client): void {
    this.#write(client.ws, { t: "end", node: sub.node, sessionId: sub.sessionId, reason: "resync" });
    sub.clients.delete(client);
  }

  #watch(sub: NodeSub, client: Client): void {
    if (client.watching) return;
    client.watching = true;
    const timer = setTimeout(() => {
      this.#grantTimers.delete(timer);
      client.watching = false;
      if (!sub.clients.has(client) || client.ws.readyState !== client.ws.OPEN) return;
      if (this.#over(client)) this.#end(sub, client);
    }, 100);
    this.#grantTimers.add(timer);
  }

  #fan(sub: NodeSub, msg: SessionClientMsg): void {
    for (const client of [...sub.clients]) {
      if (client.ws.readyState !== client.ws.OPEN) { sub.clients.delete(client); continue; }
      if (msg.t === "ev" && msg.seq <= client.lastSent) continue;
      this.#write(client.ws, msg);
      if (msg.t === "ev") client.lastSent = msg.seq;
      else if (msg.t === "snapshot") client.lastSent = Math.max(client.lastSent, sub.snapSeq);
      if (this.#over(client)) this.#watch(sub, client);
    }
  }

  #frameBytes(sub: NodeSub, seq: number, event: unknown, at: string | undefined): number {
    return Buffer.byteLength(JSON.stringify({ t: "ev", node: sub.node, sessionId: sub.sessionId, seq, event, ...(at === undefined ? {} : { at }) }));
  }

  // The ring is what a joiner can be shown without asking the node. Dropping the front, or an event that cannot
  // fit, leaves a gap: the next joiner has to be caught up from a new snapshot, not from this cache.
  #remember(sub: NodeSub, seq: number, event: unknown, at: string | undefined): void {
    const bytes = this.#frameBytes(sub, seq, event, at);
    if (bytes > LIMITS.eventsBufferBytes) { sub.gapped = true; return; }
    if (sub.events.length > 0 && seq !== sub.events[sub.events.length - 1]!.seq + 1) sub.gapped = true;
    if (sub.events.length === 0 && sub.snapshot !== undefined && seq !== sub.snapSeq + 1) sub.gapped = true;
    sub.events.push({ seq, event, at, bytes });
    sub.bytes += bytes;
    while (sub.events.length > 2000 || sub.bytes > LIMITS.eventsBufferBytes) {
      const dropped = sub.events.shift();
      if (!dropped) break;
      sub.bytes -= dropped.bytes;
      sub.gapped = true;
    }
  }

  #contiguous(events: Held[]): boolean {
    for (let i = 1; i < events.length; i++) if (events[i]!.seq !== events[i - 1]!.seq + 1) return false;
    return true;
  }

  // The cache covers a joiner when replaying it would not skip a seq and would not start past the snapshot.
  #covers(sub: NodeSub, fromSeq: number): boolean {
    if (sub.gapped || sub.refreshing || !this.#contiguous(sub.events)) return false;
    if (fromSeq > 0) {
      if (sub.events.length === 0) return fromSeq > sub.lastDelivered;
      const first = sub.events[0]!.seq;
      const last = sub.events[sub.events.length - 1]!.seq;
      if (fromSeq > last) return true;
      return first <= fromSeq;
    }
    // No snapshot yet. A subscription that asked for one covers a joiner: it is fanned when it arrives.
    // A fromSeq subscription never asked, so the joiner needs a current snapshot of its own.
    if (sub.snapshot === undefined) return sub.expectSnapshot && sub.events.length === 0;
    if (sub.events.length === 0) return true;
    return sub.events[0]!.seq === sub.snapSeq + 1;
  }

  #replay(sub: NodeSub, fromSeq: number): SessionClientMsg[] {
    const out: SessionClientMsg[] = [];
    if (fromSeq > 0) {
      for (const ev of sub.events) {
        if (ev.seq < fromSeq) continue;
        out.push(this.#evOf(sub, ev));
      }
      return out;
    }
    if (sub.snapshot !== undefined) out.push({ t: "snapshot", node: sub.node, sessionId: sub.sessionId, snapshot: sub.snapshot });
    for (const ev of sub.events) {
      if (ev.seq <= (sub.snapshot !== undefined ? sub.snapSeq : 0)) continue;
      out.push(this.#evOf(sub, ev));
    }
    return out;
  }

  #evOf(sub: NodeSub, ev: Held): SessionClientMsg {
    return { t: "ev", node: sub.node, sessionId: sub.sessionId, seq: ev.seq, event: ev.event, ...(ev.at === undefined ? {} : { at: ev.at }) };
  }

  // A fresh subscription, with no fromSeq, so the node's snapshot is the current one and every client receives it.
  #refresh(sub: NodeSub): void {
    sub.refreshing = true;
    sub.gapped = true;
    sub.events = [];
    sub.bytes = 0;
    sub.snapshot = undefined;
    sub.expectSnapshot = true;
    sub.framed = false;
    sub.ended = false;
    this.#bySub.delete(sub.subId);
    sub.subId = randomBytes(8).toString("hex");
    sub.credit = GRANT;
    this.#bySub.set(sub.subId, sub);
    this.#send(sub.node, { v: 1, t: "session.sub", subId: sub.subId, sessionId: sub.sessionId, credit: GRANT });
  }

  // A joiner is written before it is added, so the next live event is not also a replay. The cache is used only
  // when it has no gap and the write fits in the buffer; otherwise the node is asked for a current snapshot.
  #catchUp(ws: WebSocket, sub: NodeSub, client: Client, fromSeq: number): void {
    if (!this.#covers(sub, fromSeq)) {
      if (!sub.refreshing) this.#refresh(sub);
      return;
    }
    const frames = this.#replay(sub, fromSeq);
    let bytes = ws.bufferedAmount;
    for (const msg of frames) bytes += Buffer.byteLength(JSON.stringify(msg));
    if (bytes > LIMITS.eventsBufferBytes) {
      if (!sub.refreshing) this.#refresh(sub);
      return;
    }
    if (fromSeq > 0) client.lastSent = fromSeq - 1;
    for (const msg of frames) {
      this.#write(ws, msg);
      if (msg.t === "ev") client.lastSent = msg.seq;
      else if (msg.t === "snapshot") client.lastSent = Math.max(client.lastSent, sub.snapSeq);
    }
  }

  // One open client with nothing left in its buffer is enough. The clients that keep up set the pace; a client
  // that is still buffering keeps its own bytes and does not stop the grant.
  #grant(sub: NodeSub): void {
    if (this.#behind(sub)) { this.#refill(sub); return; }
    this.#give(sub);
  }

  #behind(sub: NodeSub): boolean {
    const open = [...sub.clients].filter(c => c.ws.readyState === c.ws.OPEN);
    return open.length > 0 && open.every(c => c.ws.bufferedAmount > 0);
  }

  #give(sub: NodeSub): void {
    sub.credit += GRANT;
    this.#send(sub.node, { v: 1, t: "session.credit", subId: sub.subId, n: GRANT });
  }

  #refill(sub: NodeSub): void {
    const timer = setTimeout(() => {
      this.#grantTimers.delete(timer);
      if (!this.#subs.has(`${sub.node}\n${sub.sessionId}`) || sub.clients.size === 0) return;
      if (this.#behind(sub)) { this.#refill(sub); return; }
      this.#give(sub);
    }, 15);
    this.#grantTimers.add(timer);
  }

  #release(sub: NodeSub): void {
    this.#fan(sub, { t: "end", node: sub.node, sessionId: sub.sessionId, reason: "resync" });
    this.#subs.delete(`${sub.node}\n${sub.sessionId}`);
    this.#bySub.delete(sub.subId);
  }

  #drop(sub: NodeSub): void {
    this.#subs.delete(`${sub.node}\n${sub.sessionId}`);
    this.#bySub.delete(sub.subId);
    if (this.#sessions(sub.node)) this.#send(sub.node, { v: 1, t: "session.unsub", subId: sub.subId });
  }

  #write(ws: WebSocket, msg: SessionClientMsg): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}
