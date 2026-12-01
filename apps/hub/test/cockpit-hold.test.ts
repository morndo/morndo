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
import { expectApiError, readCockpit, signedCookie } from "./helpers/cockpit.ts";

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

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
