import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelaySocketEvents, SessionRelay } from "../src/lib/session/relay.ts";

const path = "../src/lib/session/relay.ts";
const SID = "example-session";
const SERVER = { protocolVersion: "1.0", engines: ["claude", "pty"], server: { name: "Example", version: "1" } };
const AT = "2026-01-01T00:00:00Z";
const snapshot = {
  session: { sessionId: SID, engine: "claude", title: "Notes", cwd: "/example/notes", state: "idle", createdAt: AT, lastSeq: 7, pendingActions: 0 },
  items: [], pendingActions: [],
};
type Request = { id: number; method: string; params: Record<string, unknown> };
const notice = (method: string, params: object) => JSON.stringify({ jsonrpc: "2.0", method, params });
const event = (seq: number, sessionId = SID) => notice("session.event", { sessionId, seq, at: AT, event: { type: "state", state: "running" } });

const active: SessionRelay[] = [];
async function setup() {
  const { SessionRelay } = await import(path) as typeof import("../src/lib/session/relay.ts");
  const status = vi.fn();
  const snapshots = vi.fn();
  const events = vi.fn();
  const links: { handlers: RelaySocketEvents; calls: Request[]; close: ReturnType<typeof vi.fn> }[] = [];
  const relay = new SessionRelay({
    sessionId: SID, onStatus: status, onSnapshot: snapshots, onEvent: events,
    connect: handlers => {
      const link = { handlers, calls: [] as Request[], close: vi.fn() };
      links.push(link);
      return { send: (data: string) => link.calls.push(JSON.parse(data) as Request), close: link.close };
    },
  });
  active.push(relay);
  relay.start();
  function attach(index: number, replay?: number) {
    const link = links[index]!;
    link.handlers.open();
    expect(link.calls[0]).toMatchObject({ method: "initialize", params: { protocolVersion: "1.0" } });
    reply(link, 0, SERVER);
    expect(link.calls[1]).toMatchObject({ method: "session.subscribe", params: replay === undefined ? { sessionId: SID } : { sessionId: SID, fromSeq: replay } });
    expect(link.calls[1]?.params.fromSeq).toBe(replay);
    reply(link, 1, replay === undefined ? { mode: "snapshot", snapshot, nextSeq: 8 } : { mode: "replay", nextSeq: replay });
    return link;
  }
  function reply(link: (typeof links)[number], index: number, result: unknown) {
    link.handlers.message(JSON.stringify({ jsonrpc: "2.0", id: link.calls[index]?.id, result }));
  }
  return { status, snapshots, events, links, relay, attach, reply };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const client of active.splice(0)) client.close();
  vi.useRealTimers();
});

describe("the browser session relay", () => {
  it("initializes, accepts a first snapshot and matches concurrent replies by id", async () => {
    const r = await setup();
    const link = r.attach(0);
    expect(r.snapshots).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(r.status).toHaveBeenLastCalledWith("live");
    const send = r.relay.call("session.send", { sessionId: SID, text: "Draft the note" });
    const interrupt = r.relay.call("session.interrupt", { sessionId: SID });
    link.handlers.message(JSON.stringify({ jsonrpc: "2.0", id: link.calls[3]?.id, error: { code: -32052, message: "Confirm", data: { code: "step_up_required" } } }));
    r.reply(link, 2, { ok: true });
    await expect(interrupt).rejects.toMatchObject({ code: -32052, data: { code: "step_up_required" } });
    await expect(send).resolves.toEqual({ ok: true });
  });

  it("replays from the first missing sequence and ignores duplicate or foreign events", async () => {
    const r = await setup();
    const first = r.attach(0);
    for (const frame of [event(8), event(8), event(9, "other-session")]) first.handlers.message(frame);
    first.handlers.close(1006);
    await vi.advanceTimersByTimeAsync(1500);
    const back = r.attach(1, 9);
    back.handlers.message(event(9));
    first.handlers.message(event(10));
    expect(r.events.mock.calls.map(([frame]) => frame.seq)).toEqual([8, 9]);
    expect(r.snapshots).toHaveBeenCalledTimes(1);
  });

  it("takes a fresh snapshot after a host restart", async () => {
    const r = await setup();
    const first = r.attach(0);
    first.handlers.message(event(8));
    first.handlers.close(1012);
    await vi.advanceTimersByTimeAsync(1500);
    r.attach(1);
    expect(r.snapshots).toHaveBeenCalledTimes(2);
  });

  it.each(["gap", "resync", "malformed event"] as const)("requests a fresh snapshot on %s", async reason => {
    const r = await setup();
    const link = r.attach(0);
    const raw = reason === "gap" ? event(9)
      : reason === "resync" ? notice("session.resync", { sessionId: SID, lastSeq: 7 })
      : notice("session.event", { sessionId: SID, seq: 8, at: AT, event: { type: "item.delta", itemId: 31, text: false } });
    link.handlers.message(raw);
    expect(r.events).not.toHaveBeenCalled();
    expect(link.calls[2]).toMatchObject({ method: "session.subscribe", params: { sessionId: SID } });
    expect(link.calls[2]?.params.fromSeq).toBeUndefined();
    r.reply(link, 2, { mode: "snapshot", snapshot, nextSeq: 8 });
    expect(r.snapshots).toHaveBeenCalledTimes(2);
  });

  it("ends on 4401 and ignores late events after the view closes", async () => {
    const r = await setup();
    const link = r.attach(0);
    link.handlers.close(4401);
    expect(r.status).toHaveBeenLastCalledWith("signedOut");
    r.relay.close();
    link.handlers.message(event(8));
    await vi.advanceTimersByTimeAsync(1500);
    expect(r.events).not.toHaveBeenCalled();
    expect(r.links).toHaveLength(1);
  });

  it("ignores old-lane frames after leaving while a new lane opens", async () => {
    const left = await setup();
    const oldLink = left.attach(0);
    left.relay.close();
    const next = await setup();
    const current = next.attach(0);
    oldLink.handlers.message(event(8));
    oldLink.handlers.close(1006);
    current.handlers.message(event(8));
    await vi.advanceTimersByTimeAsync(1500);
    expect(left.events).not.toHaveBeenCalled();
    expect(left.links).toHaveLength(1);
    expect(next.events).toHaveBeenCalledTimes(1);
  });

  it("ends access on a forbidden unsubscribe for this lane", async () => {
    const r = await setup();
    const link = r.attach(0);
    link.handlers.message(notice("session.unsubscribed", { sessionId: SID, reason: "forbidden" }));
    expect(r.status).toHaveBeenLastCalledWith("forbidden");
    link.handlers.message(event(8));
    expect(r.events).not.toHaveBeenCalled();
  });

  it("rejects a dropped write as uncertain and sends only reads on its next connection", async () => {
    const r = await setup();
    const link = r.attach(0);
    const sent = r.relay.call("session.send", { sessionId: SID, text: "Keep these words" });
    link.handlers.close(1006);
    await expect(sent).rejects.toMatchObject({ uncertain: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(r.attach(1, 8).calls.map(call => call.method)).toEqual(["initialize", "session.subscribe"]);
  });
});
