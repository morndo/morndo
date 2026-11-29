// A relay subscription whose socket closes while its first answer or replay is written (hub relay round 07, F8). The
// lane's follow is the real one over a scripted stream; the socket is a stub, because only a stub can fill its output
// buffer at the moment the replay is written, which the real-fleet rig cannot time. Synthetic data only.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { relayCockpitSessions } from "../src/adapters/session-relay.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { SessionFollow, type FollowHandlers } from "../src/application/session-follow.ts";
import type { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AT = "2026-11-29T06:00:00.000Z";

// The output buffer reads over the relay's 32 MiB limit once `fullAfter` frames were written.
class StubSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  closedWith: number | null = null;
  fullAfter = Infinity;
  get bufferedAmount(): number { return this.sent.length >= this.fullAfter ? 64 * 1024 * 1024 : 0; }
  send(text: string): void { this.sent.push(text); }
  close(code: number): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closedWith = code;
    queueMicrotask(() => this.emit("close", code));
  }
  terminate(): void { this.close(1006); }
  ping(): void {}
}

describe("a relay subscription whose socket closes during its first answer", () => {
  it("leaves the lane's follow holding no subscriber", async () => {
    let stream: FollowHandlers | null = null;
    const follow = new SessionFollow({ node: "pc", sessionId: SID, now: () => Date.parse(AT), open: h => { stream = h; return { close() {} }; }, onRemoved() {} });
    const handlers = stream as FollowHandlers | null;
    if (!handlers) throw new Error("the follow opened no stream");
    handlers.onSnapshot({ session: { sessionId: SID, lastSeq: 2, state: "idle" }, items: [], pendingActions: [] });
    for (const seq of [3, 4, 5]) handlers.onEvent({ seq, event: { type: "state", state: "running" }, at: AT });
    const lane = { node: "pc", sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", state: "idle", pending: 0, cwd: "/work/notes" };
    const lanes = {
      onGone: () => () => {},
      onHostDown: () => () => {},
      lane: (sessionId: string) => (sessionId === SID ? lane : null),
      subscribe: (_sessionId: string, fromSeq: number | null, sink: Parameters<SessionFollow["attach"]>[1]) => follow.attach(fromSeq, sink),
      op: async () => ({ ok: true as const, result: {} }),
      hostUp: async () => true,
    };
    const ws = new StubSocket();
    relayCockpitSessions(ws as unknown as WebSocket, {
      lanes: lanes as unknown as SessionLanes, pingMs: 60_000, version: "0.0.0-test",
      caller: { check: () => ({}) as Authenticated, mayAct: () => true },
    });
    ws.emit("message", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } })), false);
    await new Promise(resolve => setTimeout(resolve, 10));
    // The subscribe's answer goes out; the replay after it finds the socket over its limit, and the relay closes it.
    ws.fullAfter = ws.sent.length + 1;
    ws.emit("message", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.subscribe", params: { sessionId: SID } })), false);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect({ closed: ws.closedWith, sinks: follow.sinks }, "the closed socket's subscription is off the follow").toEqual({ closed: 1013, sinks: 0 });
    follow.close();
  });
});
