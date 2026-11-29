// A fake fleet for the hub's session relay: POST /v1/op for session.* (and the inventory and pane ops the hub's
// fleet adapters already ask), and WS /v1/sessions in the frames @morndo/fleet-client sends and reads. Synthetic
// data only. One node, one session lane, one tmux lane.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { formatSessionLaneId, formatWorkerId } from "@morndo/protocol";

export const NODE = "pc";
export const SESSION_ID = "11111111-1111-4111-8111-111111111111";
export const LANE_ID = formatSessionLaneId(NODE, SESSION_ID);
export const ACTION_ID = "act-notes-1";
export const ACTION_TITLE = "Ship the note?";
export const BIG_ACTION = "act-big";
export const BIG_BYTES = 3_000_000;
export const MAIL_ID = formatWorkerId({ node: NODE, server: "0a1b2c3d", pane: 1 });
const STORE = "33333333-3333-4333-8333-333333333333";

export type Sessiond =
  | { state: "up"; version: string }
  | { state: "down"; reason: string }
  | { state: "stuck"; reason: string }
  | { state: "absent" };

export type RecordedOp = {
  op: string;
  node: string | null;
  lane: string | null;
  workerId: string | null;
  key: string | null;
  personId: string | null;
  args: Record<string, unknown>;
};

export type RecordedDelivery = { id: string; lane: string | null; workerId: string | null; text: string };
export type RecordedSub = { node: string; sessionId: string; fromSeq: number | null };

type Action = Record<string, unknown>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

export function questionAction(actionId: string, title: string): Action {
  return {
    actionId, kind: "question", toolName: "Ask", toolUseId: `tool-${actionId}`, title,
    input: { question: title }, requestedAt: "2026-11-29T00:00:00.000Z",
    questions: [{ question: title, options: [] }],
  };
}

export type SessionFleet = {
  socketPath: string;
  ops: RecordedOp[];
  deliveries: RecordedDelivery[];
  typed: string[];
  subs: RecordedSub[];
  setSessiond(next: Sessiond): void;
  dropSession(): void;
  openAction(actionId: string, title: string): void;
  emit(event: unknown): void;
  close(): Promise<void>;
};

export async function startSessionFleet(): Promise<SessionFleet> {
  const dir = mkdtempSync(join(tmpdir(), "morndo-session-fleet-"));
  const socketPath = join(dir, "fleet.sock");
  const ops: RecordedOp[] = [];
  const deliveries: RecordedDelivery[] = [];
  const typed: string[] = [];
  const subs: RecordedSub[] = [];
  let sessiond: Sessiond = { state: "up", version: "1.0.0" };
  let dropped = false;
  let seq = 1;
  let storeSeq = 0;
  const open: Action[] = [questionAction(ACTION_ID, ACTION_TITLE)];
  const answered = new Set<string>();
  const events: { ws: WebSocket }[] = [];
  const sessions: { ws: WebSocket; sessionId: string }[] = [];

  const health = () => ({
    memTotal: 1024, memAvailable: 512, psiSome10: null, psiFull10: null, diskFreeHome: 1024, load1: 0,
    tmuxOk: true, wallClock: 1_700_000_000_000, spoolDepth: 0, drops: 0, sessiond,
  });
  const summary = () => ({
    sessionId: SESSION_ID, laneId: LANE_ID, title: "notes", engine: "claude", cwd: "/work/notes",
    state: open.length > 0 ? "waiting" : "idle", pendingActions: open.length, createdAt: "2026-11-29T00:00:00.000Z",
  });
  const sessionInfo = () => ({ ...summary(), lastSeq: seq, pid: 1 });
  const snapshot = () => ({
    session: sessionInfo(), items: [{
      kind: "user", itemId: "item-1", by: "owner", text: "Hello from the desk.", parentToolUseId: null,
    }], pendingActions: open.slice(), olderItems: false,
  });
  const panes = () => [{ workerId: MAIL_ID, window: "mail", cwd: "/work/mail", status: null, pid: null }];
  const lanes = () => [
    ...(dropped ? [] : [{ name: "notes", node: NODE, workerId: LANE_ID, conflict: false }]),
    { name: "mail", node: NODE, workerId: MAIL_ID, conflict: false },
  ];
  const inventory = () => ({ panes: panes(), invVersion: 1, ...(dropped ? {} : { sessions: [summary()] }) });

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { "content-type": "application/json", "content-length": String(data.length) });
    res.end(data);
  };
  const ok = (result: unknown) => ({ ok: true, result, store: STORE, storeSeq });
  const broadcast = (frame: unknown) => {
    const data = JSON.stringify(frame);
    for (const s of events) if (s.ws.readyState === s.ws.OPEN) s.ws.send(data);
  };
  const announce = () => broadcast({ t: "inventory", node: NODE, body: inventory() });

  function sessionResult(op: string, args: Record<string, unknown>): unknown {
    if (op === "session.answer") {
      const actionId = text(args.actionId) ?? "";
      if (answered.has(actionId)) {
        return {
          ok: false, store: STORE, storeSeq,
          error: { code: "rejected", executed: "no", message: "This action was already answered.", detail: { rpcCode: -32010 } },
        };
      }
      answered.add(actionId);
      return ok({ ok: true });
    }
    if (op === "session.action") {
      const actionId = text(args.actionId) ?? "";
      const known = open.find(a => a.actionId === actionId);
      const action = known ?? (actionId === BIG_ACTION
        ? { ...questionAction(BIG_ACTION, "A long note"), input: "a".repeat(BIG_BYTES) }
        : questionAction(actionId || ACTION_ID, ACTION_TITLE));
      return ok({ action });
    }
    if (op === "session.create") return ok({ sessionId: "22222222-2222-4222-8222-222222222222" });
    if (op === "session.list") return ok({ sessions: dropped ? [] : [summary()] });
    if (op === "session.get") return ok({ session: sessionInfo() });
    if (op === "session.history") return ok({ items: snapshot().items, more: false });
    if (op === "session.item") return ok({ item: snapshot().items[0] });
    return ok({ ok: true });
  }

  function opResult(op: string, args: Record<string, unknown>): unknown {
    if (op === "inventory.get") return ok(inventory());
    if (op === "pane.captureMany") {
      const ids = Array.isArray(args.workerIds) ? args.workerIds.filter((id): id is string => typeof id === "string") : [];
      return ok({ captures: ids.map(workerId => ({ workerId, text: workerId === MAIL_ID ? "mail" : null, truncated: false })) });
    }
    if (op === "pane.send") {
      typed.push(text(args.text) ?? "");
      return ok({ problem: null, typedAt: 1 });
    }
    if (op.startsWith("session.")) return sessionResult(op, args);
    return ok({ ok: true });
  }

  async function readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 8 << 20) return null;
      chunks.push(buf);
    }
    if (chunks.length === 0) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
    catch { return null; }
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://fleet").pathname;
    if (req.method === "GET" && path === "/v1/caps") return sendJson(res, 200, { api: [1], stickyLanes: [] });
    if (req.method === "GET" && path === "/v1/nodes") {
      return sendJson(res, 200, [{ name: NODE, status: "online", health: health(), agent: "0.0.0-test", commit: null, proto: [1], update: null }]);
    }
    if (req.method === "GET" && path === "/v1/lanes") return sendJson(res, 200, lanes());
    const body = req.method === "POST" ? await readBody(req) : null;
    const rec = isRecord(body) ? body : {};
    if (req.method === "POST" && path === "/v1/deliveries") {
      const delivery = {
        id: text(rec.id) ?? "", lane: text(rec.lane), workerId: text(rec.workerId), text: text(rec.text) ?? "",
      };
      deliveries.push(delivery);
      const target = delivery.lane !== null ? { lane: delivery.lane } : { workerId: delivery.workerId ?? MAIL_ID };
      return sendJson(res, 200, {
        ok: true,
        delivery: { id: delivery.id, node: NODE, target, state: "queued", queuedAt: 1, notAfter: 2 },
      });
    }
    if (req.method === "POST" && path === "/v1/op") {
      const args = isRecord(rec.args) ? rec.args : {};
      const as = isRecord(args.as) ? args.as : {};
      storeSeq += 1;
      const call: RecordedOp = {
        op: text(rec.op) ?? "", node: text(rec.node), lane: text(rec.lane), workerId: text(rec.workerId),
        key: text(rec.key), personId: text(as.personId), args,
      };
      ops.push(call);
      return sendJson(res, 200, opResult(call.op, args));
    }
    sendJson(res, 404, { ok: false });
  }

  const server = createServer((req, res) => {
    void onRequest(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { ok: false }); });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://fleet").pathname;
    if (path !== "/v1/events" && path !== "/v1/sessions") { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => {});
      if (path === "/v1/events") {
        events.push({ ws });
        ws.on("close", () => {
          const i = events.findIndex(s => s.ws === ws);
          if (i >= 0) events.splice(i, 1);
        });
        ws.send(JSON.stringify({ t: "status", node: NODE, body: { status: "online" } }));
        ws.send(JSON.stringify({ t: "health", node: NODE, body: health() }));
        ws.send(JSON.stringify({ t: "inventory", node: NODE, body: inventory() }));
        return;
      }
      ws.on("message", (raw: RawData) => {
        let value: unknown;
        try { value = JSON.parse(utf8(raw)) as unknown; } catch { return; }
        if (!isRecord(value) || value.t !== "sub" || typeof value.sessionId !== "string") return;
        const sessionId = value.sessionId;
        subs.push({
          node: typeof value.node === "string" ? value.node : NODE, sessionId,
          fromSeq: typeof value.fromSeq === "number" ? value.fromSeq : null,
        });
        sessions.push({ ws, sessionId });
        if (dropped || sessionId !== SESSION_ID) {
          ws.send(JSON.stringify({ t: "end", node: NODE, sessionId, reason: "unknown" }));
          return;
        }
        ws.send(JSON.stringify({ t: "snapshot", node: NODE, sessionId, snapshot: snapshot() }));
      });
      ws.on("close", () => {
        const i = sessions.findIndex(s => s.ws === ws);
        if (i >= 0) sessions.splice(i, 1);
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath, ops, deliveries, typed, subs,
    setSessiond(next) {
      sessiond = next;
      broadcast({ t: "health", node: NODE, body: health() });
    },
    dropSession() {
      dropped = true;
      open.splice(0);
      const data = JSON.stringify({ t: "end", node: NODE, sessionId: SESSION_ID, reason: "removed" });
      for (const s of sessions) if (s.sessionId === SESSION_ID && s.ws.readyState === s.ws.OPEN) s.ws.send(data);
      announce();
    },
    openAction(actionId, title) {
      const action = questionAction(actionId, title);
      open.push(action);
      seq += 1;
      const data = JSON.stringify({ t: "ev", node: NODE, sessionId: SESSION_ID, seq, event: { type: "action.requested", action } });
      for (const s of sessions) if (s.sessionId === SESSION_ID && s.ws.readyState === s.ws.OPEN) s.ws.send(data);
      announce();
    },
    emit(event) {
      seq += 1;
      const data = JSON.stringify({ t: "ev", node: NODE, sessionId: SESSION_ID, seq, event });
      for (const s of sessions) if (s.sessionId === SESSION_ID && s.ws.readyState === s.ws.OPEN) s.ws.send(data);
    },
    close() {
      for (const s of [...events, ...sessions]) s.ws.terminate();
      wss.close();
      return new Promise(resolve => {
        server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); });
      });
    },
  };
}
