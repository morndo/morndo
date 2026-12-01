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

function open(held: { now: boolean }, hooks: { begin?: (what: string) => () => void; op?: (op: string) => Promise<unknown> | undefined } = {}) {
  const asked: { op: string; params: unknown }[] = [];
  const lane = { node: "pc", sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", state: "idle", pending: 0, cwd: "/work/notes" };
  const lanes = {
    onGone: () => () => {},
    onHostDown: () => () => {},
    lane: (sessionId: string) => (sessionId === SID ? lane : null),
    openAsk: () => null,
    subscribe: () => ({ detach() {} }),
    op: async (_node: string, op: string, params: unknown) => { asked.push({ op, params }); const gate = hooks.op?.(op); if (gate) return gate; return { ok: true as const, result: op === "session.history" ? { items: [], more: false } : { ok: true } }; },
    hostUp: async () => true,
  };
  const ws = new StubSocket();
  relayCockpitSessions(ws as unknown as WebSocket, {
    lanes: lanes as unknown as SessionLanes, pingMs: 60_000, version: "0.0.0-test",
    caller: { check: () => ({}) as Authenticated, mayAct: () => true },
    held: () => held.now,
    ...(hooks.begin ? { begin: hooks.begin } : {}),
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

describe("a relay write is counted in flight for the update's drain", () => {
  const init = async (r: ReturnType<typeof open>) => {
    r.message({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } });
    await r.settle();
  };
  const counter = () => {
    const live = new Set<number>();
    let next = 0;
    return { live, begin: (_what: string) => { const n = ++next; live.add(n); return () => { live.delete(n); }; } };
  };

  it("counts a write forwarded before the hold until the host answers it", async () => {
    const held = { now: false };
    const c = counter();
    let answer: (value: unknown) => void = () => {};
    const r = open(held, { begin: c.begin, op: op => (op === "session.send" ? new Promise(resolve => { answer = resolve; }) : undefined) });
    await init(r);
    r.message({ jsonrpc: "2.0", id: 1, method: "session.send", params: { sessionId: SID, text: "Draft the note" } });
    await r.settle();
    held.now = true;
    expect(c.live.size, "the forwarded write is in flight when the hold starts").toBe(1);
    answer({ ok: true, result: { ok: true } });
    await r.settle();
    expect(c.live.size, "and counted down once answered").toBe(0);
    expect(r.ws.sent.find(f => f.id === 1)?.result).toEqual({ ok: true });
  });

  it("counts it down when the host fails, when the socket closed meanwhile, and not at all for a refused write or a read", async () => {
    const held = { now: false };
    const c = counter();
    const failures: ((reason: unknown) => void)[] = [];
    const r = open(held, { begin: c.begin, op: op => (op === "session.interrupt" ? new Promise((_, reject) => { failures.push(reject); }) : undefined) });
    await init(r);
    r.message({ jsonrpc: "2.0", id: 1, method: "session.interrupt", params: { sessionId: SID } });
    await r.settle();
    expect(c.live.size).toBe(1);
    failures[0]?.(new Error("the host went away"));
    await r.settle();
    expect(c.live.size, "a rejected op is counted down").toBe(0);

    r.message({ jsonrpc: "2.0", id: 2, method: "session.interrupt", params: { sessionId: SID } });
    await r.settle();
    expect(c.live.size).toBe(1);
    r.ws.emit("close");
    r.ws.readyState = 3;
    expect(c.live.size, "the socket closing does not forget a write the host still has").toBe(1);
    failures[1]?.(new Error("the host went away"));
    await r.settle();
    expect(c.live.size, "and the answer after the close counts it down").toBe(0);

    const r2 = open({ now: true }, { begin: c.begin });
    await init(r2);
    await r2.call(1, "session.send", { sessionId: SID, text: "Draft the note" });
    await r2.call(2, "session.history", { sessionId: SID });
    expect(c.live.size, "a refused write and a read are not counted").toBe(0);
  });
});
