// The stand-in's opt-in auth mode, for the Mac app's sign-in UI tests (sign-in part B, item 6). Off by default. In auth
// mode a known test code becomes a token through the same exchange as the hub's (the PKCE verifier checked), the bearer
// is required on /api/cockpit/* and on both sockets, and test controls revoke the session (401, and 4401 on its sockets)
// and ask for a step-up on the next command, which the step-up page lets through. Since S8 (H50, H53) the Mac registers
// its sheet first and the pair page takes only the flow; the stand-in proves a test identity, changes it on request,
// and counts every request that carried a bearer.
import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { validate } from "@morndo/cockpit-api";
import { start } from "../src/main.ts";

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.close())); });

const VERIFIER = "fixture-verifier-0123456789-abcdefghijklmnopqrstuv";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

async function standin(auth: boolean): Promise<string> {
  const server = await start("gtm", 0, undefined, undefined, auth ? { auth: true } : undefined);
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

type Answer = { status: number; json: unknown; location: string | null; text: string };

async function call(url: string, init: RequestInit = {}): Promise<Answer> {
  const res = await fetch(url, { redirect: "manual", ...init });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) as unknown : null; } catch { json = null; }
  return { status: res.status, json, location: res.headers.get("location"), text };
}

function code(json: unknown): string | null {
  return typeof json === "object" && json !== null && "code" in json ? String((json as { code: unknown }).code) : null;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** The Mac's registration of its sheet, as the core posts it: no token, no Origin. */
function register(base: string, state: string, challenge = CHALLENGE, method = "S256", headers: Record<string, string> = {}): Promise<Answer> {
  return call(`${base}/api/cockpit/auth/sheet`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ codeChallenge: challenge, codeChallengeMethod: method, state, deviceName: "Fixture Mac", installId: "fixture-install-1" }),
  });
}

function urlOf(answer: Answer): string | null {
  return typeof answer.json === "object" && answer.json !== null && "url" in answer.json ? String((answer.json as { url: unknown }).url) : null;
}

/** The sheet's step: the Mac registers, then the pair page at the registered address answers the callback the app's
 * session would catch. */
async function pair(base: string, state: string, challenge = CHALLENGE): Promise<{ status: number; code: string | null; state: string | null; scheme: string | null }> {
  const page = await call(urlOf(await register(base, state, challenge)) ?? `${base}/pair/app`);
  const callback = page.location ? new URL(page.location) : null;
  return { status: page.status, code: callback?.searchParams.get("code") ?? null, state: callback?.searchParams.get("state") ?? null, scheme: callback ? `${callback.protocol}//${callback.host}` : null };
}

function exchange(base: string, body: Record<string, unknown>): Promise<Answer> {
  return call(`${base}/api/cockpit/auth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function signIn(base: string): Promise<string> {
  const sheet = await pair(base, "fixture-state-1");
  const got = await exchange(base, { code: sheet.code, codeVerifier: VERIFIER, deviceName: "Fixture Mac", installId: "fixture-install-1" });
  const token = typeof got.json === "object" && got.json !== null && "token" in got.json ? String((got.json as { token: unknown }).token) : "";
  if (got.status !== 200 || !token) throw new Error(`the test sign-in failed: ${got.status}`);
  return token;
}

/** Opens a socket and reports how it ended: its upgrade refusal, or its close code. */
function socket(base: string, path: string, headers: Record<string, string> = {}): Promise<{ open: boolean; status: number; ws: WebSocket | null }> {
  return new Promise(resolve => {
    const ws = new WebSocket(base.replace("http", "ws") + path, { headers });
    const timer = setTimeout(() => { ws.terminate(); resolve({ open: false, status: 0, ws: null }); }, 2000);
    ws.on("open", () => { clearTimeout(timer); resolve({ open: true, status: 101, ws }); });
    ws.on("unexpected-response", (_req, res) => { clearTimeout(timer); resolve({ open: false, status: res.statusCode ?? 0, ws: null }); });
    ws.on("error", () => {});
  });
}

function closed(ws: WebSocket | null): Promise<number> {
  if (!ws) return Promise.resolve(0);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(0), 2000);
    ws.on("close", closeCode => { clearTimeout(timer); resolve(closeCode); });
  });
}

describe("the stand-in's auth mode", () => {
  it("is off by default: nothing asks for a bearer, and the auth routes and controls are not served", async () => {
    const base = await standin(false);
    const brief = await call(`${base}/api/cockpit/brief`);
    const feed = await socket(base, "/api/cockpit/feed");
    const token = await exchange(base, { code: "standin-test-code", codeVerifier: VERIFIER, deviceName: "Fixture Mac" });
    const sheet = await register(base, "fixture-state-1");
    const identity = await call(`${base}/api/cockpit/identity?nonce=${randomBytes(32).toString("base64url")}`);
    const page = await call(`${base}/pair/app?flow=fixture-flow`);
    const control = await call(`${base}/__auth/revoke`, { method: "POST" });
    feed.ws?.close();
    expect({ brief: brief.status, feed: feed.open, token: token.status, sheet: sheet.status, identity: identity.status, page: page.status, control: control.status }, "the default stand-in is unchanged").toEqual({
      brief: 200, feed: true, token: 404, sheet: 404, identity: 404, page: 404, control: 404,
    });
  });

  it("asks for the bearer on reads, commands and both sockets", async () => {
    const base = await standin(true);
    const read = await call(`${base}/api/cockpit/brief`);
    const wrong = await call(`${base}/api/cockpit/brief`, { headers: bearer("fixture-not-a-token") });
    const command = await call(`${base}/api/cockpit/actions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "fixture-key-0" }, body: JSON.stringify({ type: "prefs.set", chatMode: "sidebar" }) });
    const feed = await socket(base, "/api/cockpit/feed");
    const relay = await socket(base, "/api/cockpit/sessions");
    expect({
      read: [read.status, code(read.json), validate("ApiError", read.json).ok],
      wrong: [wrong.status, code(wrong.json)],
      command: [command.status, code(command.json)],
      feed: feed.status,
      relay: relay.status,
    }, "every cockpit request needs the bearer").toEqual({
      read: [401, "unauthorized", true],
      wrong: [401, "unauthorized"],
      command: [401, "unauthorized"],
      feed: 401,
      relay: 401,
    });
  });

  it("signs in with the known test code through the exchange, the verifier checked, and the code spent once", async () => {
    const base = await standin(true);
    const sheet = await pair(base, "fixture-state-1");
    const mismatched = await exchange(base, { code: sheet.code, codeVerifier: `${VERIFIER}-other`, deviceName: "Fixture Mac" });
    const afterMismatch = await exchange(base, { code: sheet.code, codeVerifier: VERIFIER, deviceName: "Fixture Mac" });
    const again = await pair(base, "fixture-state-2");
    const got = await exchange(base, { code: again.code, codeVerifier: VERIFIER, deviceName: "Fixture Mac", installId: "fixture-install-1" });
    const spent = await exchange(base, { code: again.code, codeVerifier: VERIFIER, deviceName: "Fixture Mac" });
    const token = typeof got.json === "object" && got.json !== null && "token" in got.json ? String((got.json as { token: unknown }).token) : "";
    const read = await call(`${base}/api/cockpit/brief`, { headers: bearer(token) });
    const feed = await socket(base, "/api/cockpit/feed", bearer(token));
    feed.ws?.close();
    expect({
      sheet: [sheet.status, sheet.scheme, sheet.state, Boolean(sheet.code)],
      mismatched: [mismatched.status, code(mismatched.json)],
      afterMismatch: afterMismatch.status,
      got: [got.status, validate("AppToken", got.json).ok],
      spent: [spent.status, code(spent.json)],
      read: read.status,
      feed: feed.open,
    }, "the exchange checks the verifier and spends the code").toEqual({
      sheet: [302, "morndo://auth", "fixture-state-1", true],
      mismatched: [400, "badRequest"],
      afterMismatch: 400,
      got: [200, true],
      spent: [400, "badRequest"],
      read: 200,
      feed: true,
    });
  });

  it("refuses a registration without an S256 challenge or from a page, and a sign-in page given more than its flow", async () => {
    const base = await standin(true);
    const plain = await register(base, "s", CHALLENGE, "plain");
    const fromPage = await register(base, "s", CHALLENGE, "S256", { origin: base });
    const registered = urlOf(await register(base, "s")) ?? `${base}/pair/app?flow=missing`;
    const extra = await call(`${registered}&code_challenge=${CHALLENGE}`);
    const old = await call(`${base}/pair/app?${new URLSearchParams({ state: "s", code_challenge: CHALLENGE, code_challenge_method: "S256", device: "Fixture Mac" }).toString()}`);
    const opened = await call(registered);
    expect({
      plain: [plain.status, code(plain.json)], fromPage: [fromPage.status, code(fromPage.json)], extra: extra.status, old: old.status,
      location: extra.location ?? old.location, opened: [opened.status, opened.location ? new URL(opened.location).searchParams.get("state") : null],
    }, "only the Mac's own registration binds the sign-in, and the page reads only its flow").toEqual({
      plain: [400, "badRequest"], fromPage: [403, "forbidden"], extra: 400, old: 400, location: null, opened: [302, "s"],
    });
  });

  it("proves a test identity for a nonce, another after the identity change, and counts every request with a bearer", async () => {
    const base = await standin(true);
    const nonce = randomBytes(32);
    const prove = async () => (await call(`${base}/api/cockpit/identity?nonce=${nonce.toString("base64url")}`)).json as {
      publicKey: string; fingerprint: string; proof: string; statement: string; statementSignature: string;
    };
    const proves = (answer: Awaited<ReturnType<typeof prove>>) => {
      const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: answer.publicKey } });
      const statement = Buffer.from(answer.statement, "base64url");
      return validate("HubIdentityProof", answer).ok
        && verify(null, Buffer.concat([Buffer.from("morndo-hub-identity:"), nonce]), key, Buffer.from(answer.proof, "base64url"))
        && verify(null, Buffer.concat([Buffer.from("morndo-hub-tls-keys:"), statement]), key, Buffer.from(answer.statementSignature, "base64url"))
        && JSON.stringify(JSON.parse(statement.toString())) === JSON.stringify({ origin: base, version: 0, keys: [] });
    };
    const first = await prove();
    const changed = await call(`${base}/__auth/identity-change`, { method: "POST" });
    const second = await prove();
    const short = await call(`${base}/api/cockpit/identity?nonce=${randomBytes(15).toString("base64url")}`);
    const bearers = async () => ((await call(`${base}/__auth/log`)).json as { bearerRequests?: number }).bearerRequests;
    const before = await bearers();
    await call(`${base}/api/cockpit/brief`, { headers: bearer("fixture-not-a-token") });
    const feed = await socket(base, "/api/cockpit/feed", bearer("fixture-not-a-token"));
    const after = await bearers();
    expect({
      first: proves(first), changed: changed.status, second: proves(second), other: first.fingerprint !== second.fingerprint,
      short: short.status, counted: [before, after, feed.status],
    }, "the identity is the stand-in's own test key, and every bearer it sees is counted").toEqual({
      first: true, changed: 200, second: true, other: true, short: 400, counted: [0, 2, 401],
    });
  });

  it("revokes the session from its test control: 401 next, and its sockets close 4401", async () => {
    const base = await standin(true);
    const token = await signIn(base);
    const feed = await socket(base, "/api/cockpit/feed", bearer(token));
    const relay = await socket(base, "/api/cockpit/sessions", bearer(token));
    const feedClosed = closed(feed.ws);
    const relayClosed = closed(relay.ws);
    const revoked = await call(`${base}/__auth/revoke`, { method: "POST" });
    const next = await call(`${base}/api/cockpit/brief`, { headers: bearer(token) });
    expect({
      opened: [feed.open, relay.open],
      revoked: revoked.status,
      closes: [await feedClosed, await relayClosed],
      next: [next.status, code(next.json)],
    }, "a revoked session is signed out everywhere").toEqual({
      opened: [true, true],
      revoked: 200,
      closes: [4401, 4401],
      next: [401, "unauthorized"],
    });
  });

  it("asks for a step-up on the next command, and lets its retry with the same key through after the step-up page", async () => {
    const base = await standin(true);
    const token = await signIn(base);
    const command = { type: "prefs.set", chatMode: "sidebar" };
    const act = () => call(`${base}/api/cockpit/actions`, { method: "POST", headers: { ...bearer(token), "content-type": "application/json", "idempotency-key": "fixture-key-1" }, body: JSON.stringify(command) });
    await call(`${base}/__auth/step-up-next`, { method: "POST" });
    const refused = await act();
    const started = await call(`${base}/api/cockpit/auth/step-up`, { method: "POST", headers: { ...bearer(token), "content-type": "application/json" }, body: JSON.stringify({ state: "fixture-step-state" }) });
    const page = typeof started.json === "object" && started.json !== null && "url" in started.json ? String((started.json as { url: unknown }).url) : "";
    const stepped = await call(page);
    const callback = stepped.location ? new URL(stepped.location) : null;
    const retried = await act();
    const log = await call(`${base}/__auth/log`);
    expect({
      refused: [refused.status, code(refused.json), validate("ApiError", refused.json).ok],
      started: [started.status, validate("AppStepUp", started.json).ok, page.startsWith(`${base}/step-up/app?`)],
      callback: [stepped.status, callback ? `${callback.protocol}//${callback.host}` : null, callback?.searchParams.get("state") ?? null],
      retried: retried.status,
      commands: (log.json as { commands?: unknown } | null)?.commands ?? null,
    }, "the step-up lets the same command through once").toEqual({
      refused: [403, "step_up_required", true],
      started: [200, true, true],
      callback: [302, "morndo://step-up", "fixture-step-state"],
      retried: 200,
      commands: [{ key: "fixture-key-1", status: 403 }, { key: "fixture-key-1", status: 200 }],
    });
  });

  it("asks for a step-up on the relay's acting calls while the control is set, and not on reads", async () => {
    const base = await standin(true);
    const token = await signIn(base);
    const relay = await socket(base, "/api/cockpit/sessions", bearer(token));
    const answers: unknown[] = [];
    relay.ws?.on("message", data => { answers.push(JSON.parse(Buffer.isBuffer(data) ? data.toString() : "")); });
    const ask = (id: number, method: string) => relay.ws?.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: { sessionId: "fixture-session", cols: 80, rows: 24 } }));
    await call(`${base}/__auth/step-up-next`, { method: "POST" });
    ask(1, "session.resize");
    ask(2, "session.send");
    ask(3, "session.get");
    await new Promise(resolve => setTimeout(resolve, 300));
    relay.ws?.close();
    const byId = (id: number) => answers.find(a => (a as { id?: number }).id === id) as { error?: { code: number; data?: { code?: string } } } | undefined;
    expect({
      resize: [byId(1)?.error?.code, byId(1)?.error?.data?.code],
      send: [byId(2)?.error?.code, byId(2)?.error?.data?.code],
      readIsNotAStepUp: byId(3)?.error?.code !== -32052,
    }, "acting calls need the passkey, as the hub's relay asks").toEqual({
      resize: [-32052, "step_up_required"], send: [-32052, "step_up_required"], readIsNotAStepUp: true,
    });
  });

  it("signs out with the bearer: ok, its sockets close 4401, ok again, and the token is refused from then on", async () => {
    const base = await standin(true);
    const token = await signIn(base);
    const feed = await socket(base, "/api/cockpit/feed", bearer(token));
    const feedClosed = closed(feed.ws);
    const first = await call(`${base}/api/cockpit/auth/sign-out`, { method: "POST", headers: bearer(token) });
    const second = await call(`${base}/api/cockpit/auth/sign-out`, { method: "POST", headers: bearer(token) });
    const next = await call(`${base}/api/cockpit/brief`, { headers: bearer(token) });
    const log = await call(`${base}/__auth/log`);
    expect({
      first: [first.status, first.json, validate("AppSignOut", first.json).ok],
      second: [second.status, second.json],
      close: await feedClosed,
      next: next.status,
      signOuts: (log.json as { signOuts?: unknown } | null)?.signOuts ?? null,
      leaked: [first.text, second.text, log.text].some(text => text.includes(token)),
    }, "sign-out ends the session").toEqual({
      first: [200, { ok: true }, true],
      second: [200, { ok: true }],
      close: 4401,
      next: 401,
      signOuts: 2,
      leaked: false,
    });
  });

  // S8b: the link sign-in. The approving device (the test control) vouches for the stand-in's identity under the key the
  // Mac put in its QR's fragment; without that key it vouches for nothing.
  it("signs in by link request: the address carries the request, approval vouches for the identity under k, the token comes once", async () => {
    const base = await standin(true);
    const post = (path: string, body: unknown) => call(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const start = await post("/api/cockpit/auth/link", { deviceName: "Fixture Mac", installId: "fixture-install-1" });
    const link = start.json as { linkId: string; secret: string; url: string };
    const key = randomBytes(16).toString("base64url");
    const collect = () => post(`/api/cockpit/auth/link/${link.linkId}/collect`, { secret: link.secret });
    const waiting = await collect();
    const nonce = randomBytes(32).toString("base64url");
    const proved = (await call(`${base}/api/cockpit/identity?nonce=${nonce}`)).json as { fingerprint: string };
    const approve = await post("/__auth/link-approve", { k: key });
    const approved = await collect();
    const again = await collect();
    const body = approved.json as { token: { token: string } | null; identity?: { fingerprint: string; proof: string } };
    const unvouched = await post("/api/cockpit/auth/link", { deviceName: "Fixture Mac" });
    const other = unvouched.json as { linkId: string; secret: string };
    await post("/__auth/link-approve", {});
    const bare = await post(`/api/cockpit/auth/link/${other.linkId}/collect`, { secret: other.secret });
    expect({
      url: link.url, contract: [validate("AppLink", start.json).ok, validate("AppLinkState", approved.json).ok],
      waiting: waiting.json, approve: approve.status,
      identity: body.identity,
      works: (await call(`${base}/api/cockpit/brief`, { headers: bearer(body.token?.token ?? "") })).status,
      again: again.json,
      bare: (bare.json as { identity?: unknown }).identity ?? null,
    }, "the approval vouches under k").toEqual({
      url: `${base}/link#r=${link.linkId}`, contract: [true, true],
      waiting: { state: "waiting", token: null }, approve: 200,
      identity: { fingerprint: proved.fingerprint, proof: createHmac("sha256", Buffer.from(key, "base64url")).update(proved.fingerprint).digest("base64url") },
      works: 200,
      again: { state: "collected", token: null },
      bare: null,
    });
  });

  it("cancels a Mac link with its own secret, even while held", async () => {
    const base = await standin(true);
    const post = (path: string, body: unknown) => call(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const start = await post("/api/cockpit/auth/link", { deviceName: "Fixture Mac" });
    const link = start.json as { linkId: string; secret: string };
    const path = `/api/cockpit/auth/link/${link.linkId}`;
    expect((await post(`${path}/cancel`, { secret: "wrong-secret" })).status).toBe(404);
    await post("/__hold", {});
    expect((await post(`${path}/cancel`, { secret: link.secret })).json).toEqual({ state: "cancelled", token: null });
    await call(`${base}/__hold`, { method: "DELETE" });
    expect((await post(`${path}/collect`, { secret: link.secret })).json).toEqual({ state: "cancelled", token: null });
  });
});
