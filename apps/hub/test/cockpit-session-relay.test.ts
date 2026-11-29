// The hub serves the Mac app's session lanes over the fleet: the relay, the roster, the asks, the deliveries
// and the push. One in-process hub, and a fake fleet that speaks session.* and /v1/sessions as the fleet client
// does. Each test names the behaviour and fails on that assertion while the hub does not do it. Synthetic data only.
import { createECDH, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kindCode } from "@morndo/domain";
import { FleetClient } from "@morndo/fleet-client";
import { WebSocket, type RawData } from "ws";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { fleetPorts } from "../src/adapters/fleet-adapters.ts";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import {
  ACTION_ID, ACTION_TITLE, BIG_ACTION, BIG_BYTES, LANE_ID, NODE, SESSION_ID,
  startSessionFleet, type SessionFleet,
} from "./helpers/session-fleet.ts";

const OFFICE = "North Annex";
const SILENT = { warn() {}, error() {} };

type Frame = Record<string, unknown>;
const isFrame = (v: unknown): v is Frame => typeof v === "object" && v !== null && !Array.isArray(v);

function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

type Relay = {
  status: number;
  opened: boolean;
  frames: unknown[];
  closeCode: number | null;
  send(value: unknown): void;
  wait(match: (frame: unknown) => boolean, ms: number): Promise<unknown>;
  nextClose(ms: number): Promise<number | null>;
  stop(): void;
};

type Rig = {
  fleet: SessionFleet;
  client: FleetClient;
  hub: InProcessHub;
  observation: ObservationService;
  cookie: string;
  open(path: string, headers: Record<string, string>): Promise<Relay>;
  close(): Promise<void>;
};

function openRelay(base: string, path: string, headers: Record<string, string>): Promise<Relay> {
  return new Promise(resolve => {
    const frames: unknown[] = [];
    let status = 0;
    let opened = false;
    let closeCode: number | null = null;
    let settled = false;
    const ws = new WebSocket(base.replace(/^http/, "ws") + path, { headers, maxPayload: 32 << 20 });
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(relay); };
    const timer = setTimeout(finish, 2000);
    const relay: Relay = {
      get status() { return status; },
      get opened() { return opened; },
      frames,
      get closeCode() { return closeCode; },
      send(value) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value)); },
      async wait(match, ms) {
        const end = Date.now() + ms;
        for (;;) {
          const found = frames.find(match) ?? null;
          if (found) return found;
          if (!opened || Date.now() >= end) return null;
          await new Promise(r => setTimeout(r, 15));
        }
      },
      nextClose(ms) {
        if (closeCode !== null) return Promise.resolve(closeCode);
        if (!opened) return Promise.resolve(null);
        return new Promise(resolveClose => {
          const giveUp = setTimeout(() => resolveClose(closeCode), ms);
          ws.once("close", code => { clearTimeout(giveUp); resolveClose(code); });
        });
      },
      stop() { ws.terminate(); },
    };
    ws.on("message", (data: RawData) => {
      const text = utf8(data);
      try { frames.push(JSON.parse(text) as unknown); }
      catch { frames.push(text); }
    });
    ws.on("close", code => { closeCode = code; });
    ws.on("error", () => {});
    ws.on("unexpected-response", (_req, res) => { status = res.statusCode ?? 0; res.resume(); finish(); });
    ws.on("open", () => { opened = true; status = 101; finish(); });
  });
}

async function startRelayHub(): Promise<Rig> {
  const fleet = await startSessionFleet();
  const stagingDir = mkdtempSync(join(tmpdir(), "morndo-relay-staging-"));
  const relays: Relay[] = [];
  let stopPorts = (): void => { rmSync(stagingDir, { recursive: true, force: true }); };
  try {
    const client = new FleetClient(fleet.socketPath, { log: SILENT });
    const ports = fleetPorts(client, { files: null, stagingDir });
    stopPorts = () => ports.stop();
    await ports.start();
    const observation = new ObservationService(ports.tmux, 1000);
    const hub = await startInProcessHub({
      observation, officeName: OFFICE, fleetSocket: fleet.socketPath, deferNotificationBoard: true,
      watch: {
        workers: () => observation.snapshot().workers.map(w => ({ id: w.id, name: w.name })),
        history: id => observation.history(id),
        openQuestions: id => observation.openQuestions(id),
        screen: id => observation.screen(id),
      },
    });
    const cookie = await hub.cookie();
    return {
      fleet, client, hub, observation, cookie,
      open: async (path, headers) => {
        const relay = await openRelay(hub.base, path, headers);
        relays.push(relay);
        return relay;
      },
      close: async () => {
        for (const relay of relays) relay.stop();
        await hub.close();
        stopPorts();
        await fleet.close();
      },
    };
  } catch (error) {
    stopPorts();
    await fleet.close();
    throw error;
  }
}

const initParams = { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } };
const rpc = (id: number, method: string, params: unknown) => ({ jsonrpc: "2.0", id, method, params });
const byId = (id: number) => (frame: unknown) => isFrame(frame) && frame.id === id;

function errorCode(frame: unknown): number | null {
  if (!isFrame(frame) || !isFrame(frame.error) || typeof frame.error.code !== "number") return null;
  return frame.error.code;
}

function resultMode(frame: unknown): string | null {
  if (!isFrame(frame) || !isFrame(frame.result) || typeof frame.result.mode !== "string") return null;
  return frame.result.mode;
}

function fieldBy(value: unknown, token: string): string | null {
  let found: string | null = null;
  const walk = (v: unknown) => {
    if (found !== null || !v || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const item of v) walk(item); return; }
    const record = v as Record<string, unknown>;
    if ((record.kind === token || record.type === token) && typeof record.by === "string") { found = record.by; return; }
    for (const item of Object.values(record)) walk(item);
  };
  walk(value);
  return found;
}

function firstBy(frames: readonly unknown[], token: string): string | null {
  for (const frame of frames) {
    const by = fieldBy(frame, token);
    if (by !== null) return by;
  }
  return null;
}

function longestString(value: unknown): number {
  let longest = 0;
  const walk = (v: unknown) => {
    if (typeof v === "string") longest = Math.max(longest, v.length);
    else if (Array.isArray(v)) for (const item of v) walk(item);
    else if (v && typeof v === "object") for (const item of Object.values(v)) walk(item);
  };
  walk(value);
  return longest;
}

function rpcCode(value: unknown): number | null {
  let found: number | null = null;
  const walk = (v: unknown) => {
    if (found !== null || !v || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const item of v) walk(item); return; }
    for (const [key, item] of Object.entries(v as Record<string, unknown>)) {
      if ((key === "code" || key === "rpcCode") && item === -32010) { found = -32010; return; }
      walk(item);
    }
  };
  walk(value);
  return found;
}

function notices(frames: readonly unknown[]): { sessionId: string; reason: string }[] {
  const out: { sessionId: string; reason: string }[] = [];
  for (const frame of frames) {
    if (!isFrame(frame) || frame.method !== "session.unsubscribed" || !isFrame(frame.params)) continue;
    if (typeof frame.params.sessionId !== "string" || typeof frame.params.reason !== "string") continue;
    out.push({ sessionId: frame.params.sessionId, reason: frame.params.reason });
  }
  return out;
}

async function bodyOf(res: Response): Promise<{ status: number; body: unknown }> {
  const text = await res.text();
  if (!text) return { status: res.status, body: null };
  try { return { status: res.status, body: JSON.parse(text) as unknown }; }
  catch { return { status: res.status, body: text }; }
}

function cookieHeaders(cookie: string, origin: string | null = ORIGIN): Record<string, string> {
  const headers: Record<string, string> = { cookie: `__Host-morndo=${cookie}` };
  if (origin !== null) headers.origin = origin;
  return headers;
}

async function cockpit(rig: Rig, path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  headers.set("cookie", `__Host-morndo=${rig.cookie}`);
  if (!headers.has("origin")) headers.set("origin", ORIGIN);
  return bodyOf(await fetch(rig.hub.base + path, { ...init, headers }));
}

async function postAction(rig: Rig, command: unknown, key: string): Promise<void> {
  await cockpit(rig, "/api/cockpit/actions", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(command),
  });
}

async function handshake(relay: Relay, sessionId: string): Promise<unknown> {
  if (!relay.opened) return null;
  relay.send(rpc(0, "initialize", initParams));
  await relay.wait(byId(0), 400);
  relay.send(rpc(1, "session.subscribe", { sessionId }));
  return relay.wait(byId(1), 400);
}

describe("the hub's session relay over the fleet", () => {
  let rig: Rig;
  beforeEach(async () => { rig = await startRelayHub(); });
  afterEach(async () => { await rig?.close(); });

  it("upgrades the cockpit session relay, initializes, and returns a snapshot", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    const subscribed = await handshake(relay, SESSION_ID);
    expect({ upgrade: relay.status, mode: resultMode(subscribed) }, "the relay upgrades and subscribe returns a snapshot").toEqual({
      upgrade: 101, mode: "snapshot",
    });
  });

  it("answers a call written before initialize returns, and returns a 3 MB session.action whole", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    if (relay.opened) {
      relay.send(rpc(0, "initialize", initParams));
      relay.send(rpc(1, "session.get", { sessionId: SESSION_ID }));
      relay.send(rpc(2, "session.action", { sessionId: SESSION_ID, actionId: BIG_ACTION }));
      await relay.wait(byId(0), 400);
      await relay.wait(byId(1), 400);
      await relay.wait(byId(2), 400);
    }
    expect({
      initialize: relay.frames.some(byId(0)),
      get: relay.frames.some(byId(1)),
      bytes: longestString(relay.frames),
    }, "a call pipelined behind initialize still gets a result, and a 3 MB session.action arrives whole").toEqual({
      initialize: true, get: true, bytes: BIG_BYTES,
    });
  });

  it("refuses session.create and session.list on the relay", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    if (relay.opened) {
      relay.send(rpc(0, "initialize", initParams));
      await relay.wait(byId(0), 400);
      relay.send(rpc(2, "session.create", {}));
      relay.send(rpc(3, "session.list", {}));
      await relay.wait(byId(2), 400);
      await relay.wait(byId(3), 400);
    }
    expect({
      create: errorCode(relay.frames.find(byId(2)) ?? null),
      list: errorCode(relay.frames.find(byId(3)) ?? null),
    }, "session.create and session.list on the relay are unknown methods").toEqual({ create: -32601, list: -32601 });
  });

  it("runs session.answer as the principal owner when the client named itself Morndo", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    if (relay.opened) {
      relay.send(rpc(0, "initialize", initParams));
      relay.send(rpc(1, "session.answer", {
        sessionId: SESSION_ID, actionId: ACTION_ID, answer: { kind: "answers", answers: { [ACTION_TITLE]: "Yes" } },
      }));
      await relay.wait(byId(1), 400);
    }
    const answered = rig.fleet.ops.find(op => op.op === "session.answer");
    expect({ initializeName: "Morndo", personId: answered?.personId ?? null }, "session.answer runs as owner, and the initialize name is ignored").toEqual({
      initializeName: "Morndo", personId: "owner",
    });
  });

  it("names the principal on the workspace and keeps owner on the session", async () => {
    const workspace = await cockpit(rig, "/api/cockpit/workspace");
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    if (relay.opened) {
      await handshake(relay, SESSION_ID);
      rig.fleet.emit({ type: "action.resolved", actionId: ACTION_ID, resolution: "answered", by: "owner" });
      await relay.wait(frame => fieldBy(frame, "action.resolved") !== null, 400);
    }
    const name = isFrame(workspace.body) && isFrame(workspace.body.me) && typeof workspace.body.me.name === "string"
      ? workspace.body.me.name : null;
    expect({
      workspace: name, author: firstBy(relay.frames, "user"), by: firstBy(relay.frames, "action.resolved"),
    }, "the workspace's me names the principal, and an action's by and a message's author stay owner").toEqual({
      workspace: OFFICE, author: "owner", by: "owner",
    });
  });

  it("refuses a session the roster does not have, and does not ask the fleet", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    let reply: unknown = null;
    if (relay.opened) {
      relay.send(rpc(0, "initialize", initParams));
      await relay.wait(byId(0), 400);
      relay.send(rpc(1, "session.subscribe", { sessionId: "missing-session" }));
      reply = await relay.wait(byId(1), 400);
    }
    expect({
      code: errorCode(reply), asked: rig.fleet.subs.map(sub => sub.sessionId),
    }, "a session the roster does not have is -32050, and the fleet is not asked").toEqual({ code: -32050, asked: [] });
  });

  it("sends one forbidden unsubscribe when the lane leaves, and then no more events", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    await handshake(relay, SESSION_ID);
    const mark = relay.frames.length;
    rig.fleet.dropSession();
    if (relay.opened) await relay.wait(frame => notices([frame]).length > 0, 400);
    rig.fleet.emit({ type: "action.requested", action: { actionId: "act-later", kind: "question" } });
    if (relay.opened) await relay.wait(() => false, 100);
    expect({
      notices: notices(relay.frames),
      later: relay.frames.slice(mark).filter(frame => fieldBy(frame, "action.requested") !== null).length,
    }, "losing the lane sends one forbidden unsubscribe and then nothing").toEqual({
      notices: [{ sessionId: SESSION_ID, reason: "forbidden" }], later: 0,
    });
  });

  it("closes the relay with 4401 when the device is revoked", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    const who = rig.hub.access.authenticate(rig.cookie, false);
    const closed = relay.nextClose(1000);
    if (who) rig.hub.access.revoke(who.endpoint.id);
    expect(await closed, "revoking the device closes the relay with 4401").toBe(4401);
  });

  it("closes the relay with 1012 when sessiond leaves up, and initialize with no host is -32051", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    const closed = relay.nextClose(1000);
    rig.fleet.setSessiond({ state: "down", reason: "stopped" });
    const close = await closed;
    relay.stop();
    rig.fleet.setSessiond({ state: "absent" });
    const again = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie));
    let init: unknown = null;
    if (again.opened) {
      again.send(rpc(0, "initialize", initParams));
      init = await again.wait(byId(0), 400);
    }
    expect({ close, init: errorCode(init) }, "sessiond leaving up closes the relay with 1012, and initialize with no host is -32051").toEqual({
      close: 1012, init: -32051,
    });
  });

  it("lists a pending session lane as warn in the hub's waiting words, and leaves a tmux lane without a session", async () => {
    await rig.observation.poll();
    const sidebar = await cockpit(rig, "/api/cockpit/sidebar");
    const rows = sidebarRows(sidebar.body);
    const notes = rows.find(row => row.title === "notes") ?? null;
    const mail = rows.find(row => row.title === "mail") ?? null;
    const notesView = notes ? await cockpit(rig, `/api/cockpit/lanes/${notes.id}`) : null;
    const mailView = mail ? await cockpit(rig, `/api/cockpit/lanes/${mail.id}`) : null;
    expect({
      notes: notes && notesView ? {
        state: notes.state, stateWord: notes.stateWord, waitsFor: actor(notesView.body, "waitsFor"), session: laneSession(notesView.body),
      } : null,
      mail: mailView ? laneSession(mailView.body) : "absent",
    }, "a pending action sets the session lane to warn, waiting for the owner in the hub's own waiting words, and a tmux lane has no session").toEqual({
      notes: {
        state: "warn", stateWord: "needs you",
        waitsFor: { id: "owner", name: OFFICE, shortName: "You" },
        session: { engine: "claude", host: NODE, sessionId: SESSION_ID, state: "waiting" },
      },
      mail: null,
    });
  });

  it("lists an open session action as a decision and answers it with session.answer, never by typing a pane", async () => {
    await rig.observation.poll();
    rig.hub.escalations.poll();
    const board = await cockpit(rig, "/api/escalations");
    const open = asks(board.body).filter(item => item.status === "open" && item.need === "decision");
    const id = open[0]?.id ?? "missing-ask";
    await answer(rig, id);
    const second = await answer(rig, id);
    expect({
      listed: open.length,
      answered: rig.fleet.ops.filter(op => op.op === "session.answer").map(op => ({ actionId: op.args.actionId ?? null, personId: op.personId })),
      typed: rig.fleet.typed,
      again: rpcCode(second.body),
    }, "the open action is a decision, the answer calls session.answer once and types nothing, and a second answer is -32010").toEqual({
      listed: 1,
      answered: [{ actionId: ACTION_ID, personId: "owner" }],
      typed: [],
      again: -32010,
    });
  });

  it("creates one claude session per Idempotency-Key for lane.file", async () => {
    await postAction(rig, { type: "lane.file", text: "Draft the note.", engine: "claude" }, "file-a");
    await postAction(rig, { type: "lane.file", text: "Draft the note.", engine: "claude" }, "file-a");
    await postAction(rig, { type: "lane.file", text: "Another note.", engine: "claude" }, "file-b");
    expect(rig.fleet.ops.filter(op => op.op === "session.create").map(op => ({
      engine: op.args.engine ?? null, prompt: op.args.prompt ?? null, personId: op.personId, key: op.key, node: op.node,
    })), "lane.file creates one claude session per Idempotency-Key, with the text as the prompt").toEqual([
      { engine: "claude", prompt: "Draft the note.", personId: "owner", key: "file-a", node: NODE },
      { engine: "claude", prompt: "Another note.", personId: "owner", key: "file-b", node: NODE },
    ]);
  });

  it("stops and restarts the session for lane.act stop and restart", async () => {
    const laneId = cockpitLaneId(LANE_ID);
    await postAction(rig, { type: "lane.act", laneId, act: "stop" }, "act-stop");
    await postAction(rig, { type: "lane.act", laneId, act: "restart" }, "act-restart");
    expect(rig.fleet.ops.filter(op => op.op === "session.stop" || op.op === "session.restart").map(op => ({
      op: op.op, sessionId: op.args.sessionId ?? null, personId: op.personId,
    })), "lane.act stop then restart calls session.stop then session.restart").toEqual([
      { op: "session.stop", sessionId: SESSION_ID, personId: "owner" },
      { op: "session.restart", sessionId: SESSION_ID, personId: "owner" },
    ]);
  });

  it("removes the session for lane.undoFile", async () => {
    await postAction(rig, { type: "lane.undoFile", laneId: cockpitLaneId(LANE_ID) }, "undo-1");
    expect(rig.fleet.ops.map(op => ({
      op: op.op, sessionId: op.args.sessionId ?? null, personId: op.personId,
    })), "lane.undoFile is session.remove").toEqual([
      { op: "session.remove", sessionId: SESSION_ID, personId: "owner" },
    ]);
  });

  it("sends a delivery to a session lane with session.send, and queues a tmux lane", async () => {
    const port = fleetDeliveries(rig.client);
    await port.deliver({ id: "hub-note-1", lane: "notes", text: "Ship it." });
    await port.deliver({ id: "hub-mail-1", lane: "mail", text: "Morning." });
    expect({
      send: rig.fleet.ops.filter(op => op.op === "session.send").map(op => ({
        key: op.key, text: op.args.text ?? null, personId: op.personId, sessionId: op.args.sessionId ?? null,
      })),
      queued: rig.fleet.deliveries.map(delivery => delivery.lane),
    }, "a delivery to a session lane is session.send keyed by the delivery id, and a tmux lane stays on the delivery queue").toEqual({
      send: [{ key: "hub-note-1", text: "Ship it.", personId: "owner", sessionId: SESSION_ID }],
      queued: ["mail"],
    });
  });

  it("sends no push for a pending action already open, then one decision push for the next and no worker push", async () => {
    await subscribe(rig);
    await rig.observation.poll();
    rig.hub.escalations.poll();
    rig.hub.notifications.board(rig.hub.escalations.board().items);
    for (const worker of rig.observation.snapshot().workers) {
      rig.hub.notifications.worker(worker.id, worker.needsYou, worker.waitingOn, true);
    }
    const first = pushKinds(rig);
    rig.hub.escalations.subscribe(board => rig.hub.notifications.board(board.items));
    rig.fleet.openAction("act-notes-2", "Archive the note?");
    await rig.observation.poll();
    rig.hub.escalations.poll();
    await new Promise(resolve => setTimeout(resolve, 1300));
    await rig.hub.notifications.settled();
    expect({ first, later: pushKinds(rig) }, "the first look at a pending action sends no push, and the next action sends one decision push and no worker push").toEqual({
      first: [], later: [kindCode("decision")],
    });
  });

  it("refuses to open the relay as someone else", async () => {
    const relay = await rig.open("/api/cockpit/sessions?as=owner", cookieHeaders(rig.cookie));
    expect(relay.status, "a relay upgrade with ?as= is refused 400").toBe(400);
  });

  it("lets a bearer with no Origin subscribe", async () => {
    const relay = await rig.open("/api/cockpit/sessions", { authorization: `Bearer ${rig.cookie}` });
    const subscribed = await handshake(relay, SESSION_ID);
    expect({ upgrade: relay.status, mode: resultMode(subscribed) }, "a bearer with no Origin can subscribe").toEqual({
      upgrade: 101, mode: "snapshot",
    });
  });

  it("refuses a cookie upgrade from another Origin", async () => {
    const relay = await rig.open("/api/cockpit/sessions", cookieHeaders(rig.cookie, "https://other.example.test"));
    expect(relay.status, "a cookie upgrade from another Origin is forbidden").toBe(403);
  });
});

function sidebarRows(body: unknown): { id: string; title: string; state: string; stateWord: string }[] {
  if (!isFrame(body)) return [];
  const rows = [...(Array.isArray(body.managerLanes) ? body.managerLanes : []), ...(Array.isArray(body.pins) ? body.pins : [])];
  const out: { id: string; title: string; state: string; stateWord: string }[] = [];
  for (const row of rows) {
    if (!isFrame(row) || typeof row.id !== "string" || typeof row.title !== "string") continue;
    out.push({
      id: row.id, title: row.title,
      state: typeof row.state === "string" ? row.state : "",
      stateWord: typeof row.stateWord === "string" ? row.stateWord : "",
    });
  }
  return out;
}

function actor(body: unknown, key: string): { id: string; name: string; shortName: string } | null {
  const value = isFrame(body) ? body[key] : null;
  if (!isFrame(value) || typeof value.id !== "string" || typeof value.name !== "string" || typeof value.shortName !== "string") return null;
  return { id: value.id, name: value.name, shortName: value.shortName };
}

function laneSession(body: unknown): { engine: string; host: string; sessionId: string; state: string } | null {
  const session = isFrame(body) ? body.session : null;
  if (!isFrame(session) || typeof session.engine !== "string" || typeof session.host !== "string" || typeof session.sessionId !== "string" || typeof session.state !== "string") return null;
  return { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state };
}

function asks(body: unknown): { id: string; status: string; need: string }[] {
  if (!isFrame(body) || !Array.isArray(body.items)) return [];
  const out: { id: string; status: string; need: string }[] = [];
  for (const item of body.items) {
    if (!isFrame(item) || typeof item.id !== "string") continue;
    out.push({
      id: item.id,
      status: typeof item.status === "string" ? item.status : "",
      need: typeof item.need === "string" ? item.need : "",
    });
  }
  return out;
}

function answer(rig: Rig, id: string): Promise<{ status: number; body: unknown }> {
  return cockpit(rig, `/api/escalations/${id}/answer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Yes", requestId: randomUUID() }),
  });
}

function pushKinds(rig: Rig): number[] {
  const want = new Set([kindCode("decision"), kindCode("worker")]);
  return rig.hub.pushes.flatMap(push => {
    const kind = isFrame(push.payload) && typeof push.payload.kind === "number" ? push.payload.kind : null;
    return kind !== null && want.has(kind) ? [kind] : [];
  });
}

async function subscribe(rig: Rig): Promise<void> {
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const res = await rig.hub.post("/api/push/subscription", {
    endpoint: "https://fcm.googleapis.com/fcm/send/relay",
    keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 5).toString("base64url") },
  }, { cookie: `__Host-morndo=${rig.cookie}` });
  await res.text();
  if (res.status !== 200) throw new Error(`push subscribe answered ${res.status}`);
}
