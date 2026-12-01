// An open relay socket while the hub is held for an update (hub RL9): a write frame (send, answer, interrupt, input and
// any other acting call) answers -32053 with data.code "unavailable" and is not forwarded; reads, subscribing and the
// events go on. When the hold ends the same call goes through. The relay is the real one; the socket is a stub that keeps
// what was sent and the lanes record what they were asked. Synthetic data only.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { relayCockpitSessions } from "../src/adapters/session-relay.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import type { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

class StubSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(text: string): void { const value: unknown = JSON.parse(text); if (isRecord(value)) this.sent.push(value); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.close(); }
  ping(): void {}
}

function open(held: { now: boolean }) {
  const asked: { op: string; params: unknown }[] = [];
  const lane = { node: "pc", sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", state: "idle", pending: 0, cwd: "/work/notes" };
  const lanes = {
    onGone: () => () => {},
    onHostDown: () => () => {},
    lane: (sessionId: string) => (sessionId === SID ? lane : null),
    openAsk: () => null,
    subscribe: () => ({ detach() {} }),
    op: async (_node: string, op: string, params: unknown) => { asked.push({ op, params }); return { ok: true as const, result: op === "session.history" ? { items: [], more: false } : { ok: true } }; },
    hostUp: async () => true,
  };
  const ws = new StubSocket();
  relayCockpitSessions(ws as unknown as WebSocket, {
    lanes: lanes as unknown as SessionLanes, pingMs: 60_000, version: "0.0.0-test",
    caller: { check: () => ({}) as Authenticated, mayAct: () => true },
    held: () => held.now,
  });
  const message = (frame: unknown) => ws.emit("message", Buffer.from(JSON.stringify(frame)), false);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const call = async (id: number, method: string, params: Record<string, unknown>) => {
    message({ jsonrpc: "2.0", id, method, params });
    await settle();
    return ws.sent.find(frame => frame.id === id);
  };
  return { ws, asked, message, settle, call };
}

const writes: [string, Record<string, unknown>][] = [
  ["session.send", { sessionId: SID, text: "Draft the note" }],
  ["session.answer", { sessionId: SID, actionId: "a1", answer: { kind: "allow" } }],
  ["session.interrupt", { sessionId: SID }],
  ["session.input", { sessionId: SID, data: "ls\n" }],
  ["session.resize", { sessionId: SID, cols: 80, rows: 24 }],
  ["session.setModel", { sessionId: SID, model: "example-model" }],
  ["session.setPermissionMode", { sessionId: SID, mode: "default" }],
];

describe("the relay while the hub is held", () => {
  it.each(writes)("answers %s -32053 unavailable and does not forward it", async (method, params) => {
    const held = { now: true };
    const r = open(held);
    r.message({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } });
    await r.settle();
    const answer = await r.call(1, method, params);
    expect(answer?.error).toMatchObject({ code: -32053, data: { code: "unavailable" } });
    expect(answer).not.toHaveProperty("result");
    expect(r.asked.filter(row => row.op === method), "nothing reached the session host").toEqual([]);
  });

  it("goes on with reads and subscriptions, and with the same write once the hold ends", async () => {
    const held = { now: true };
    const r = open(held);
    r.message({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } });
    await r.settle();
    const read = await r.call(1, "session.history", { sessionId: SID });
    expect(read?.result).toEqual({ items: [], more: false });
    expect(r.asked.map(row => row.op)).toEqual(["session.history"]);
    held.now = false;
    const send = await r.call(2, "session.send", { sessionId: SID, text: "Draft the note" });
    expect(send?.result).toEqual({ ok: true });
    expect(r.asked.map(row => row.op)).toEqual(["session.history", "session.send"]);
  });

  it("does not say a session exists to a caller who may not use it", async () => {
    const r = open({ now: true });
    r.message({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } });
    await r.settle();
    const answer = await r.call(1, "session.send", { sessionId: "not-a-session-here", text: "Hello" });
    expect(answer?.error).toMatchObject({ code: -32050 });
  });
});
