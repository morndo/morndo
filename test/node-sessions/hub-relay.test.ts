// The hub's session relay on the real fleet (hub relay round 05, RT): a real morndo-fleet, a real node agent and the
// real morndo-sessiond running the scripted CLI (scripts/fixtures/fake-claude.mjs), with the hub in this process and a
// tap that records what crosses between them (fleet-tap.ts). The client speaks the relay as the Mac core does and checks
// every frame (core-relay.ts). Keys, argument shapes, answer kinds and event envelopes are the real ones. Each test
// names the behaviour and fails on that assertion while the hub does not do it. MORNDO_SESSIONS_BIN unset fails these
// before any process starts. Synthetic data only.
import { createECDH, createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { validate } from "@morndo/cockpit-api";
import { kindCode } from "@morndo/domain";
import { fleetDeliveries } from "../../apps/hub/src/adapters/fleet-deliveries.ts";
import { cockpitLaneId } from "../../apps/hub/src/application/cockpit.ts";
import type { CoreRelay, Reply } from "./core-relay.ts";
import { nextSessionEvent } from "./daemon.ts";
import { NODE, OFFICE, PERSON, STRANGER, startRig, type Ask, type HubRig, type Lane, type Rig } from "./hub-relay-rig.ts";

const BIG = 3 * 1024 * 1024;                                   // the scripted CLI's bigpermission input
// The fleet's key rule (apps/fleet/src/adapters/op-body.ts): a client's namespace, a colon, printable ASCII.
const FLEET_KEY = /^[a-z]{1,16}:[\x21-\x7e]{1,239}$/;
const Q1 = "Which file name should I use?";                    // the scripted CLI's first question
const ACTING = ["session.send", "session.answer", "session.interrupt", "session.input", "session.resize", "session.setModel", "session.setPermissionMode"];
// An API-key shape, built here so no key-like literal sits in the tree (apps/hub/test/view-redact.test.ts does the same).
const SECRET = `sk-ant-api03-${"q".repeat(24)}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// The Mac's Idempotency-Key: Swift's UUID().uuidString (apps/mac/Morndo/Hub/ActionKeys.swift).
const appKey = () => randomUUID().toUpperCase();
// A key the fleet takes both as it is and behind the cockpit: prefix, for a test that is not about keys (finding 2).
const anyKey = () => `x:${randomUUID()}`;
const outcome = (reply: Reply | null): unknown => (reply === null ? "no reply" : reply.error ? reply.error : "ok");
const resultOf = (reply: Reply | null): Record<string, unknown> => (isRecord(reply?.result) ? reply.result : {});
const errorCode = (reply: Reply | null): number | null => reply?.error?.code ?? null;
// The cockpit contract's code on a JSON-RPC refusal, carried in the error's data.
const contractCode = (reply: Reply | null): string | null => {
  const data = reply?.error?.data;
  return isRecord(data) && typeof data.code === "string" ? data.code : null;
};
const range = (from: number, to: number): number[] => (to < from ? [] : Array.from({ length: to - from + 1 }, (_, i) => from + i));

function longest(value: unknown): number {
  let best = 0;
  const walk = (v: unknown) => {
    if (typeof v === "string") best = Math.max(best, v.length);
    else if (Array.isArray(v)) for (const item of v) walk(item);
    else if (isRecord(v)) for (const item of Object.values(v)) walk(item);
  };
  walk(value);
  return best;
}

// The scripted CLI's answers: to the prompt most lanes here start with, and to "SCENARIO hello".
const NOTED = "echo: remember the note";
const HELLO = "Hello from the fake.";

// The session's record, from the daemon, once the turn whose answer holds `reply` is over: the answer is in the
// conversation and the daemon says idle. Read again a moment later, so lastSeq is that turn's last event.
async function afterTurn(rig: Rig, sessionId: string, reply: string): Promise<Record<string, unknown>> {
  await rig.until(`the turn that answers "${reply}"`, async () => {
    const said = (await rig.history(sessionId)).some(item => item.kind === "assistant" && typeof item.text === "string" && item.text.includes(reply));
    return said && (await rig.info(sessionId))?.state === "idle";
  }, 20_000);
  await delay(300);
  const record = await rig.info(sessionId);
  if (!record) throw new Error(`the daemon no longer knows ${sessionId}`);
  return record;
}
const lastSeqOf = (record: Record<string, unknown>): number => (typeof record.lastSeq === "number" ? record.lastSeq : 0);

// How the daemon resolved the session's first action, or null when it did not within `ms`.
async function resolution(rig: Rig, sessionId: string, ms = 4000): Promise<{ resolution: unknown; by: unknown } | null> {
  if (!rig.daemon) return null;
  try {
    const got = await nextSessionEvent(rig.daemon.socketPath, sessionId, "action.resolved", ms);
    return { resolution: got.resolution, by: got.by };
  } catch { return null; }
}

// The board's open decision for this lane, after polls; null when none appears within `ms`.
async function askFor(h: HubRig, lane: Lane, ms = 12_000): Promise<Ask | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await h.poll();
    const found = (await h.board()).find(item => item.workerId === lane.laneId && item.status === "open" && item.need === "decision");
    if (found) return found;
    await delay(250);
  }
  return null;
}

function sidebarRows(body: unknown): { id: string; title: string; state: string; stateWord: string }[] {
  if (!isRecord(body)) return [];
  const rows = [...(Array.isArray(body.managerLanes) ? body.managerLanes : []), ...(Array.isArray(body.pins) ? body.pins : [])];
  return rows.flatMap(row => (isRecord(row) && typeof row.id === "string" && typeof row.title === "string"
    ? [{ id: row.id, title: row.title, state: typeof row.state === "string" ? row.state : "", stateWord: typeof row.stateWord === "string" ? row.stateWord : "" }] : []));
}

// The sidebar's row of this title once its state is `state`, after polls; the last one seen when that does not come within
// `ms`. A look gives a new lane a second for its first snapshot (session-lanes.ts), and a busy machine can need more.
async function sidebarRow(h: HubRig, title: string, state: string, ms = 12_000): Promise<{ id: string; state: string; stateWord: string } | null> {
  const end = Date.now() + ms;
  for (;;) {
    await h.poll();
    const row = sidebarRows((await h.cockpit("/api/cockpit/sidebar")).body).find(r => r.title === title) ?? null;
    if (row?.state === state || Date.now() >= end) return row;
    await delay(250);
  }
}

function laneSession(body: unknown): { engine: unknown; host: unknown; sessionId: unknown; state: unknown } | null {
  const session = isRecord(body) ? body.session : null;
  return isRecord(session) ? { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state } : null;
}

function actor(body: unknown, key: string): { id: unknown; name: unknown; shortName: unknown } | null {
  const value = isRecord(body) ? body[key] : null;
  return isRecord(value) ? { id: value.id, name: value.name, shortName: value.shortName } : null;
}

// The cockpit feed as the app opens it, keeping each frame's type.
function openFeed(h: HubRig): Promise<{ types: string[]; close(): void }> {
  return new Promise((resolve, reject) => {
    const types: string[] = [];
    const ws = new WebSocket(`${h.hub.base.replace(/^http/, "ws")}/api/cockpit/feed?after=0`, { headers: { authorization: `Bearer ${h.secret}` } });
    ws.on("message", (raw: RawData) => {
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
        const v = JSON.parse(text) as unknown;
        types.push(isRecord(v) && typeof v.type === "string" ? v.type : "?");
      } catch { types.push("?"); }
    });
    ws.on("error", () => {});
    ws.once("open", () => resolve({ types, close: () => ws.terminate() }));
    ws.once("unexpected-response", (_req, res) => reject(new Error(`the cockpit feed refused the upgrade: ${res.statusCode}`)));
  });
}

async function pushSubscription(h: HubRig): Promise<void> {
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const res = await h.hub.post("/api/push/subscription", {
    endpoint: "https://fcm.googleapis.com/fcm/send/relay-real-fleet",
    keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 5).toString("base64url") },
  }, { cookie: `__Host-morndo=${h.secret}` });
  await res.text();
  if (res.status !== 200) throw new Error(`push subscribe answered ${res.status}`);
}

function pushKinds(h: HubRig): number[] {
  const want = new Set([kindCode("decision"), kindCode("worker")]);
  return h.hub.pushes.flatMap(push => {
    const kind = isRecord(push.payload) && typeof push.payload.kind === "number" ? push.payload.kind : null;
    return kind !== null && want.has(kind) ? [kind] : [];
  });
}

function laneIdOf(body: unknown): string | null {
  return isRecord(body) && typeof body.laneId === "string" ? body.laneId : null;
}

describe("the hub's session relay on the real fleet", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  const hub = async (o?: { cockpitPingMs?: number; tapDown?: boolean }) => { h = await rig.hub(o); return h; };
  // A relay as the Mac opens it, initialized, once the hub answers session.get for every session named.
  const relayOn = async (hr: HubRig, ...lanes: Lane[]): Promise<CoreRelay> => {
    const relay = await hr.relay();
    await relay.initialize();
    for (const lane of lanes) await hr.live(relay, lane.sessionId);
    return relay;
  };
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => { await rig?.close(); });
  afterEach(async () => {
    await h?.close();
    h = null;
    await rig?.sweep();
  });

  describe("the locked relay suite, on the real fleet", () => {
    it("upgrades the cockpit session relay, initializes, and returns a snapshot", async () => {
      const lane = await rig.session("notes", { prompt: "remember the note" });
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const sub = await relay.subscribe(lane.sessionId);
      expect({ upgrade: relay.status, mode: resultOf(sub).mode ?? outcome(sub), problems: relay.problems }, "the relay upgrades and subscribe returns a snapshot")
        .toEqual({ upgrade: 101, mode: "snapshot", problems: [] });
    });

    it("answers a call written before initialize returns, and returns a 3 MB session.action whole", async () => {
      const lane = await rig.session("big", { prompt: "SCENARIO bigpermission" });
      const action = await rig.action(lane.sessionId);
      const hr = await hub();
      await relayOn(hr, lane);
      const relay = await hr.relay();
      const [init, get, whole] = await Promise.all([
        relay.initialize(),
        relay.call("session.get", { sessionId: lane.sessionId }),
        relay.call("session.action", { sessionId: lane.sessionId, actionId: String(action.actionId) }, { ms: 30_000 }),
      ]);
      expect({ initialize: outcome(init), get: outcome(get), bytes: longest(whole?.result) }, "a call pipelined behind initialize still gets a result, and a 3 MB session.action arrives whole")
        .toEqual({ initialize: "ok", get: "ok", bytes: BIG });
    });

    it("refuses session.create and session.list on the relay", async () => {
      const hr = await hub();
      const relay = await hr.relay();
      await relay.initialize();
      const create = await relay.call("session.create", {});
      const list = await relay.call("session.list", {});
      expect({ create: errorCode(create), list: errorCode(list) }, "session.create and session.list on the relay are unknown methods").toEqual({ create: -32601, list: -32601 });
    });

    // Locked form: the fake recorded whatever the hub posted, so a session.answer the fleet refuses still passed.
    it("runs session.answer as the principal owner when the client named itself Morndo", async () => {
      const lane = await rig.session("permit", { prompt: "SCENARIO permission" });
      const action = await rig.action(lane.sessionId);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const reply = await relay.call("session.answer", { sessionId: lane.sessionId, actionId: String(action.actionId), answer: { kind: "allow" } });
      const resolved = await resolution(rig, lane.sessionId);
      expect({
        reply: outcome(reply),
        personIds: rig.tap.opsOf("session.answer").filter(op => op.args.sessionId === lane.sessionId).map(op => op.personId),
        by: resolved?.by ?? null,
      }, "session.answer runs as owner and the session records owner, whatever name initialize gave").toEqual({ reply: "ok", personIds: [PERSON], by: PERSON });
    });

    // Locked form: the fake sent a bare event, and fieldBy searched every frame for it at any depth.
    it("names the principal on the workspace and keeps owner on the session", async () => {
      const lane = await rig.session("named", { prompt: "SCENARIO permission" });
      const action = await rig.action(lane.sessionId);
      const hr = await hub();
      const workspace = await hr.cockpit("/api/cockpit/workspace");
      const relay = await relayOn(hr, lane);
      const sub = await relay.subscribe(lane.sessionId);
      await rig.op("session.answer", { sessionId: lane.sessionId, actionId: String(action.actionId), answer: { kind: "allow" } });
      await resolution(rig, lane.sessionId);
      await relay.waitFor(() => relay.envelopes(lane.sessionId).find(e => e.event.type === "action.resolved"), 3000);
      const snapshot = isRecord(resultOf(sub).snapshot) ? resultOf(sub).snapshot as Record<string, unknown> : {};
      const items = Array.isArray(snapshot.items) ? snapshot.items.filter(isRecord) : [];
      expect({
        workspace: isRecord(workspace.body) && isRecord(workspace.body.me) ? workspace.body.me.name : null,
        author: items.find(item => item.kind === "user")?.by ?? null,
        by: relay.envelopes(lane.sessionId).find(e => e.event.type === "action.resolved")?.event.by ?? null,
      }, "the workspace's me names the principal, and a message's author and an action's by stay owner").toEqual({ workspace: OFFICE, author: PERSON, by: PERSON });
    });

    it("refuses a session the roster does not have, and does not ask the fleet", async () => {
      const hr = await hub();
      const relay = await hr.relay();
      await relay.initialize();
      const sub = await relay.subscribe(STRANGER);
      const get = await relay.call("session.get", { sessionId: STRANGER });
      expect({
        subscribe: errorCode(sub), get: errorCode(get),
        asked: [...rig.tap.sessionStreams(STRANGER).map(() => "stream"), ...rig.tap.ops.filter(op => op.args.sessionId === STRANGER).map(op => op.op)],
      }, "a session the roster does not have is -32050, and the fleet is not asked").toEqual({ subscribe: -32050, get: -32050, asked: [] });
    });

    it("sends one forbidden unsubscribe when the lane leaves, and then no more events", async () => {
      const lane = await rig.session("leaves", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      await relay.subscribe(lane.sessionId);
      await rig.op("session.stop", { sessionId: lane.sessionId, force: true });
      await rig.until("the session to exit", async () => (await rig.info(lane.sessionId))?.state === "exited");
      await rig.op("session.remove", { sessionId: lane.sessionId });
      await relay.waitFor(() => relay.notices("session.unsubscribed").length > 0, 10_000);
      const at = relay.frames.findIndex(f => isRecord(f) && f.method === "session.unsubscribed");
      await delay(500);
      expect({
        notices: relay.notices("session.unsubscribed").map(n => ({ sessionId: n.sessionId, reason: n.reason })),
        later: at < 0 ? -1 : relay.frames.slice(at + 1).filter(f => isRecord(f) && f.method === "session.event").length,
      }, "removing the lane sends one forbidden unsubscribe and then nothing").toEqual({ notices: [{ sessionId: lane.sessionId, reason: "forbidden" }], later: 0 });
    });

    it("closes the relay with 4401 when the device is revoked", async () => {
      const hr = await hub();
      const relay = await hr.relay();
      await relay.initialize();
      const who = hr.hub.access.authenticate(hr.secret, false);
      const closed = relay.closed(3000);
      if (who) hr.hub.access.revoke(who.endpoint.id);
      expect(await closed, "revoking the device closes the relay with 4401").toBe(4401);
    });

    it("lists a pending session lane as warn in the hub's waiting words, and leaves a tmux lane without a session", async () => {
      const lane = await rig.session("notes", { prompt: "SCENARIO permission" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      const notes = await sidebarRow(hr, lane.title, "warn");
      const mail = sidebarRows((await hr.cockpit("/api/cockpit/sidebar")).body).find(row => row.title === "mail") ?? null;
      const notesView = notes ? await hr.cockpit(`/api/cockpit/lanes/${notes.id}`) : null;
      const mailView = mail ? await hr.cockpit(`/api/cockpit/lanes/${mail.id}`) : null;
      expect({
        notes: notes && notesView ? { state: notes.state, stateWord: notes.stateWord, waitsFor: actor(notesView.body, "waitsFor"), session: laneSession(notesView.body) } : null,
        mail: mailView ? laneSession(mailView.body) : "absent",
      }, "a pending action sets the session lane to warn, waiting for the owner in the hub's own waiting words, and a tmux lane has no session").toEqual({
        notes: {
          state: "warn", stateWord: "needs you",
          waitsFor: { id: PERSON, name: OFFICE, shortName: "You" },
          session: { engine: "claude", host: NODE, sessionId: lane.sessionId, state: "waiting" },
        },
        mail: null,
      });
    });

    // Locked form: keys "file-a" and "file-b" as sent, which the real fleet refuses; R1a: cockpit:<the client's key>.
    it("creates one claude session per Idempotency-Key for lane.file", async () => {
      const a = appKey();
      const b = appKey();
      const hr = await hub();
      const first = await hr.act({ type: "lane.file", text: "Draft the note.", engine: "claude" }, a);
      const again = await hr.act({ type: "lane.file", text: "Draft the note.", engine: "claude" }, a);
      await hr.act({ type: "lane.file", text: "Another note.", engine: "claude" }, b);
      expect({
        creates: rig.tap.opsOf("session.create").map(op => ({ engine: op.args.engine ?? null, prompt: op.args.prompt ?? null, personId: op.personId, key: op.key, node: op.node })),
        sameLane: laneIdOf(first.body) !== null && laneIdOf(first.body) === laneIdOf(again.body),
      }, "lane.file creates one claude session per Idempotency-Key, keyed cockpit:<key>, and a repeat answers the same lane").toEqual({
        creates: [
          { engine: "claude", prompt: "Draft the note.", personId: PERSON, key: `cockpit:${a}`, node: NODE },
          { engine: "claude", prompt: "Another note.", personId: PERSON, key: `cockpit:${b}`, node: NODE },
        ],
        sameLane: true,
      });
    });

    // Locked form: the delivery id "hub-note-1", which the real fleet refuses as a key; the hub's ids are hub:<key>.
    it("sends a delivery to a session lane with session.send, and queues a tmux lane", async () => {
      const lane = await rig.session("deliver", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const port = fleetDeliveries(hr.client);
      const id = `hub:note-${randomUUID()}`;
      await port.deliver({ id, lane: lane.title, text: "Ship it." });
      await port.deliver({ id: `hub:mail-${randomUUID()}`, lane: "mail", text: "Morning." });
      const reached = await rig.until("the delivered text in the session", async () => (await rig.history(lane.sessionId)).some(item => item.kind === "user" && item.text === "Ship it.") || null, 8000).catch(() => false);
      expect({
        send: rig.tap.opsOf("session.send").map(op => ({ key: op.key, text: op.args.text ?? null, personId: op.personId, sessionId: op.args.sessionId ?? null })),
        reached,
        queued: rig.tap.deliveries.map(d => d.lane),
      }, "a delivery to a session lane is session.send keyed by the delivery id and reaches the session, and a tmux lane stays on the delivery queue").toEqual({
        send: [{ key: id, text: "Ship it.", personId: PERSON, sessionId: lane.sessionId }], reached: true, queued: ["mail"],
      });
    });

    // Locked form: the fake opened a second action on the same session; the scripted CLI asks one at a time, so the
    // next action is another lane's.
    it("sends no push for a pending action already open, then one decision push for the next and no worker push", async () => {
      const first = await rig.session("pushed", { prompt: "SCENARIO permission" });
      await rig.action(first.sessionId);
      const hr = await hub();
      await pushSubscription(hr);
      await hr.poll();
      hr.hub.notifications.board(hr.hub.escalations.board().items);
      for (const worker of hr.observation.snapshot().workers) hr.hub.notifications.worker(worker.id, worker.needsYou, worker.waitingOn, true);
      const before = pushKinds(hr);
      hr.hub.escalations.subscribe(board => hr.hub.notifications.board(board.items));
      const next = await rig.session("next", { prompt: "SCENARIO permission" });
      await rig.action(next.sessionId);
      await hr.poll();
      await delay(1300);
      await hr.hub.notifications.settled();
      expect({ first: before, later: pushKinds(hr) }, "the first look at a pending action sends no push, and the next action sends one decision push and no worker push")
        .toEqual({ first: [], later: [kindCode("decision")] });
    });

    it("refuses to open the relay as someone else", async () => {
      const hr = await hub();
      const relay = await hr.relay({ path: "/api/cockpit/sessions?as=owner" });
      expect(relay.status, "a relay upgrade with ?as= is refused 400").toBe(400);
    });

    it("lets a bearer with no Origin subscribe", async () => {
      const lane = await rig.session("bearer", { prompt: "remember the note" });
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const sub = await relay.subscribe(lane.sessionId);
      expect({ upgrade: relay.status, mode: resultOf(sub).mode ?? outcome(sub) }, "a bearer with no Origin can subscribe").toEqual({ upgrade: 101, mode: "snapshot" });
    });

    it("refuses a cookie upgrade from another Origin", async () => {
      const hr = await hub();
      const relay = await hr.relay({ headers: { cookie: `__Host-morndo=${hr.secret}`, origin: "https://other.example.test" } });
      expect(relay.status, "a cookie upgrade from another Origin is forbidden").toBe(403);
    });
  });

  describe("keys, envelopes and the socket (R1a, R1b)", () => {
    // Main review finding 1 (P0): relay writes carry no key, and the fleet refuses every keyed op without one.
    it("carries a message sent on the relay to the session", async () => {
      const lane = await rig.session("said", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const reply = await relay.call("session.send", { sessionId: lane.sessionId, text: "relay hello" });
      const delivered = await rig.until("relay hello in the session", async () => (await rig.history(lane.sessionId)).some(item => item.kind === "user" && item.text === "relay hello") || null, 5000).catch(() => false);
      expect({ reply: outcome(reply), delivered }, "session.send on the relay reaches the session").toEqual({ reply: "ok", delivered: true });
    });

    // R1a: relay writes are keyed relay:<session id>:<the client's own request id>, so a client's retry is the same key.
    it("keys a relay write in the fleet's form, so the same request sent twice on one socket acts once", async () => {
      const lane = await rig.session("retried", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const first = await relay.call("session.send", { sessionId: lane.sessionId, text: "only once" }, { id: 41 });
      const second = await relay.call("session.send", { sessionId: lane.sessionId, text: "only once" }, { id: 41 });
      await delay(1500);
      const keys = rig.tap.opsOf("session.send").filter(op => op.args.sessionId === lane.sessionId).map(op => op.key);
      expect({
        replies: [outcome(first), outcome(second)],
        keys: keys.map(key => key !== null && FLEET_KEY.test(key) && key.startsWith(`relay:${lane.sessionId}:`)),
        sameKey: keys.length === 2 && keys[0] !== null && keys[0] === keys[1],
        sent: (await rig.history(lane.sessionId)).filter(item => item.kind === "user" && item.text === "only once").length,
      }, "a relay write carries relay:<session>:<request id>, and a retry of that request is the same key and acts once").toEqual({
        replies: ["ok", "ok"], keys: [true, true], sameKey: true, sent: 1,
      });
    });

    it("reuses a caller's send key on a new socket and records one message in the daemon", async () => {
      const lane = await rig.session("send-again", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const firstRelay = await relayOn(hr, lane);
      const key = appKey();
      const params = { sessionId: lane.sessionId, text: "keep one copy" };
      // The client has no answer. Wait for the fleet to finish the write before opening the next socket.
      firstRelay.raw({ jsonrpc: "2.0", method: "session.send", id: 41, params: { ...params, idempotencyKey: key } });
      const first = await rig.until("the fleet completed the send", () =>
        rig.tap.opsOf("session.send").find(op => op.args.sessionId === lane.sessionId));
      firstRelay.stop();
      expect(first.answer).toMatchObject({ ok: true, result: { ok: true } });

      const secondRelay = await relayOn(hr, lane);
      const second = await secondRelay.call("session.send", params, { id: 42, key });
      await afterTurn(rig, lane.sessionId, "echo: keep one copy");
      const keys = rig.tap.opsOf("session.send").filter(op => op.args.sessionId === lane.sessionId).map(op => op.key);
      const fleetKey = `relayretry:${lane.sessionId}:${key}`;
      expect({ keys, second, sent: (await rig.history(lane.sessionId)).filter(item => item.kind === "user" && item.text === params.text).length })
        .toEqual({ keys: [fleetKey, fleetKey], second: { id: 42, result: (first.answer as { result?: unknown }).result }, sent: 1 });

      // Bypass the node's cached response and ask the real daemon with the same key.
      if (!rig.daemon) throw new Error("the real daemon is not running");
      const replay = await rig.daemon.call("session.send", { ...params, idempotencyKey: fleetKey });
      expect(replay).toEqual({});
      expect((await rig.history(lane.sessionId)).filter(item => item.kind === "user" && item.text === params.text)).toHaveLength(1);
    });

    it("keeps a printable key separate from a digest of another caller's key", async () => {
      const lane = await rig.session("send-key-form", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const key = "a note with spaces";
      const digest = `h${createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32)}`;
      const params = { sessionId: lane.sessionId, text: "two separate sends" };
      expect(outcome(await relay.call("session.send", params, { key }))).toBe("ok");
      expect(outcome(await relay.call("session.send", params, { key: digest }))).toBe("ok");
      const keys = rig.tap.opsOf("session.send").map(op => op.key);
      expect(keys).toEqual([`relayretryhash:${lane.sessionId}:${digest}`, `relayretry:${lane.sessionId}:${digest}`]);
      await rig.until("both user messages are in the daemon", async () =>
        (await rig.history(lane.sessionId)).filter(item => item.kind === "user" && item.text === params.text).length === 2);
    });

    // R1a with automatic request IDs: they start at 1 again on every connection (session_relay/wire.rs,
    // Wire::new), so two connections' writes must not share a key.
    it("keeps the writes of two relay connections apart, though the core numbers each connection's requests from 1", async () => {
      const lane = await rig.session("apart", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      await relayOn(hr, lane);
      const said: unknown[] = [];
      for (const text of ["from the first connection", "from the second connection"]) {
        const relay = await hr.relay();
        await relay.initialize();
        await relay.subscribe(lane.sessionId);
        said.push(outcome(await relay.call("session.send", { sessionId: lane.sessionId, text })));
        relay.stop();
      }
      await delay(1500);
      const texts = (await rig.history(lane.sessionId)).filter(item => item.kind === "user").map(item => item.text);
      expect({ replies: said, first: texts.includes("from the first connection"), second: texts.includes("from the second connection") },
        "two connections that each send request 2 both reach the session").toEqual({ replies: ["ok", "ok"], first: true, second: true });
    });

    // Main review finding 2 (P0): lane commands pass the Mac's UUID as the fleet key, and the fleet refuses it.
    it("files a lane from the Mac's own Idempotency-Key, keyed cockpit:<key> at the fleet", async () => {
      const key = appKey();
      const hr = await hub();
      const filed = await hr.act({ type: "lane.file", text: "Draft the note.", engine: "claude" }, key);
      const creates = rig.tap.opsOf("session.create");
      expect({
        status: filed.status,
        keys: creates.map(op => op.key),
        created: creates.map(op => isRecord(op.answer) && op.answer.ok === true),
      }, "the Mac's UUID Idempotency-Key reaches the fleet as cockpit:<key>, and the session is created").toEqual({
        status: 200, keys: [`cockpit:${key}`], created: [true],
      });
    });

    // Main review finding 5 (P1), R7a: POST /actions answers {ok: true}, not the contract's CommandResult.
    it("answers lane.file and lane.act with the contract's CommandResult, naming the new lane", async () => {
      const hr = await hub();
      const filed = await hr.act({ type: "lane.file", text: "Look at the logs.", engine: "claude" }, anyKey());
      const made = rig.tap.opsOf("session.create").map(op => (isRecord(op.answer) && isRecord(op.answer.result) ? op.answer.result.laneId : null)).find(id => typeof id === "string");
      const laneId = typeof made === "string" ? cockpitLaneId(made) : null;
      const relay = await hr.relay();
      await relay.initialize();
      const sessionId = typeof made === "string" ? made.split(".session.")[1] ?? "" : "";
      await hr.live(relay, sessionId);
      const stopped = laneId === null ? null : await hr.act({ type: "lane.act", laneId, act: "stop" }, anyKey());
      const errors = (body: unknown) => { const v = validate("CommandResult", body); return v.ok ? [] : v.errors; };
      expect({
        file: { status: filed.status, errors: errors(filed.body), laneId: laneIdOf(filed.body) },
        act: stopped === null ? null : { status: stopped.status, errors: errors(stopped.body) },
      }, "lane.file and lane.act answer a CommandResult, and lane.file's names the lane it opened").toEqual({
        file: { status: 200, errors: [], laneId },
        act: { status: 200, errors: [] },
      });
    });

    // Main review finding 3 (P0), R1b: session.event goes out as the bare inner event, which the core ignores.
    it("streams live events in the protocol's envelope, each seq right after the last", async () => {
      const lane = await rig.session("streamed", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const sub = await relay.subscribe(lane.sessionId);
      const from = typeof resultOf(sub).nextSeq === "number" ? resultOf(sub).nextSeq as number : 0;
      await rig.op("session.send", { sessionId: lane.sessionId, text: "SCENARIO hello" });
      const last = lastSeqOf(await afterTurn(rig, lane.sessionId, HELLO));
      await relay.waitFor(() => relay.envelopes(lane.sessionId).some(e => e.seq === last), 3000);
      expect({ problems: relay.problems, seqs: relay.envelopes(lane.sessionId).map(e => e.seq) },
        "every event reaches the core as {sessionId, seq, at, event}, in order and without a gap").toEqual({ problems: [], seqs: range(from, last) });
    });

    // Main review finding 4 (P1), R1b: the relay socket joins the cockpit feed's sockets and gets its frames.
    it("keeps the cockpit feed's frames off the relay socket", async () => {
      const hr = await hub();
      const feed = await openFeed(hr);
      const relay = await hr.relay();
      await relay.initialize();
      await rig.session("sidebar", { prompt: "remember the note" });
      const end = Date.now() + 10_000;
      while (Date.now() < end && !feed.types.includes("lane.changed")) { await hr.poll(); await delay(300); }
      await delay(300);
      feed.close();
      expect({ feed: feed.types.includes("lane.changed"), relay: relay.problems.filter(p => p.includes("not JSON-RPC 2.0")) },
        "a sidebar change goes to the cockpit feed and never to the relay socket").toEqual({ feed: true, relay: [] });
    });

    // Main review spec gap (L9), R1b: the client's fromSeq is dropped, so every resume is a fresh snapshot. The core
    // resumes from the first seq it has not had (session_relay.rs, Subscription::Active), here events of a turn that ran
    // while it was away.
    it("resumes a client that missed events from the seq it asks for", async () => {
      const lane = await rig.session("replayed", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const away = await relayOn(hr, lane);
      const first = await away.subscribe(lane.sessionId);
      const from = typeof resultOf(first).nextSeq === "number" ? resultOf(first).nextSeq as number : 0;
      away.stop();
      await rig.op("session.send", { sessionId: lane.sessionId, text: "SCENARIO hello" });
      const last = lastSeqOf(await afterTurn(rig, lane.sessionId, HELLO));
      const back = await relayOn(hr, lane);
      const sub = await back.subscribe(lane.sessionId, from);
      await back.waitFor(() => back.envelopes(lane.sessionId).some(e => e.seq === last), 3000);
      expect({ mode: resultOf(sub).mode ?? outcome(sub), nextSeq: resultOf(sub).nextSeq ?? null, seqs: back.envelopes(lane.sessionId).map(e => e.seq), problems: back.problems },
        "a resume from the first seq the client missed replays from that seq, without a gap").toEqual({ mode: "replay", nextSeq: from, seqs: range(from, last), problems: [] });
    });

    // R1b with the Mac core as it is: after a reconnect it resumes from the first seq it has not had
    // (session_relay.rs, Subscription::Restore), most often one that does not exist yet. Its call times out after 30 s
    // (session_relay/wire.rs, CALL_TIMEOUT), so the answer must not wait for the next event.
    it("answers a resume from the next seq at once, with nothing new to replay", async () => {
      const lane = await rig.session("resumed", { prompt: "remember the note" });
      const next = lastSeqOf(await afterTurn(rig, lane.sessionId, NOTED)) + 1;
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const started = Date.now();
      const sub = await relay.subscribe(lane.sessionId, next, 5000);
      expect({ mode: resultOf(sub).mode ?? outcome(sub), nextSeq: resultOf(sub).nextSeq ?? null, quick: Date.now() - started < 3000 },
        "a resume from the next seq is answered at once as a replay from that seq").toEqual({ mode: "replay", nextSeq: next, quick: true });
    });

    // Main review spec gap (map R10, L12), R1b: the relay's refusals are bare status lines.
    it("refuses a relay upgrade with the hub's Date, the contract header and an ApiError", async () => {
      const hr = await hub();
      const refused = [
        await hr.relay({ headers: {} }),
        await hr.relay({ path: "/api/cockpit/sessions?as=owner" }),
        await hr.relay({ headers: { cookie: `__Host-morndo=${hr.secret}`, origin: "https://other.example.test" } }),
      ];
      expect(refused.map(r => {
        const date = r.refusal?.headers.date;
        const contract = r.refusal?.headers["cockpit-contract"];
        let body: unknown = null;
        try { body = JSON.parse(r.refusal?.body ?? "") as unknown; } catch { body = r.refusal?.body ?? null; }
        const problem = validate<{ status: number }>("ApiError", body);
        return {
          status: r.status,
          date: typeof date === "string" && Number.isFinite(Date.parse(date)),
          contract: typeof contract === "string" && /^1\.\d+\.\d+$/.test(contract),
          problem: problem.ok ? (problem.value.status === r.status ? "ApiError" : `ApiError with status ${problem.value.status}`) : problem.errors.join("; "),
        };
      }), "each refused upgrade carries a Date, cockpit-contract and an ApiError of its status").toEqual([
        { status: 401, date: true, contract: true, problem: "ApiError" },
        { status: 400, date: true, contract: true, problem: "ApiError" },
        { status: 403, date: true, contract: true, problem: "ApiError" },
      ]);
    });

    // Main review finding 13 and spec gap (heartbeat), security finding 2, R1b: no ping, so a dead client keeps its
    // fleet and node subscriptions until TCP notices.
    it("pings the relay and drops a client that stops answering, with its fleet subscription", async () => {
      const lane = await rig.session("heartbeat", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub({ cockpitPingMs: 80 });
      const live = await relayOn(hr, lane);
      const open = () => rig.tap.sessionStreams(lane.sessionId).filter(s => s.open).length;
      const before = open();
      const dead = await hr.relay({ autoPong: false });
      await dead.initialize();
      await dead.subscribe(lane.sessionId);
      const closed = await dead.closed(3000);
      await delay(300);
      expect({ pinged: live.pings > 0, dropped: closed !== null, freed: open() === before },
        "the relay pings, and a client that stops answering is dropped with its fleet subscription").toEqual({ pinged: true, dropped: true, freed: true });
    });

    // Main review finding 11 (P2), security finding 9, round 05: a second subscribe leaves the first one running.
    it("ends the earlier subscription when the same socket subscribes to that session again", async () => {
      const lane = await rig.session("twice", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const open = () => rig.tap.sessionStreams(lane.sessionId).filter(s => s.open).length;
      await relay.subscribe(lane.sessionId);
      await delay(300);
      const once = open();
      await relay.subscribe(lane.sessionId);
      await delay(300);
      const twice = open();
      const from = (await rig.info(lane.sessionId))?.lastSeq;
      const mark = relay.frames.length;
      await rig.op("session.send", { sessionId: lane.sessionId, text: "SCENARIO hello" });
      const last = lastSeqOf(await afterTurn(rig, lane.sessionId, HELLO));
      await delay(1000);
      const seqs = typeof from === "number" ? last - from : 0;
      const frames = relay.frames.slice(mark).filter(f => isRecord(f) && f.method === "session.event").length;
      expect({ grew: twice - once, perSeq: seqs > 0 ? frames / seqs : null },
        "the second subscribe ends the first: no second fleet subscription, one frame per event").toEqual({ grew: 0, perSeq: 1 });
    });

    // Main review finding 9 (P2), security finding 3, round 05: start-up never retries when the fleet is late.
    it("serves the relay once the fleet answers, after starting while the fleet was away", async () => {
      const lane = await rig.session("late", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub({ tapDown: true });
      await rig.tap.up();
      const end = Date.now() + 20_000;
      let last: unknown = null;
      let served = false;
      while (Date.now() < end && !served) {
        const relay = await hr.relay();
        const init = await relay.initialize(3000);
        last = init?.error ?? (await relay.closed(500)) ?? "no reply";
        if (init && !init.error) served = await hr.live(relay, lane.sessionId, 3000);
        relay.stop();
        if (!served) await delay(500);
      }
      expect({ served, last: served ? null : last }, "the relay works once the fleet is up, though it was down at the hub's start").toEqual({ served: true, last: null });
    });
  });

  describe("the caller on the relay (R1c)", () => {
    // Security finding 1 (P1), R1c: acting relay ops skip the step-up rule POST /actions applies.
    it("refuses every acting relay op without a fresh passkey, and still answers reads", async () => {
      const talk = await rig.session("stepup", { prompt: "remember the note" });
      const shell = await rig.session("stepup-shell", { engine: "pty" });
      await afterTurn(rig, talk.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, talk, shell);
      hr.clock.offset = 61 * 60_000;
      const mark = rig.tap.ops.length;
      const acting = {
        send: await relay.call("session.send", { sessionId: talk.sessionId, text: "stepped" }),
        answer: await relay.call("session.answer", { sessionId: talk.sessionId, actionId: STRANGER, answer: { kind: "allow" } }),
        interrupt: await relay.call("session.interrupt", { sessionId: talk.sessionId }),
        setModel: await relay.call("session.setModel", { sessionId: talk.sessionId, model: "haiku" }),
        setPermissionMode: await relay.call("session.setPermissionMode", { sessionId: talk.sessionId, mode: "default" }),
        input: await relay.call("session.input", { sessionId: shell.sessionId, data: "aGk=" }),
        resize: await relay.call("session.resize", { sessionId: shell.sessionId, cols: 100, rows: 40 }),
      };
      const reads = {
        get: outcome(await relay.call("session.get", { sessionId: talk.sessionId })),
        history: outcome(await relay.call("session.history", { sessionId: talk.sessionId })),
      };
      const reached = rig.tap.ops.slice(mark).filter(op => ACTING.includes(op.op)).map(op => op.op);
      const command = await hr.act({ type: "lane.act", laneId: cockpitLaneId(talk.laneId), act: "stop" }, anyKey());
      expect({
        acting: Object.fromEntries(Object.entries(acting).map(([name, reply]) => [name, contractCode(reply)])),
        reached, reads, command: command.status,
      }, "past the step-up window every acting relay op is refused step_up_required and never reaches the fleet; reads still answer").toEqual({
        acting: {
          send: "step_up_required", answer: "step_up_required", interrupt: "step_up_required", setModel: "step_up_required",
          setPermissionMode: "step_up_required", input: "step_up_required", resize: "step_up_required",
        },
        reached: [], reads: { get: "ok", history: "ok" }, command: 403,
      });
    });

    // R1c: terminal input under the terminal's window, a passkey from the last five minutes (CONTROL_FRESHNESS_MS).
    it("takes terminal input only within five minutes of a passkey, as the terminal does", async () => {
      const shell = await rig.session("typed", { engine: "pty" });
      const hr = await hub();
      const relay = await relayOn(hr, shell);
      hr.clock.offset = 6 * 60_000;
      const mark = rig.tap.ops.length;
      const input = await relay.call("session.input", { sessionId: shell.sessionId, data: "aGk=" });
      const get = await relay.call("session.get", { sessionId: shell.sessionId });
      expect({ input: contractCode(input), reached: rig.tap.ops.slice(mark).filter(op => op.op === "session.input").length, get: outcome(get) },
        "six minutes after the passkey, the first session.input is refused step_up_required while a read still answers").toEqual({ input: "step_up_required", reached: 0, get: "ok" });
    });

    // Main review finding 13 (P2), security finding 2 (P1), R1c: the caller is checked only at the upgrade.
    it("closes the relay 4401 on its next call once the device session has expired", async () => {
      const lane = await rig.session("expired", { prompt: "remember the note" });
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      hr.clock.offset = 25 * 60 * 60_000;
      const mark = rig.tap.ops.length;
      const reply = await relay.call("session.get", { sessionId: lane.sessionId }, { ms: 3000 });
      const closed = await relay.closed(2000);
      expect({ closed, answered: reply !== null && !reply.error, reached: rig.tap.ops.slice(mark).length },
        "an op after the session expired closes the relay 4401 and asks the fleet nothing").toEqual({ closed: 4401, answered: false, reached: 0 });
    });

    // R1c: the caller's session is re-checked every 30 s (the cockpit's ping interval) as well as on every op.
    it("closes an idle relay 4401 within a ping interval once the device session has expired", async () => {
      const hr = await hub({ cockpitPingMs: 100 });
      const relay = await hr.relay();
      await relay.initialize();
      hr.clock.offset = 25 * 60 * 60_000;
      expect(await relay.closed(2000), "an expired session closes a quiet relay 4401 at the next check").toBe(4401);
    });

    // Security finding 2 (P1), R1c: a signed-out session keeps its relay.
    it("closes the relay 4401 when the device signs out", async () => {
      const hr = await hub({ cockpitPingMs: 100 });
      const relay = await hr.relay();
      await relay.initialize();
      const out = await hr.cockpit("/api/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect({ signedOut: out.status, closed: await relay.closed(2000) }, "signing out closes the relay 4401").toEqual({ signedOut: 200, closed: 4401 });
    });

    // Security finding 8 (P2), R1c: session content skips the feed's redaction (ADR-0018 §6.2).
    it("blanks API-key shapes in session content on the relay, as the feed does", async () => {
      const lane = await rig.session("secret", { prompt: `Keep ${SECRET} for the deploy.` });
      await afterTurn(rig, lane.sessionId, "echo: Keep");
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      const sub = await relay.subscribe(lane.sessionId);
      const history = await relay.call("session.history", { sessionId: lane.sessionId });
      await rig.op("session.send", { sessionId: lane.sessionId, text: `Use ${SECRET} again.` });
      await afterTurn(rig, lane.sessionId, "echo: Use");
      await delay(800);
      const leaked = relay.frames.filter(f => JSON.stringify(f).includes(SECRET)).length;
      expect({ snapshot: outcome(sub), history: outcome(history), leaked, blanked: JSON.stringify(sub?.result ?? null).includes("[redacted]") },
        "no frame carries the key whole, and the snapshot shows it blanked").toEqual({ snapshot: "ok", history: "ok", leaked: 0, blanked: true });
    });

    // Security review spec gap (R1): a cookie with no Origin is accepted.
    it("refuses a cookie relay upgrade that carries no Origin", async () => {
      const hr = await hub();
      const relay = await hr.relay({ headers: { cookie: `__Host-morndo=${hr.secret}` } });
      expect(relay.status, "a cookie needs the hub's Origin on the relay; the app's bearer needs none").toBe(403);
    });

    // Security review spec gap (R1): the upgrade touches the session even when x-morndo-background is 1.
    it("leaves the device session's last-seen time alone for a background relay upgrade", async () => {
      const hr = await hub();
      const before = hr.hub.access.authenticate(hr.secret, false)?.session.lastSeenAt ?? null;
      hr.clock.offset = 30 * 60_000;
      const relay = await hr.relay({ headers: { authorization: `Bearer ${hr.secret}`, "x-morndo-background": "1" } });
      const after = hr.hub.access.authenticate(hr.secret, false)?.session.lastSeenAt ?? null;
      expect({ upgrade: relay.status, lastSeenAt: after }, "a background upgrade opens the relay and does not keep the session awake").toEqual({ upgrade: 101, lastSeenAt: before });
    });
  });

  describe("lanes that stop, run and leave (R5a)", () => {
    // Main review finding 7 (P1) and spec gaps (R3, R5), locked lane.act test: a stopped session leaves the inventory,
    // so the app is told it lost access and Restart finds no lane.
    it("keeps a stopped session as an exited lane that can restart, and tells the relay nothing about lost access", async () => {
      const lane = await rig.session("stopped", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      const relay = await relayOn(hr, lane);
      await relay.subscribe(lane.sessionId);
      const id = cockpitLaneId(lane.laneId);
      const stop = await hr.act({ type: "lane.act", laneId: id, act: "stop" }, anyKey());
      await rig.until("the session to exit", async () => (await rig.info(lane.sessionId))?.state === "exited");
      let view = await hr.cockpit(`/api/cockpit/lanes/${id}`);
      const end = Date.now() + 12_000;
      while (Date.now() < end && laneSession(view.body)?.state !== "exited") {
        await delay(500);
        await hr.poll();
        view = await hr.cockpit(`/api/cockpit/lanes/${id}`);
      }
      const listed = sidebarRows((await hr.cockpit("/api/cockpit/sidebar")).body).some(row => row.id === id);
      const restart = await hr.act({ type: "lane.act", laneId: id, act: "restart" }, anyKey());
      const restarted = await rig.until("the session to run again", async () => {
        const state = (await rig.info(lane.sessionId))?.state;
        return state !== undefined && state !== "exited" && state !== "failed";
      }, 10_000).catch(() => false);
      expect({
        stop: stop.status, view: { status: view.status, state: laneSession(view.body)?.state ?? null }, listed,
        notices: relay.notices("session.unsubscribed").map(n => n.reason), restart: restart.status, restarted,
      }, "a stopped lane stays, exited and in the sidebar, the relay hears no lost access, and Restart runs it again").toEqual({
        stop: 200, view: { status: 200, state: "exited" }, listed: true, notices: [], restart: 200, restarted: true,
      });
    });

    // Main review spec gap (R5), R5a: a running session lane never reads working.
    it("words a running session lane as working", async () => {
      const lane = await rig.session("counting", { prompt: "SCENARIO count 150" });
      await rig.until("the count to run", async () => (await rig.info(lane.sessionId))?.state === "running");
      const hr = await hub();
      let row = null as { stateWord: string } | null;
      let view = null as unknown;
      const end = Date.now() + 8000;
      while (Date.now() < end && row?.stateWord !== "working") {
        await hr.poll();
        const found = sidebarRows((await hr.cockpit("/api/cockpit/sidebar")).body).find(r => r.title === lane.title) ?? null;
        row = found;
        view = found ? (await hr.cockpit(`/api/cockpit/lanes/${found.id}`)).body : null;
        if (row?.stateWord !== "working") await delay(400);
      }
      expect({ stateWord: row?.stateWord ?? null, state: laneSession(view)?.state ?? null }, "a session lane whose turn runs reads working")
        .toEqual({ stateWord: "working", state: "running" });
    });

    // Main review finding 8 (P2), R5a, locked lane.undoFile test: undo is a bare session.remove, which the daemon
    // refuses for a session that is not final.
    it("undoes a filed lane by stopping, then removing, its session", async () => {
      const lane = await rig.session("undone", { prompt: "remember the note" });
      await afterTurn(rig, lane.sessionId, NOTED);
      const hr = await hub();
      await relayOn(hr, lane);
      const mark = rig.tap.ops.length;
      const undo = await hr.act({ type: "lane.undoFile", laneId: cockpitLaneId(lane.laneId) }, anyKey());
      const gone = await rig.until("the session to be gone", async () => (await rig.info(lane.sessionId)) === null, 10_000).catch(() => false);
      expect({
        status: undo.status,
        ops: rig.tap.ops.slice(mark).filter(op => op.args.sessionId === lane.sessionId && (op.op === "session.stop" || op.op === "session.remove")).map(op => op.op),
        gone,
      }, "lane.undoFile stops the session, then removes it, and the daemon keeps nothing").toEqual({ status: 200, ops: ["session.stop", "session.remove"], gone: true });
    });

    // Security finding 10 (P3, not ruled): the folder the node makes for a lane is never removed.
    it("removes the folder the node made for a session lane once the lane is removed", async () => {
      const lane = await rig.session("folder", { prompt: "remember the note" });
      const record = await afterTurn(rig, lane.sessionId, NOTED);
      const cwd = typeof record.cwd === "string" ? record.cwd : "";
      const made = cwd !== "" && existsSync(cwd) && cwd.startsWith(join(realpathSync(rig.agent.home), "Morndo", "lanes"));
      await rig.op("session.stop", { sessionId: lane.sessionId, force: true });
      await rig.until("the session to exit", async () => (await rig.info(lane.sessionId))?.state === "exited");
      await rig.op("session.remove", { sessionId: lane.sessionId });
      await rig.until("the session to be gone", async () => (await rig.info(lane.sessionId)) === null);
      await delay(500);
      const left = cwd !== "" && existsSync(cwd);
      if (left) rmSync(cwd, { recursive: true, force: true });
      expect({ made, left }, "the lane's folder under the node's lanes root goes with the lane").toEqual({ made: true, left: false });
    });
  });

  describe("asks on the board (R6a)", () => {
    // Main review finding 6 (P1), security finding 5, locked board test: a board answer is always
    // {kind: "answers"}, which a permission does not take; the board offers no choice.
    it("answers a permission ask on the board with the session's own allow", async () => {
      const lane = await rig.session("allowed", { prompt: "SCENARIO permission" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      const item = await askFor(hr, lane);
      const allow = item?.options.find(o => /^(allow|yes)\b/i.test(o.label)) ?? null;
      const first = item && allow ? await hr.answer(item.id, { key: allow.key }) : null;
      const resolved = await resolution(rig, lane.sessionId);
      const again = item && allow ? await hr.answer(item.id, { key: allow.key }) : null;
      const answers = rig.tap.opsOf("session.answer").filter(op => op.args.sessionId === lane.sessionId);
      expect({
        options: item?.options.map(o => o.label) ?? null,
        allow: allow !== null,
        status: first?.status ?? null,
        kinds: answers.map(op => (isRecord(op.args.answer) ? op.args.answer.kind : null)).slice(0, 1),
        resolved, typed: hr.typed,
        again: again && isRecord(again.body) ? again.body.rpcCode ?? again.status : null,
      }, "the permission ask offers allow, the answer is the session's allow, the daemon resolves it as owner, and a second answer is -32010").toMatchObject({
        allow: true, status: 200, kinds: ["allow"], resolved: { resolution: "allowed", by: PERSON }, typed: [], again: -32010,
      });
    });

    // Main review finding 6 (P1), security finding 5: a plan takes approvePlan, never {kind: "answers"}.
    it("approves a plan ask on the board with approvePlan", async () => {
      const lane = await rig.session("planned", { prompt: "SCENARIO plan" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      const item = await askFor(hr, lane);
      const approve = item?.options.find(o => /^(approve|yes)\b/i.test(o.label)) ?? null;
      const answered = item && approve ? await hr.answer(item.id, { key: approve.key }) : null;
      const resolved = await resolution(rig, lane.sessionId);
      const answers = rig.tap.opsOf("session.answer").filter(op => op.args.sessionId === lane.sessionId);
      expect({
        options: item?.options.map(o => o.label) ?? null,
        approve: approve !== null,
        status: answered?.status ?? null,
        kinds: answers.map(op => (isRecord(op.args.answer) ? op.args.answer.kind : null)),
        resolved,
      }, "the plan ask offers approval, and approving it is the session's approvePlan").toMatchObject({
        approve: true, status: 200, kinds: ["approvePlan"], resolved: { resolution: "approved", by: PERSON },
      });
    });

    // Main review finding 6 (P1), round 05's ruling, rewritten in round 07 (F3): an ask of several questions is answered
    // in the lane. The board lists its questions, offers no choice and no words, and names the lane. (A one-question ask
    // is still answered on the board, keyed by its question: apps/hub/test/session-board.test.ts, as the scripted CLI
    // asks two.)
    it("lists a two-question ask on the board with its questions, no choices, and the lane to answer it in", async () => {
      const lane = await rig.session("asked", { prompt: "SCENARIO question" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      const item = await askFor(hr, lane);
      const got = await hr.cockpit("/api/escalations");
      const whole = isRecord(got.body) && Array.isArray(got.body.items) ? got.body.items.find(i => isRecord(i) && i.id === item?.id) : null;
      const full = isRecord(whole) ? whole : {};
      const shown = `${String(full.title)}\n${typeof full.context === "string" ? full.context : ""}`;
      expect({
        questions: [Q1, "Which sections should the file have?"].map(q => shown.includes(q)),
        labels: item?.options.map(o => o.label) ?? null,
        answerBy: full.answerBy ?? null,
        laneId: full.laneId ?? null,
      }, "the ask lists both questions, offers no choice and no words, and names the lane").toEqual({
        questions: [true, true], labels: [], answerBy: "screen", laneId: cockpitLaneId(lane.laneId),
      });
    });

    // Main review finding 6 (P1), security finding 4 (P2), R6a, rewritten in round 07 (F3): a board answer to an ask of
    // several questions is the hub's to refuse; nothing reaches the session and the ask stays open. (That a refused
    // session answer leaves its ask open and the next answer reaches the session again keeps a test of its own:
    // apps/hub/test/session-board.test.ts, with a stub session that refuses once.)
    it("refuses a board answer to a two-question ask, sends nothing to the session, and keeps the ask open", async () => {
      const lane = await rig.session("refused", { prompt: "SCENARIO question" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      const item = await askFor(hr, lane);
      const answered = item ? await hr.answer(item.id, { text: "alpha.txt" }) : null;
      await hr.poll();
      const open = item ? (await hr.board()).some(i => i.id === item.id && i.status === "open") : false;
      const record = await rig.info(lane.sessionId);
      expect({
        status: answered?.status ?? null,
        message: isRecord(answered?.body) ? answered.body.message ?? null : null,
        open, sent: rig.tap.opsOf("session.answer").filter(op => op.args.sessionId === lane.sessionId).length, pending: record?.pendingActions ?? null,
      }, "the hub refuses the board answer, the session hears nothing, and the ask stays open").toEqual({
        status: 409, message: "Answer this in the lane: it asks 2 questions.", open: true, sent: 0, pending: 1,
      });
    });

    // Main review finding 10 (P2), security finding 6 (P2), R6a: every poll opens one /v1/sessions subscription per
    // session lane and drops it after the snapshot.
    it("follows each session lane on one long-lived fleet subscription, not a snapshot per poll", async () => {
      const lane = await rig.session("followed", { prompt: "SCENARIO permission" });
      await rig.action(lane.sessionId);
      const hr = await hub();
      for (let i = 0; i < 3; i++) { await hr.poll(); await delay(250); }
      const streams = rig.tap.sessionStreams(lane.sessionId);
      expect({ opened: streams.length, open: streams.filter(s => s.open).length }, "three polls ride one fleet subscription that stays open")
        .toEqual({ opened: 1, open: 1 });
    });
  });

  describe("cockpit commands (R7a)", () => {
    // Main review finding 12 (P2), security finding 7 (P2), R7a: the title is the text's first 80 characters, so a
    // line break or a live lane's opening is refused by the fleet.
    it("titles a filed lane by its first line, cleaned, and unique among live lanes", async () => {
      const hr = await hub();
      const text = "Plan the move\nwith two lines";
      const first = await hr.act({ type: "lane.file", text, engine: "claude" }, anyKey());
      const second = await hr.act({ type: "lane.file", text, engine: "claude" }, anyKey());
      const titles = rig.tap.opsOf("session.create").filter(op => isRecord(op.answer) && op.answer.ok === true).map(op => String(op.args.title));
      expect({ statuses: [first.status, second.status], first: titles[0] ?? null, unique: titles.length === 2 && titles[0] !== titles[1], same: titles.every(t => t.startsWith("Plan the move")) },
        "a lane's title is its first line, and a second lane of the same words gets a title of its own").toEqual({ statuses: [200, 200], first: "Plan the move", unique: true, same: true });
    });

    // Main review spec gap (R7, the palette's New lane), R7a: no engine is refused, though N7 says Claude by default.
    it("files a claude lane when the command names no engine", async () => {
      const hr = await hub();
      const filed = await hr.act({ type: "lane.file", text: "Summarise the logs." }, anyKey());
      const create = rig.tap.opsOf("session.create")[0];
      expect({ status: filed.status, engine: create?.args.engine ?? null, prompt: create?.args.prompt ?? null },
        "lane.file with no engine opens a claude session with the text as its prompt").toEqual({ status: 200, engine: "claude", prompt: "Summarise the logs." });
    });

    // Security finding 10 (P3): the key is checked, then recorded only after the awaited op, so two requests with one
    // key at once both reach the fleet.
    it("files one session for two requests that carry one Idempotency-Key at the same time", async () => {
      const hr = await hub();
      const key = anyKey();
      const command = { type: "lane.file", text: "Check the queue.", engine: "claude" };
      const both = await Promise.all([hr.act(command, key), hr.act(command, key)]);
      await delay(500);
      const listed = rig.daemon ? await rig.daemon.call("session.list", {}) : null;
      const sessions = isRecord(listed) && Array.isArray(listed.sessions) ? listed.sessions.filter(s => isRecord(s) && String(s.title).startsWith("Check the queue.")) : [];
      const made = sessions[0];
      const laneId = isRecord(made) && typeof made.sessionId === "string" ? cockpitLaneId(`${NODE}.session.${made.sessionId}`) : null;
      expect({ statuses: both.map(r => r.status), sessions: sessions.length, laneIds: both.map(r => laneIdOf(r.body)) },
        "two requests with one key make one session, and both answer its lane").toEqual({ statuses: [200, 200], sessions: 1, laneIds: [laneId, laneId] });
    });
  });
});

describe("the hub's session relay when the session host goes away (R4)", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => { await rig?.close(); });
  afterEach(async () => { await h?.close(); h = null; });

  it("closes the relay with 1012 when the daemon restarts", async () => {
    const lane = await rig.session("host", { prompt: "remember the note" });
    await afterTurn(rig, lane.sessionId, NOTED);
    h = await rig.hub();
    const relay = await h.relay();
    await relay.initialize();
    await h.live(relay, lane.sessionId);
    await relay.subscribe(lane.sessionId);
    const closed = relay.closed(15_000);
    await rig.daemon?.restart();
    expect(await closed, "the session daemon leaving up closes the relay with 1012").toBe(1012);
  });

  it("answers initialize with -32051 when the node has no session daemon", async () => {
    await rig.agent.stop();
    await rig.daemon?.stop();
    rmSync(join(rig.agent.home, ".local", "bin", "morndo-sessiond"), { force: true });
    await rig.agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: rig.daemon?.socketPath ?? "/tmp/no-sessiond/sessiond.sock" } });
    await rig.agent.waitOnline();
    await rig.until("the node to say it has no session daemon", async () => (await rig.direct.nodes()).some(n => n.name === NODE && isRecord(n.health) && isRecord(n.health.sessiond) && n.health.sessiond.state === "absent"), 20_000);
    h = await rig.hub();
    const relay = await h.relay();
    const init = await relay.initialize();
    expect(errorCode(init), "initialize with no session daemon on any node is -32051").toBe(-32051);
  });
});

describe("the hub's deliveries to session lanes in doubt (R8a)", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  beforeAll(async () => { rig = await startRig({ daemon: "fake" }); });
  afterAll(async () => { await rig?.close(); });
  afterEach(async () => { await h?.close(); h = null; });

  // Main review finding 14 (P3), security finding 11 (P3), R8a: every envelope that is not ok becomes refused
  // bad_args, including one that may have reached the session.
  it("does not call a session send that may have gone through refused", async () => {
    const lane = await rig.session("doubt");
    h = await rig.hub();
    rig.fake?.dropNext("session.send");
    const answered = await fleetDeliveries(h.client).deliver({ id: `hub:doubt-${randomUUID()}`, lane: lane.title, text: "Ship it." });
    const sent = rig.tap.opsOf("session.send").map(op => (isRecord(op.answer) && isRecord(op.answer.error) ? op.answer.error.executed : null));
    expect({ fleet: sent, answered }, "a send the node may have made answers in doubt, never refused").toEqual({ fleet: ["maybe"], answered: { ok: false, inDoubt: true } });
  });
});

