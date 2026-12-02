// The hub's update hold covers the cockpit's writes (hub RL9, docs/domain.md: a write other than a revocation, a
// narrowing or a sign-in is refused while hold.json names the hub, and every write in flight is counted). While held,
// POST /api/cockpit/actions, /uploads, /auth/token and the link sign-in routes answer 503 with the ApiError code
// `unavailable` and Retry-After: 1, and change nothing; the session relay's upgrade is taken (its reads and subscriptions go
// on, its write frames answer -32053); reads, the feed, a
// revocation, the Mac's step-up and its sign-out go on. A command running when the hold starts is counted in flight
// until it ends. Synthetic data only.
import { request } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import type { CommandResult } from "@morndo/cockpit-api";
import { expectApiError, expectContract, readCockpit, rowsIn, signedCookie } from "./helpers/cockpit.ts";
import { fakeSessionFleet, type SessionFleet } from "./helpers/session-fleet.ts";

let hub: InProcessHub | null = null;
let fleet: SessionFleet | null = null;
afterEach(async () => { await hub?.close(); hub = null; fleet?.restore(); fleet = null; });

const KEY = "north-annex-hold-1";
const command = { type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample." };

async function start(): Promise<{ hub: InProcessHub; cookie: string; hold(): Promise<void>; release(): Promise<void> }> {
  const started = await startInProcessHub({ officeName: "North Annex" });
  hub = started;
  const cookie = await signedCookie(started);
  const file = join(started.dir, "hold.json");
  const health = async () => (await readCockpit(started, "/api/health", cookie)).body as { held?: boolean; inFlight?: { kind: string; id: string }[] };
  return {
    hub: started, cookie,
    async hold() {
      writeFileSync(file, JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
      await expect.poll(async () => (await health()).held, { timeout: 4000 }).toBe(true);
    },
    async release() {
      rmSync(file);
      await expect.poll(async () => (await health()).held, { timeout: 4000 }).toBe(false);
    },
  };
}

const post = (h: InProcessHub, cookie: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  readCockpit(h, path, cookie, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function refusedUpgrade(h: InProcessHub, cookie: string, path: string): Promise<{ status: number; retryAfter: string | undefined; body: unknown } | "open"> {
  return new Promise(resolve => {
    const ws = new WebSocket(h.base.replace(/^http/, "ws") + path, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } });
    ws.on("unexpected-response", (_req, res) => {
      let text = "";
      res.on("data", chunk => { text += String(chunk); });
      res.on("end", () => {
        let body: unknown = null;
        try { body = JSON.parse(text) as unknown; } catch { body = text; }
        resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | undefined, body });
      });
    });
    ws.on("open", () => { ws.close(); resolve("open"); });
    ws.on("error", () => {});
  });
}

describe("a held hub refuses the cockpit's writes", () => {
  it("answers 503 unavailable with Retry-After 1 and changes nothing", async () => {
    const s = await start();
    const before = (await readCockpit(s.hub, "/api/cockpit/comments?kind=brief", s.cookie)).body;
    await s.hold();
    const writes: [string, unknown, Record<string, string>][] = [
      ["/api/cockpit/actions", command, { "idempotency-key": KEY }],
      ["/api/cockpit/uploads", { name: "a.txt", type: "text/plain", data: "aGk=" }, {}],
      ["/api/cockpit/auth/token", { code: "x", codeVerifier: "y".repeat(43), deviceName: "North Annex Mac" }, {}],
      ["/api/cockpit/auth/link", { deviceName: "North Annex Mac" }, {}],
      ["/api/cockpit/auth/link/link-1/collect", { secret: "s".repeat(32) }, {}],
    ];
    for (const [path, body, headers] of writes) {
      const res = await fetch(s.hub.base + path, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie: `__Host-morndo=${s.cookie}`, ...headers }, body: JSON.stringify(body) });
      const json: unknown = await res.json();
      expect(res.status, path).toBe(503);
      expect(res.headers.get("retry-after"), path).toBe("1");
      expectApiError(503, json);
      expect(json, path).toMatchObject({ code: "unavailable", title: "Unavailable" });
    }
    expect((await readCockpit(s.hub, "/api/cockpit/comments?kind=brief", s.cookie)).body, "nothing changed").toEqual(before);
  });

  it("lets reads, the feed, a revocation, the Mac's step-up and its sign-out go on", async () => {
    const s = await start();
    await s.hold();
    expect((await readCockpit(s.hub, "/api/cockpit/workspace", s.cookie)).status).toBe(200);
    expect((await readCockpit(s.hub, "/api/cockpit/comments?kind=brief", s.cookie)).status).toBe(200);
    expect(await refusedUpgrade(s.hub, s.cookie, "/api/cockpit/feed?after=0")).toBe("open");
    for (const path of ["/api/cockpit/auth/step-up", "/api/cockpit/auth/sign-out"]) {
      const res = await post(s.hub, s.cookie, path, { state: "state-north-annex" });
      expect(res.status, `${path} is not held`).not.toBe(503);
    }
  });

  it("takes the session relay's upgrade while held, and answers on it (the write frames' -32053 is in session-relay-hold.test.ts)", async () => {
    const s = await start();
    await s.hold();
    const wsUrl = s.hub.base.replace(/^http/, "ws") + "/api/cockpit/sessions";
    const socket = new WebSocket(wsUrl, { headers: { cookie: `__Host-morndo=${s.cookie}`, origin: ORIGIN } });
    const frames: Record<string, unknown>[] = [];
    socket.on("message", data => { const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data; frames.push(JSON.parse(bytes.toString("utf8")) as Record<string, unknown>); });
    await new Promise<void>((resolve, reject) => { socket.on("open", () => resolve()); socket.on("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`))); socket.on("error", reject); });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } }));
    await expect.poll(() => frames.find(f => f.id === 1)).toBeTruthy();
    // This hub has no session host, so the relay answers its own way; the point is that the socket opened and answered.
    expect(frames.find(f => f.id === 1)).toMatchObject({ jsonrpc: "2.0" });
    socket.close();
  });

  it("runs the same key once after the hold ends", async () => {
    const s = await start();
    await s.hold();
    expect((await post(s.hub, s.cookie, "/api/cockpit/actions", command, { "idempotency-key": KEY })).status).toBe(503);
    await s.release();
    const first = await post(s.hub, s.cookie, "/api/cockpit/actions", command, { "idempotency-key": KEY });
    expect(first.status).toBe(200);
    expect(await post(s.hub, s.cookie, "/api/cockpit/actions", command, { "idempotency-key": KEY })).toEqual(first);
    const list = (await readCockpit(s.hub, "/api/cockpit/comments?kind=brief", s.cookie)).body as { items: unknown[] };
    expect(list.items).toHaveLength(1);
  });
});

describe("a cockpit write is counted in flight while it runs", () => {
  it("shows a slow command to the updater's drain until it ends", async () => {
    const s = await start();
    const flights = async () => ((await readCockpit(s.hub, "/api/health", s.cookie)).body as { inFlight?: { kind: string; id: string }[] }).inFlight ?? [];
    expect((await flights()).filter(entry => entry.id.includes("/api/cockpit/actions"))).toEqual([]);
    const body = JSON.stringify(command);
    const url = new URL(s.hub.base);
    const answered = new Promise<number>((resolve, reject) => {
      const req = request({
        host: url.hostname, port: url.port, method: "POST", path: "/api/cockpit/actions",
        headers: { origin: ORIGIN, "content-type": "application/json", "content-length": Buffer.byteLength(body), "idempotency-key": "hold-key-0001", cookie: `__Host-morndo=${s.cookie}` },
      }, res => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.write(body.slice(0, 20));
      setTimeout(() => req.end(body.slice(20)), 1200);
    });
    await expect.poll(async () => (await flights()).filter(entry => entry.id.includes("/api/cockpit/actions")).length, { timeout: 1000 }).toBe(1);
    expect(await answered).toBe(200);
    expect((await flights()).filter(entry => entry.id.includes("/api/cockpit/actions"))).toEqual([]);
  });
});

// S3: the pipeline's own hold tests, on a hub with a session host (a command that acts on a node is what an update must not
// cut in half).
const SESSION = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const FILE = { type: "lane.file", text: "Check the north annex logs." };

async function startWithFleet() {
  fleet = fakeSessionFleet({ sessions: [{ sessionId: SESSION, title: "Reviewer" }] });
  const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 1000);
  const started = await startInProcessHub({ observation, fleetSocket: "/sample/fleet.sock", officeName: "North Annex" });
  hub = started;
  const cookie = await signedCookie(started);
  const file = join(started.dir, "hold.json");
  const health = async () => (await readCockpit(started, "/api/health", cookie)).body as { held?: boolean; inFlight?: { kind: string; id: string }[] };
  return {
    hub: started, fleet, cookie, health,
    async hold() {
      writeFileSync(file, JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
      await expect.poll(async () => (await health()).held, { timeout: 4000 }).toBe(true);
    },
    async release() {
      rmSync(file);
      await expect.poll(async () => (await health()).held, { timeout: 4000 }).toBe(false);
    },
  };
}

describe("the command pipeline while the hub updates", () => {
  it("a held hub answers a command 503 unavailable with Retry-After 1, and runs nothing", async () => {
    const s = await startWithFleet();
    await s.hold();
    const res = await fetch(s.hub.base + "/api/cockpit/actions", {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie: `__Host-morndo=${s.cookie}`, "idempotency-key": "hold-lane-1" }, body: JSON.stringify(FILE),
    });
    const json: unknown = await res.json();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expectApiError(503, json);
    expect(json).toMatchObject({ code: "unavailable" });
    expect(s.fleet.calls, "no fleet call").toEqual([]);
    expect(rowsIn(s.hub, "cockpit_commands"), "no stored row").toBe(0);
  });

  it("the same key after the hold runs once", async () => {
    const s = await startWithFleet();
    await s.hold();
    expect((await post(s.hub, s.cookie, "/api/cockpit/actions", FILE, { "idempotency-key": "hold-lane-2" })).status).toBe(503);
    await s.release();
    const first = await post(s.hub, s.cookie, "/api/cockpit/actions", FILE, { "idempotency-key": "hold-lane-2" });
    expectContract<CommandResult>("CommandResult", first.status, first.body);
    expect(await post(s.hub, s.cookie, "/api/cockpit/actions", FILE, { "idempotency-key": "hold-lane-2" })).toEqual(first);
    expect(s.fleet.creates(), "one session.create").toHaveLength(1);
  });

  it("a command that began before the hold finishes and is counted in flight", async () => {
    const s = await startWithFleet();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    s.fleet.onCreate(async call => { await gate; return { ok: true, result: { sessionId: SESSION.replace(/^3/, "4"), laneId: `${s.fleet.node}.session.${SESSION.replace(/^3/, "4")}`, key: call.key } }; });
    const answered = post(s.hub, s.cookie, "/api/cockpit/actions", FILE, { "idempotency-key": "hold-lane-3" });
    await expect.poll(() => s.fleet.creates().length, { timeout: 4000 }).toBe(1);
    expect((await s.health()).inFlight?.filter(entry => entry.kind === "cockpit"), "counted while it runs").toHaveLength(1);
    await s.hold();
    expect((await s.health()).inFlight?.filter(entry => entry.kind === "cockpit"), "and still, once the hold has begun").toHaveLength(1);
    release();
    const done = await answered;
    expectContract<CommandResult>("CommandResult", done.status, done.body);
    expect((await s.health()).inFlight?.filter(entry => entry.kind === "cockpit"), "none after").toEqual([]);
  });

  it("reads, step-up and sign-out stay open while held", async () => {
    const s = await startWithFleet();
    await s.hold();
    for (const path of ["/api/cockpit/workspace", "/api/cockpit/sidebar", "/api/cockpit/brief", "/api/cockpit/comments?kind=brief"]) {
      expect((await readCockpit(s.hub, path, s.cookie)).status, path).toBe(200);
    }
    for (const path of ["/api/cockpit/auth/step-up", "/api/cockpit/auth/sign-out"]) {
      const res = await post(s.hub, s.cookie, path, { state: "state-north-annex" });
      expect(res.status, `${path} is not held`).not.toBe(503);
    }
  });

  it("a relay write while held is -32053 with data.code unavailable; a subscribe still works", async () => {
    const s = await startWithFleet();
    await s.hold();
    const socket = new WebSocket(s.hub.base.replace(/^http/, "ws") + "/api/cockpit/sessions", { headers: { cookie: `__Host-morndo=${s.cookie}`, origin: ORIGIN } });
    const frames: Record<string, unknown>[] = [];
    socket.on("message", data => { const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data; frames.push(JSON.parse(bytes.toString("utf8")) as Record<string, unknown>); });
    await new Promise<void>((resolve, reject) => { socket.on("open", () => resolve()); socket.on("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`))); socket.on("error", reject); });
    const call = (id: number, method: string, params: Record<string, unknown>) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    call(1, "initialize", { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } });
    await expect.poll(() => frames.find(f => f.id === 1)?.result, { timeout: 4000 }).toBeTruthy();
    call(2, "session.send", { sessionId: SESSION, text: "Draft the note" });
    await expect.poll(() => frames.find(f => f.id === 2), { timeout: 4000 }).toBeTruthy();
    expect(frames.find(f => f.id === 2)?.error).toMatchObject({ code: -32053, data: { code: "unavailable" } });
    expect(s.fleet.calls.filter(c => c.op === "session.send"), "nothing reached the host").toEqual([]);
    call(3, "session.subscribe", { sessionId: SESSION });
    await expect.poll(() => s.fleet.streams.length, { timeout: 4000 }).toBeGreaterThan(0);
    s.fleet.streams.at(-1)?.onSnapshot({ session: { sessionId: SESSION, lastSeq: 1, state: "idle" }, items: [], pendingActions: [] });
    await expect.poll(() => frames.find(f => f.id === 3), { timeout: 4000 }).toBeTruthy();
    expect(frames.find(f => f.id === 3)).toMatchObject({ result: { mode: "snapshot" } });
    socket.close();
  });

  it("comment commands while held are 503 unavailable, no longer internal", async () => {
    const s = await startWithFleet();
    await s.hold();
    const res = await post(s.hub, s.cookie, "/api/cockpit/actions", command, { "idempotency-key": "hold-comment-1" });
    expect(res.status).toBe(503);
    expectApiError(503, res.body);
    expect(res.body).toMatchObject({ code: "unavailable", title: "Unavailable" });
    expect((res.body as { code: string }).code).not.toBe("internal");
  });
});
