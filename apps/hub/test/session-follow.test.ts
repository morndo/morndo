// One session lane's follow (hub relay R6a, R1b): what the hub holds of a session and how it serves the relay's
// subscriptions from it. The fleet stream is a script here, so the order of frames is the test's. Synthetic data only.
import { describe, expect, it } from "vitest";
import { CONVERSATION_CAP } from "@morndo/domain";
import { SessionFollow, type Envelope, type FollowHandlers, type FollowSink, type SubscribeResult } from "../src/application/session-follow.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AT = "2026-11-29T06:12:30.123Z";

type Script = { streams: FollowHandlers[]; closed: number; latest(): FollowHandlers };

function script(): Script {
  const s: Script = {
    streams: [], closed: 0,
    latest() { const h = s.streams.at(-1); if (!h) throw new Error("no stream"); return h; },
  };
  return s;
}

function follow(s: Script, o: { onRemoved?: () => void } = {}): SessionFollow {
  return new SessionFollow({
    node: "pc", sessionId: SID, now: () => Date.parse(AT),
    open: h => { s.streams.push(h); return { close: () => { s.closed += 1; } }; },
    onRemoved: o.onRemoved ?? (() => {}),
  });
}

type Seen = { answers: SubscribeResult[]; seqs: number[]; ats: string[]; resyncs: number[]; fails: number[] };
function sink(): FollowSink & { seen: Seen } {
  const seen: Seen = { answers: [], seqs: [], ats: [], resyncs: [], fails: [] };
  return {
    seen,
    answer: r => { seen.answers.push(r); },
    event: (e: Envelope) => { seen.seqs.push(e.seq); seen.ats.push(e.at); },
    resync: last => { seen.resyncs.push(last); },
    fail: code => { seen.fails.push(code); },
  };
}

const snapshot = (lastSeq: number, extra: Record<string, unknown> = {}) => ({ session: { sessionId: SID, lastSeq, state: "idle" }, items: [], pendingActions: [], ...extra });
const ev = (seq: number, event: Record<string, unknown> = { type: "state", state: "running" }, at?: string) => ({ seq, event, ...(at === undefined ? {} : { at }) });

describe("a session lane's follow", () => {
  it("keeps at most as many lines as a window's conversation", () => {
    const s = script();
    const f = follow(s);
    const items = Array.from({ length: CONVERSATION_CAP + 1 }, (_, i) => ({
      itemId: `m${String(i).padStart(4, "0")}`, kind: "assistant", text: `line ${i}`, complete: true,
    }));
    s.latest().onSnapshot(snapshot(1, { items }));
    const lines = f.lines();
    expect(lines).toHaveLength(CONVERSATION_CAP);
    expect(lines.some(line => line.id === "m0000")).toBe(false);
    expect(lines.some(line => line.id === `m${String(CONVERSATION_CAP).padStart(4, "0")}`)).toBe(true);
    f.close();
  });

  it("keeps the conversation's own order after a snapshot, whatever the item ids, and a line keeps the time it first had", () => {
    let now = Date.parse(AT);
    const s = script();
    const f = new SessionFollow({
      node: "pc", sessionId: SID, now: () => now,
      open: h => { s.streams.push(h); return { close: () => {} }; }, onRemoved: () => {},
    });
    // The daemon lists items oldest first; assistant ids are the API's, not time-ordered.
    const items = [
      { itemId: "msg_01Zz:0", kind: "assistant", complete: true, text: "first wording" },
      { itemId: "msg_01Aa:0", kind: "assistant", complete: true, text: "restated wording" },
    ];
    s.latest().onSnapshot(snapshot(2, { items }));
    expect(f.lines().map(l => l.id)).toEqual(["msg_01Zz:0", "msg_01Aa:0"]);
    const firstAt = f.lines().map(l => l.at);
    now += 60_000;
    s.latest().onSnapshot(snapshot(3, { items: [...items, { itemId: "msg_00Bb:0", kind: "assistant", complete: true, text: "newest" }] }));
    expect(f.lines().map(l => l.id)).toEqual(["msg_01Zz:0", "msg_01Aa:0", "msg_00Bb:0"]);
    expect(f.lines().slice(0, 2).map(l => l.at)).toEqual(firstAt);
    f.close();
  });

  it("answers a snapshot with the events after it, in the protocol's envelope, the daemon's time or the hub's", () => {
    const s = script();
    const f = follow(s);
    s.latest().onSnapshot(snapshot(4));
    s.latest().onEvent(ev(5, { type: "state", state: "running" }, "2026-11-29T06:00:00.000Z"));
    s.latest().onEvent(ev(6));
    const one = sink();
    f.attach(null, one);
    s.latest().onEvent(ev(7));
    expect(one.seen.answers.map(a => [a.mode, a.nextSeq])).toEqual([["snapshot", 5]]);
    expect(one.seen.seqs).toEqual([5, 6, 7]);
    expect(one.seen.ats).toEqual(["2026-11-29T06:00:00.000Z", AT, AT]);
  });

  it("replays from a seq it holds, answers the next seq at once, and gives a snapshot for one it does not hold", () => {
    const s = script();
    const f = follow(s);
    s.latest().onSnapshot(snapshot(10));
    for (const seq of [11, 12, 13]) s.latest().onEvent(ev(seq));
    const replay = sink();
    f.attach(12, replay);
    const next = sink();
    f.attach(14, next);
    const old = sink();
    f.attach(3, old);
    const ahead = sink();
    f.attach(99, ahead);
    expect({
      replay: [replay.seen.answers.map(a => a.mode), replay.seen.seqs],
      next: [next.seen.answers.map(a => [a.mode, a.nextSeq]), next.seen.seqs],
      old: [old.seen.answers.map(a => [a.mode, a.nextSeq]), old.seen.seqs],
      ahead: ahead.seen.answers.map(a => a.mode),
    }).toEqual({
      replay: [["replay"], [12, 13]],
      next: [[["replay", 14]], []],
      old: [[["snapshot", 11]], [11, 12, 13]],
      ahead: ["snapshot"],
    });
  });

  it("keeps events the node handed on before their snapshot, and waits for the snapshot before answering", () => {
    const s = script();
    const f = follow(s);
    const early = sink();
    f.attach(null, early);
    s.latest().onEvent(ev(8));
    s.latest().onEvent(ev(9));
    expect(early.seen.answers).toEqual([]);
    s.latest().onSnapshot(snapshot(7));
    expect({ answers: early.seen.answers.map(a => [a.mode, a.nextSeq]), seqs: early.seen.seqs, last: f.lastSeq }).toEqual({
      answers: [["snapshot", 8]], seqs: [8, 9], last: 9,
    });
  });

  it("asks the fleet for a fresh snapshot once the events it holds no longer reach back to its snapshot", () => {
    const s = script();
    const f = follow(s);
    s.latest().onSnapshot(snapshot(0));
    const big = "x".repeat(1024 * 1024);
    for (let seq = 1; seq <= 12; seq++) s.latest().onEvent(ev(seq, { type: "notice", level: "info", text: big }));
    const late = sink();
    f.attach(null, late);
    expect({ streams: s.streams.length, answered: late.seen.answers.length }).toEqual({ streams: 2, answered: 0 });
    s.latest().onSnapshot(snapshot(12));
    s.latest().onEvent(ev(13));
    expect({ answers: late.seen.answers.map(a => [a.mode, a.nextSeq]), seqs: late.seen.seqs }).toEqual({ answers: [["snapshot", 13]], seqs: [13] });
  });

  it("tells a client that missed events to subscribe again, and keeps the others", () => {
    const s = script();
    const f = follow(s);
    s.latest().onSnapshot(snapshot(2));
    const kept = sink();
    f.attach(null, kept);
    // A fresh snapshot that stands for events the client never got: it subscribes again.
    s.latest().onEvent(ev(3));
    s.latest().onSnapshot(snapshot(6));
    s.latest().onEvent(ev(7));
    const also = sink();
    f.attach(null, also);
    s.latest().onSnapshot(snapshot(7));
    s.latest().onEvent(ev(8));
    expect({ kept: [kept.seen.seqs, kept.seen.resyncs], also: [also.seen.seqs, also.seen.resyncs] }).toEqual({
      kept: [[3], [6]], also: [[7, 8], []],
    });
  });

  it("follows the open actions and the state, from the snapshot and the events after it", () => {
    const s = script();
    const f = follow(s);
    s.latest().onSnapshot(snapshot(1, { pendingActions: [{ actionId: "a1", kind: "permission", requestedAt: "2026-11-29T06:00:00.000Z" }] }));
    s.latest().onEvent(ev(2, { type: "action.requested", action: { actionId: "a2", kind: "plan", requestedAt: "2026-11-29T06:01:00.000Z" } }));
    s.latest().onEvent(ev(3, { type: "action.resolved", actionId: "a1", resolution: "allowed" }));
    s.latest().onEvent(ev(4, { type: "state", state: "waiting" }));
    expect({ pending: f.pending().map(a => a.actionId), state: f.state }).toEqual({ pending: ["a2"], state: "waiting" });
  });

  it("closes on removed and tells a subscription still waiting, and opens again on any other end", () => {
    const s = script();
    let removed = 0;
    const f = follow(s, { onRemoved: () => { removed += 1; } });
    const waiting = sink();
    f.attach(null, waiting);
    s.latest().onEnd({ reason: "removed" });
    expect({ removed, closed: f.closed, fails: waiting.seen.fails }).toEqual({ removed: 1, closed: true, fails: [-32050] });
    const t = script();
    const g = follow(t);
    t.latest().onSnapshot(snapshot(1));
    t.latest().onEnd({ reason: "resync" });
    expect({ streams: t.streams.length, closed: g.closed }).toEqual({ streams: 1, closed: false });
    g.close();
  });
});
