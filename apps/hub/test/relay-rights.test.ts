// The session relay under the rights table (S9, A6): a member with all of a lane's topic reads and answers its session, and the
// session host is asked as that person; everyone else, and anyone on an unplaced lane, gets -32050 and the host is not asked.
// The relay is the hub's real one over a real socket, the fleet a fake. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { formatSessionLaneId, parseSessionLaneId } from "@morndo/protocol";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ManagerChat } from "../src/application/manager-chat.ts";
import { PEOPLE, startRights, T1, type Name, type Rig } from "./helpers/rights.ts";

let rig: Rig | null = null;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await rig?.close();
  rig = null;
});

type Reply = { id?: number; result?: unknown; error?: { code: number; message: string; data?: unknown } };

async function relay(r: Rig, who: Name) {
  const ws = await r.hub.socket("/api/cockpit/sessions", r.cookies[who]!);
  sockets.push(ws);
  const replies: Reply[] = [];
  ws.on("message", data => { replies.push(JSON.parse((Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString("utf8")) as Reply); });
  let n = 0;
  const call = async (method: string, params: Record<string, unknown>): Promise<Reply> => {
    const id = ++n;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    for (let waited = 0; waited < 3000; waited += 20) {
      const found = replies.find(reply => reply.id === id);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`no answer to ${method}`);
  };
  const hello = await call("initialize", { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } });
  expect(hello.error, JSON.stringify(hello)).toBeUndefined();
  return { call, ws };
}

/** The session id behind a lane's cockpit id, as the roster lists it. */
function sessionOf(r: Rig, laneId: string): string {
  const entry = r.observation.snapshot().workers.find(worker => cockpitLaneId(worker.id) === laneId);
  const session = entry ? parseSessionLaneId(entry.id) : null;
  if (!session) throw new Error(`no session lane ${laneId}`);
  return session.sessionId;
}

const asked = (r: Rig, person: string) => r.fleet.calls.filter(call => call.person === person && call.op.startsWith("session.") && call.op !== "session.create");

it("only the owner on the Manager session sees the receipt tag", async () => {
  const sessionId = "00000000-0000-4000-8000-000000000057";
  const r = rig = await startRights({ sessions: [{ sessionId, title: "manager" }] });
  const workerId = formatSessionLaneId(r.fleet.node, sessionId);
  // The UI does not place the Manager in a topic. Seed a placement so the member passes the relay's lane check.
  r.hub.store.db.prepare("INSERT INTO lane_records (identity, cockpit_id, topic, module) VALUES (?, ?, ?, 'dev')")
    .run(`session:${workerId}`, cockpitLaneId(workerId), T1);

  const text = "Check the orchard gate.";
  let mark: string | undefined;
  const chat = new ManagerChat({
    store: r.hub.store, queue: null, now: Date.now, changed: () => {}, attachmentURL: id => id,
    sendToManager: async (_caller, _words, _request, _uploads, receipt) => { mark = receipt; return { ok: true, at: Date.now() }; },
  });
  try {
    await chat.send(r.hub.access.authenticate(r.cookies.owner!)!, { type: "message.send", threadId: "manager", text }, "orchard-send");
    expect(mark).toMatch(/^[0-9a-f]{32}$/);
    const item = { kind: "user", itemId: "orchard-echo", by: "owner", text: `${text} ⟨m:${mark}⟩` };
    const other = sessionOf(r, r.lanes.other);
    async function readEcho(who: Name, id: string) {
      const { call } = await relay(r, who);
      const reply = call("session.subscribe", { sessionId: id });
      const stream = () => r.fleet.streams.find(candidate => candidate.sessionId === id);
      await expect.poll(stream).toBeDefined();
      stream()!.onSnapshot({ session: { sessionId: id, lastSeq: 1, state: "idle" }, items: [item], pendingActions: [] });
      const answer = await reply;
      expect(answer.error, JSON.stringify(answer)).toBeUndefined();
      return (answer.result as { snapshot: { items: unknown[] } }).snapshot.items;
    }
    const clean = { ...item, text };
    expect(await readEcho("ada", sessionId)).toEqual([clean]);
    expect(await readEcho("owner", other)).toEqual([clean]);
    expect(await readEcho("owner", sessionId)).toEqual([{ ...clean, managerReceiptTag: mark }]);
  } finally { chat.stop(); }
});

it("a member with all on the lane's topic reads and answers its session, and their ops carry their person id", async () => {
  const r = rig = await startRights();
  const sessionId = sessionOf(r, r.lanes.build);
  const ada = await relay(r, "ada");

  const history = await ada.call("session.history", { sessionId });
  expect(history.error, JSON.stringify(history)).toBeUndefined();
  const sent = await ada.call("session.send", { sessionId, text: "Look at the build." });
  expect(sent.error, JSON.stringify(sent)).toBeUndefined();
  const answered = await ada.call("session.answer", { sessionId, actionId: "action-1", answer: { kind: "allow" } });
  expect(answered.error, JSON.stringify(answered)).toBeUndefined();
  expect(asked(r, PEOPLE.ada.id).map(call => call.op)).toEqual(["session.history", "session.send", "session.answer"]);
  expect(asked(r, "owner"), "the owner was not asked for her").toEqual([]);
  expect(asked(r, PEOPLE.ada.id).every(call => call.args.sessionId === sessionId)).toBe(true);

  // the owner's own ops are the owner's
  const owner = await relay(r, "owner");
  expect((await owner.call("session.send", { sessionId, text: "Noted." })).error).toBeUndefined();
  expect(asked(r, "owner").map(call => call.op)).toEqual(["session.send"]);

  // a member who is a lane's lead is not thereby let into another topic's lane: the second topic's session is the owner's
  expect((await ada.call("session.history", { sessionId: sessionOf(r, r.lanes.other) })).error?.code).toBe(-32050);

  // she loses the topic while connected: her next call is refused, and the host is not asked
  expect((await r.post("owner", { type: "access.set", topicId: T1, personId: PEOPLE.ada.id, access: { kind: "view" } })).status).toBe(200);
  const before = asked(r, PEOPLE.ada.id).length;
  const refused = await ada.call("session.send", { sessionId, text: "Still there?" });
  expect(refused.error?.code).toBe(-32050);
  expect(asked(r, PEOPLE.ada.id)).toHaveLength(before);
});

it("a view member, a member without access, and anyone on an unplaced lane get -32050", async () => {
  const r = rig = await startRights();
  const build = sessionOf(r, r.lanes.build);
  const bare = sessionOf(r, r.lanes.bare);
  const calls: [string, Record<string, unknown>][] = [
    ["session.history", {}], ["session.get", {}], ["session.subscribe", {}], ["session.send", { text: "Hello." }],
    ["session.answer", { actionId: "action-1", answer: { kind: "allow" } }], ["session.interrupt", {}], ["session.input", { data: "ls\n" }],
  ];
  const before = r.fleet.calls.length;
  for (const who of ["ben", "cleo", "dev"] as const) {
    const member = await relay(r, who);
    for (const [method, params] of calls) {
      const got = await member.call(method, { sessionId: build, ...params });
      expect([who, method, got.error?.code, got.error?.message]).toEqual([who, method, -32050, "This person cannot use that session."]);
    }
  }
  // a member with all of a topic has none of the lanes that sit in no topic
  const ada = await relay(r, "ada");
  for (const [method, params] of calls) {
    const got = await ada.call(method, { sessionId: bare, ...params });
    expect([method, got.error?.code]).toEqual([method, -32050]);
  }
  expect(r.fleet.calls.slice(before).filter(call => call.op.startsWith("session.") && call.op !== "session.create"), "the session host was never asked").toEqual([]);
  // the owner reaches the unplaced lane
  const owner = await relay(r, "owner");
  expect((await owner.call("session.history", { sessionId: bare })).error).toBeUndefined();
  // a socket is still the person's whole: a bad session id is the same refusal, never a 404 that tells it apart
  expect((await ada.call("session.history", { sessionId: "00000000-0000-4000-8000-0000000000ff" })).error?.code).toBe(-32050);
});
