// A snapshot that answers a subscription made with fromSeq (review round 01, item 7). The daemon answers with a
// snapshot whenever it cannot replay from fromSeq: a seq past its log's end, as after a session log that lost its tail
// (crates/sessions/src/daemon/session.rs, subscribe). That is a valid answer: the fleet hands it to its clients as a
// snapshot, goes on from it, and never closes the node for it, so the node's reconnect cannot repeat it forever. The
// snapshot below has the shape the daemon sends (session, items, olderItems, pendingActions). Every name is made up.
import { describe, expect, it } from "vitest";
import { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

type Sent = Record<string, unknown>;

function socket(): { ws: { readyState: number; OPEN: number; bufferedAmount: number; send(s: string): void; on(ev: string, fn: () => void): void }; got: Sent[] } {
  const got: Sent[] = [];
  return {
    got,
    ws: { readyState: 1, OPEN: 1, bufferedAmount: 0, send: s => { got.push(JSON.parse(s) as Sent); }, on: () => {} },
  };
}

function lastSub(sent: Sent[]): Sent | undefined {
  return [...sent].reverse().find(m => m.t === "session.sub");
}

// What morndo-sessiond answers a subscribe it cannot replay for, as the node forwards it.
function daemonSnapshot(lastSeq: number): unknown {
  return {
    session: {
      sessionId: SID, engine: "claude", title: "notes", cwd: "/work/notes", createdAt: "2026-11-30T10:00:00.000Z",
      state: "idle", lastSeq, pendingActions: 0, claude: { model: "claude-haiku-5-5", permissionMode: "default" },
    },
    items: [{ kind: "user", itemId: "user:1-120", text: "the morning note", by: "ada-lane", parentToolUseId: null }],
    olderItems: false,
    pendingActions: [],
  };
}

describe("a snapshot answering a subscription made with fromSeq", () => {
  it("reaches the client as a snapshot, does not close the node, and the events after it follow", () => {
    const sent: Sent[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Sent); return true; });
    const client = socket();
    // the client last saw seq 40; the session's log holds 30 events
    lanes.client(client.ws as never, { t: "sub", node: "pc", sessionId: SID, fromSeq: 41 });
    const sub = lastSub(sent);
    expect(sub).toMatchObject({ t: "session.sub", sessionId: SID, fromSeq: 41 });
    const subId = String(sub?.subId);
    expect(lanes.fromNode("pc", { t: "ev.session.snapshot", subId, snapshot: daemonSnapshot(30) }), "the node is not closed for it").toBe("ok");
    expect(client.got.filter(m => m.t === "snapshot")).toEqual([
      { t: "snapshot", node: "pc", sessionId: SID, snapshot: daemonSnapshot(30) },
    ]);
    // the daemon's next events go on from the snapshot, though the client had seen seqs up to 40
    expect(lanes.fromNode("pc", { t: "ev.session", subId, seq: 31, event: { type: "state", state: "running" } })).toBe("ok");
    expect(lanes.fromNode("pc", { t: "ev.session", subId, seq: 32, event: { type: "state", state: "idle" } })).toBe("ok");
    expect(client.got.filter(m => m.t === "ev").map(m => m.seq)).toEqual([31, 32]);
    // and it is still the one snapshot a subscription may send
    expect(lanes.fromNode("pc", { t: "ev.session.snapshot", subId, snapshot: daemonSnapshot(32) })).toBe("ok");
    expect(client.got.at(-1)).toMatchObject({ t: "end", reason: "resync" });
  });

  it("is taken after the node reconnects and resubscribes from the last seq it delivered", () => {
    const sent: Sent[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Sent); return true; });
    const client = socket();
    lanes.client(client.ws as never, { t: "sub", node: "pc", sessionId: SID });
    const first = String(lastSub(sent)?.subId);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: first, snapshot: daemonSnapshot(5) });
    for (let seq = 6; seq <= 8; seq++) lanes.fromNode("pc", { t: "ev.session", subId: first, seq, event: { type: "state", state: "idle" } });
    lanes.fromNode("pc", { t: "ev.session.end", subId: first, reason: "daemon_restart" });
    // the node comes back; its daemon's log now ends at seq 6 (the tail after it was lost)
    lanes.welcome("pc");
    const resub = lastSub(sent);
    expect(resub).toMatchObject({ t: "session.sub", sessionId: SID, fromSeq: 9 });
    const again = String(resub?.subId);
    expect(lanes.fromNode("pc", { t: "ev.session.snapshot", subId: again, snapshot: daemonSnapshot(6) })).toBe("ok");
    expect(lanes.fromNode("pc", { t: "ev.session", subId: again, seq: 7, event: { type: "state", state: "running" } })).toBe("ok");
    expect(client.got.filter(m => m.t === "snapshot").map(m => (m.snapshot as { session: { lastSeq: number } }).session.lastSeq)).toEqual([5, 6]);
    expect(client.got.filter(m => m.t === "ev").map(m => m.seq)).toEqual([6, 7, 8, 7]);
    // a joiner now is served the new snapshot, then what followed it
    const joiner = socket();
    lanes.client(joiner.ws as never, { t: "sub", node: "pc", sessionId: SID });
    expect(joiner.got.map(m => (m.t === "ev" ? `ev ${String(m.seq)}` : String(m.t)))).toEqual(["snapshot", "ev 7"]);
  });
});
