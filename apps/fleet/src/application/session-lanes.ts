// One node subscription per session, fanned out to every client of WS /v1/sessions (ADR-0046). Credit is granted
// as clients take events. A client that falls more than eventsBufferBytes behind is ended with resync; the others
// keep the subscription. A reconnect of the node subscribes again from the last seq delivered to a client, plus one.
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import { isNodeName, LIMITS, type FleetMessage } from "@morndo/protocol";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const GRANT = 8;

export type SessionClientMsg =
  | { t: "snapshot"; node: string; sessionId: string; snapshot: unknown }
  | { t: "ev"; node: string; sessionId: string; seq: number; event: unknown }
  | { t: "end"; node: string; sessionId: string; reason: string };

type Client = { ws: WebSocket; node: string; sessionId: string; lastSent: number; watching: boolean };
type Held = { seq: number; event: unknown };
type NodeSub = {
  node: string; sessionId: string; subId: string; credit: number; lastDelivered: number; clients: Set<Client>;
  held: boolean; snapshot?: unknown; snapSeq: number; events: Held[];
};

export class SessionLanes {
  #subs = new Map<string, NodeSub>();
  #bySub = new Map<string, NodeSub>();
  #send: (node: string, m: FleetMessage) => boolean;
  #grantTimers = new Set<ReturnType<typeof setTimeout>>();

  #stuck: (ws: WebSocket) => boolean;
  #sessions: (node: string) => boolean;

  constructor(send: (node: string, m: FleetMessage) => boolean, stuck?: (ws: WebSocket) => boolean, sessions?: (node: string) => boolean) {
    this.#send = send;
    this.#stuck = stuck ?? (ws => ws.isPaused);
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
        clients: new Set(), held: false, snapSeq: 0, events: [],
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
    const fromSeq = sub.lastDelivered > 0 ? sub.lastDelivered + 1 : 0;
    this.#bySub.delete(sub.subId);
    sub.subId = randomBytes(8).toString("hex");
    this.#bySub.set(sub.subId, sub);
    sub.credit = GRANT;
    this.#send(sub.node, {
      v: 1, t: "session.sub", subId: sub.subId, sessionId: sub.sessionId, credit: GRANT,
      ...(fromSeq > 0 ? { fromSeq } : {}),
    });
  }

  // A session frame from the node. "close" means the node sent an event past the credit it was granted.
  fromNode(node: string, msg: { t: string; subId?: unknown; seq?: unknown; event?: unknown; snapshot?: unknown; reason?: unknown }): "ok" | "close" {
    const subId = typeof msg.subId === "string" ? msg.subId : "";
    const sub = this.#bySub.get(subId);
    if (msg.t === "ev.session.end") {
      if (!sub || sub.node !== node) return "ok";
      if (msg.reason === "daemon_restart") {
        // The lane is still there. Hold the clients and subscribe again once the daemon is up.
        sub.held = true;
        return "ok";
      }
      this.#fan(sub, { t: "end", node: sub.node, sessionId: sub.sessionId, reason: typeof msg.reason === "string" ? msg.reason : "resync" });
      this.#subs.delete(`${sub.node}\n${sub.sessionId}`);
      this.#bySub.delete(sub.subId);
      return "ok";
    }
    if (msg.t === "ev.session.snapshot") {
      if (!sub || sub.node !== node) return "ok";
      const snap = msg.snapshot as { session?: { lastSeq?: unknown } } | null;
      const floor = snap && typeof snap.session?.lastSeq === "number" ? snap.session.lastSeq : 0;
      if (floor > sub.lastDelivered) sub.lastDelivered = floor;
      sub.snapshot = msg.snapshot;
      sub.snapSeq = floor;
      this.#fan(sub, { t: "snapshot", node: sub.node, sessionId: sub.sessionId, snapshot: msg.snapshot });
      return "ok";
    }
    if (msg.t !== "ev.session") return "ok";
    if (!sub || sub.node !== node) return "ok";
    const seq = typeof msg.seq === "number" ? msg.seq : 0;
    if (seq <= sub.lastDelivered) return "ok";
    if (sub.credit <= 0) return "close";
    sub.credit -= 1;
    sub.lastDelivered = seq;
    sub.events.push({ seq, event: msg.event });
    if (sub.events.length > 2000) sub.events.shift();
    this.#fan(sub, { t: "ev", node: sub.node, sessionId: sub.sessionId, seq, event: msg.event });
    if (sub.clients.size === 0) { this.#drop(sub); return "ok"; }
    if (sub.credit === 0) this.#grant(sub);
    return "ok";
  }

  #over(client: Client): boolean {
    return client.ws.bufferedAmount > LIMITS.eventsBufferBytes;
  }

  // A paused socket will not read. End it on this turn, which is the only turn a burst that never waits can see.
  // A socket that is still reading can sit over the limit until this turn returns to the event loop; check it then,
  // and end it only if it is still over.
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
      const stuck = this.#stuck(client.ws);
      if (stuck && this.#over(client)) { this.#end(sub, client); continue; }
      this.#write(client.ws, msg);
      if (msg.t === "ev") client.lastSent = msg.seq;
      if (stuck && this.#over(client)) this.#end(sub, client);
      else if (!stuck && this.#over(client)) this.#watch(sub, client);
    }
  }

  // A joiner with no fromSeq gets the snapshot as it stands and every event after it. A joiner that names a fromSeq
  // is replayed from there. Both happen before the client is added, so the next live event is not also a replay.
  #catchUp(ws: WebSocket, sub: NodeSub, client: Client, fromSeq: number): void {
    if (fromSeq > 0) {
      client.lastSent = fromSeq - 1;
      for (const ev of sub.events) {
        if (ev.seq < fromSeq) continue;
        this.#write(ws, { t: "ev", node: sub.node, sessionId: sub.sessionId, seq: ev.seq, event: ev.event });
        client.lastSent = ev.seq;
      }
      return;
    }
    if (sub.snapshot !== undefined) {
      this.#write(ws, { t: "snapshot", node: sub.node, sessionId: sub.sessionId, snapshot: sub.snapshot });
      client.lastSent = sub.snapSeq;
    }
    for (const ev of sub.events) {
      if (ev.seq <= client.lastSent) continue;
      this.#write(ws, { t: "ev", node: sub.node, sessionId: sub.sessionId, seq: ev.seq, event: ev.event });
      client.lastSent = ev.seq;
    }
  }

  // Credit that has been spent is handed back once every client that is still reading has drained. A client that
  // is buffering and still reading is falling behind, so it does not earn the node another grant. A paused socket
  // is not that reader: it does not hold the grant back, and the buffer limit ends it.
  #grant(sub: NodeSub): void {
    if (this.#behind(sub)) { this.#refill(sub); return; }
    this.#give(sub);
  }

  #behind(sub: NodeSub): boolean {
    return [...sub.clients].some(c => c.ws.readyState === c.ws.OPEN && !this.#stuck(c.ws) && c.ws.bufferedAmount > 0);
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
