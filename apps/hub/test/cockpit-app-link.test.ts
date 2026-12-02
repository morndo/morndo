// The Mac signs in by a link request (S8b, H23 as amended by H51). POST /api/cockpit/auth/link starts a request with a
// code and the address the QR carries (the Mac appends `&k=` to its fragment). A device of the person that is signed in
// approves it on the web's /api/link/{id}/approve with the code and a passkey from the last 5 minutes, sending the hub
// identity it pinned and an HMAC of that under the QR's key. The Mac asks with its secret: it is answered an AppToken
// once, with that identity, and then `collected`. The Mac that results belongs to the approving person, keeps the
// credential that approved it, and needs a fresh passkey for its first command (AC12). Synthetic data only.
import { createHmac, randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import { LINK_TTL_MS, MAX_ACTIVE_ENDPOINTS } from "@morndo/domain";
import { LIMITS } from "../src/adapters/http.ts";
import { DEVICE, cockpit, deviceList, devices, fileCommand, problemCode, phoneEndpoint, stringField } from "./helpers/app-auth.ts";
import { PERSON, makeFixtureMember } from "./helpers/people.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

let now = Date.UTC(2026, 10, 2, 12);
async function hub(o: { limits?: typeof LIMITS; requireProxyIdentity?: boolean; principalLogin?: string; heartbeatMs?: number } = {}): Promise<InProcessHub> {
  now = Date.UTC(2026, 10, 2, 12);
  const started = await startInProcessHub({ officeName: "North Annex", now: () => now, ...o });
  close = () => started.close();
  return started;
}

const FP = "ab".repeat(32);
const as = (cookie: string) => ({ cookie: `__Host-morndo=${cookie}` });
const proofFor = (key: Buffer, fingerprint: string) => createHmac("sha256", key).update(fingerprint).digest("base64url");

function start(h: InProcessHub, body: unknown = { deviceName: DEVICE, installId: "install-north-annex" }, headers = {}) {
  return cockpit(h, "/api/cockpit/auth/link", headers, "POST", body);
}
function collect(h: InProcessHub, id: string, secret: string) {
  return cockpit(h, `/api/cockpit/auth/link/${id}/collect`, {}, "POST", { secret });
}
async function appToken(h: InProcessHub, link: { id: string; secret: string }) {
  const got = await collect(h, link.id, link.secret);
  expect((got.json as { state: string }).state, "collect issues a token").toBe("approved");
  return (got.json as { token: { token: string; endpointId: string } }).token;
}
function appRead(h: InProcessHub, token: string) {
  return cockpit(h, "/api/cockpit/sidebar", { authorization: `Bearer ${token}` });
}
async function begun(h: InProcessHub, body?: unknown) {
  const got = await start(h, body);
  expect(got.status, got.text).toBe(200);
  const id = stringField(got.json, "linkId") ?? "";
  return { id, secret: stringField(got.json, "secret") ?? "", code: stringField(got.json, "code") ?? "", json: got.json };
}
/** What the approving device sends: the pin it holds and the HMAC the QR's key makes of it. */
function approve(h: InProcessHub, cookie: string, id: string, code: string, key: Buffer = randomBytes(16), fingerprint = FP) {
  return h.post(`/api/link/${id}/approve`, { fingerprint, proof: proofFor(key, fingerprint), code }, as(cookie));
}

describe("the Mac asks to be signed in by a link", () => {
  it("only the Mac's secret can cancel its request and free a place for a web device", async () => {
    const started = await hub({ limits: { ...LIMITS, linkRequests: { capacity: 10, refillPerSecond: 1 / 3600 } } });
    const link = await begun(started);
    await begun(started);
    await begun(started);
    const cancel = (id: string, secret: string) => cockpit(started, `/api/cockpit/auth/link/${id}/cancel`, {}, "POST", { secret });
    const web = () => started.post("/api/link", {});
    expect((await web()).status).toBe(409);
    expect((await cancel(link.id, "wrong-secret")).status).toBe(404);
    expect((await web()).status).toBe(409);
    expect((await cancel(link.id, link.secret)).status, "the Mac sends neither a cookie, a bearer nor an Origin").toBe(200);
    expect((await cancel(link.id, link.secret)).status).toBe(200);
    expect((await collect(started, link.id, link.secret)).json).toEqual({ state: "cancelled", token: null });
    const request = await web();
    expect(request.status, "a web device can take the freed place immediately").toBe(200);
    const body = await request.json() as { requestId: string; secret: string };
    expect((await cancel(body.requestId, body.secret)).status, "the cockpit route only cancels Mac requests").toBe(404);
  });

  it("keys the start limit by address when the proxy identity check is disabled", async () => {
    const started = await hub({ limits: { ...LIMITS, linkRequests: { capacity: 1, refillPerSecond: 1 / 3600 } } });
    const first = await start(started, undefined, { "tailscale-user-login": "first@example.test" });
    const second = await start(started, undefined, { "tailscale-user-login": "second@example.test" });
    expect([first.status, second.status, problemCode(second.json)]).toEqual([200, 429, "rateLimited"]);
    const id = stringField(first.json, "linkId") ?? "";
    expect(started.access.linkDetails(id)?.requester.login).toBeNull();
  });

  it("uses the proxy-checked login and rejects a different one when the proxy identity check is enabled", async () => {
    const login = "verified@example.test";
    const started = await hub({ requireProxyIdentity: true, principalLogin: login });
    const denied = await start(started, undefined, { "tailscale-user-login": "other@example.test" });
    expect(denied.status).toBe(403);
    const first = await start(started, undefined, { "tailscale-user-login": login });
    expect(first.status).toBe(200);
    expect(started.access.linkDetails(stringField(first.json, "linkId") ?? "")?.requester.login).toBe(login);
  });

  it("returns 404 when a member views, approves or denies a web device's request", async () => {
    const started = await hub();
    const member = await makeFixtureMember(started, "active");
    const web = await started.post("/api/link", {});
    expect(web.status).toBe(200);
    const { requestId, code } = await web.json() as { requestId: string; code: string };
    const details = await fetch(`${started.base}/api/link/${requestId}/details`, { headers: as(member.cookie) });
    const approved = await approve(started, member.cookie, requestId, code);
    const denied = await started.post(`/api/link/${requestId}/deny`, {}, as(member.cookie));
    expect([details.status, approved.status, denied.status]).toEqual([404, 404, 404]);
    expect(started.access.linkDetails(requestId)?.state).toBe("open");
  });

  it("leaves the old install and device list intact when a Mac refuses the vouched fingerprint", async () => {
    const started = await hub({ heartbeatMs: 50 });
    const member = await makeFixtureMember(started, "active");
    const old = await begun(started);
    const identity = await cockpit(started, `/api/cockpit/identity?nonce=${randomBytes(32).toString("base64url")}`);
    const fingerprint = stringField(identity.json, "fingerprint") ?? "";
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect((await approve(started, member.cookie, old.id, old.code, randomBytes(16), fingerprint)).status).toBe(200);
    const previous = await appToken(started, old);
    expect((await appRead(started, previous.token)).status).toBe(200);
    const before = deviceList((await devices(started, member.cookie)).json).map(device => device.id);

    const replacement = await begun(started);
    const key = randomBytes(16);
    expect((await approve(started, member.cookie, replacement.id, replacement.code, key, FP)).status).toBe(200);
    const refused = await collect(started, replacement.id, replacement.secret);
    const { token, identity: vouch } = refused.json as { token: { token: string; endpointId: string }; identity: { fingerprint: string; proof: string } };
    expect(vouch).toEqual({ fingerprint: FP, proof: proofFor(key, FP) });
    expect(vouch.fingerprint).not.toBe(fingerprint);
    expect({
      devices: deviceList((await devices(started, member.cookie)).json).map(device => device.id),
      old: (await appRead(started, previous.token)).status,
      seats: started.store.activeEndpointCount(PERSON.id),
      orphan: started.store.endpoint(token.endpointId)?.id ?? null,
    }).toEqual({ devices: before, old: 200, seats: before.length, orphan: null });

    now += 60_001;
    expect((await appRead(started, token.token)).status, "a lost or refused collect token has expired").toBe(401);
    await expect.poll(() => started.store.db.prepare("SELECT endpoint_id FROM app_link_collections WHERE link_id = ?")
      .get(replacement.id)).toEqual({ endpoint_id: null });
    expect((await appRead(started, previous.token)).status).toBe(200);
    expect((await collect(started, replacement.id, replacement.secret)).json).toEqual({ state: "collected", token: null });
  });

  it("enforces six devices at approval and on the first bearer use, including a same-install replacement", async () => {
    const started = await hub();
    const phone = await started.cookie();
    for (let i = 0; i < MAX_ACTIVE_ENDPOINTS - 2; i++) {
      now += 60_000;
      await started.cookie();
    }
    const last = await begun(started, { deviceName: DEVICE, installId: "install-last" });
    const competing = await begun(started, { deviceName: DEVICE, installId: "install-competing" });
    expect((await approve(started, phone, last.id, last.code)).status).toBe(200);
    expect((await approve(started, phone, competing.id, competing.code)).status).toBe(200);
    const a = await appToken(started, last);
    const b = await appToken(started, competing);
    expect([a.token && "issued", b.token && "issued"], "both collections may be pending for the same seat").toEqual(["issued", "issued"]);
    expect(started.store.activeEndpointCount()).toBe(MAX_ACTIVE_ENDPOINTS - 1);
    expect((await appRead(started, a.token)).status).toBe(200);
    expect((await appRead(started, b.token)).status).toBe(401);
    expect(started.store.activeEndpointCount()).toBe(MAX_ACTIVE_ENDPOINTS);
    const extra = await begun(started);
    const denied = await approve(started, phone, extra.id, extra.code);
    expect([denied.status, await denied.json()]).toEqual([409, { error: "too_many_endpoints" }]);
    const replacing = await begun(started, { deviceName: DEVICE, installId: "install-last" });
    expect((await approve(started, phone, replacing.id, replacing.code)).status).toBe(200);
    const c = await appToken(started, replacing);
    expect((await appRead(started, a.token)).status).toBe(200);
    expect((await appRead(started, c.token)).status).toBe(200);
    expect((await appRead(started, a.token)).status).toBe(401);
    expect(started.store.activeEndpointCount()).toBe(MAX_ACTIVE_ENDPOINTS);
  });

  it("starts a request with a code and a QR address, and is limited per caller", async () => {
    const started = await hub({ limits: { ...LIMITS, linkRequests: { capacity: 3, refillPerSecond: 1 / 3600 } } });
    const first = await start(started);
    const body = first.json as { linkId: string; secret: string; code: string; url: string; expiresAt: string };
    expect({
      status: first.status,
      contract: validate("AppLink", first.json).ok,
      code: /^[0-9]{6}$/.test(body.code),
      url: body.url,
      expiresAt: body.expiresAt,
      secret: body.secret.length > 20,
    }).toEqual({
      status: 200, contract: true, code: true, url: `${ORIGIN}/link#r=${body.linkId}`,
      expiresAt: new Date(now + LINK_TTL_MS).toISOString(), secret: true,
    });
    expect((await start(started, { installId: "x" })).status, "a request without a name").toBe(400);
    const second = await start(started);
    const third = await start(started);
    expect([second.status, third.status, problemCode(third.json)]).toEqual([200, 429, "rateLimited"]);
  });

  it("is approved by a signed-in device with the code and a recent passkey, and the collect answers an AppToken once, then collected", async () => {
    const started = await hub();
    const phone = await started.cookie();
    const key = randomBytes(16);
    const link = await begun(started);
    const waiting = await collect(started, link.id, link.secret);
    const approved = await approve(started, phone, link.id, link.code, key);
    const got = await collect(started, link.id, link.secret);
    const again = await collect(started, link.id, link.secret);
    const token = (got.json as { token?: { token: string; endpointId: string; policy: unknown } | null }).token;
    expect({
      waiting: [waiting.status, (waiting.json as { state: string }).state, (waiting.json as { token: unknown }).token, "identity" in (waiting.json as object)],
      approved: approved.status,
      state: (got.json as { state: string }).state,
      contract: validate("AppLinkState", got.json).ok,
      tokenBytes: token ? Buffer.from(token.token, "base64url").length : 0,
      policy: token?.policy,
      identity: (got.json as { identity?: unknown }).identity,
      again: [again.status, (again.json as { state: string }).state, (again.json as { token: unknown }).token, "identity" in (again.json as object)],
    }, "collect carries the token and the identity once, as the approval sent them").toEqual({
      waiting: [200, "waiting", null, false],
      approved: 200,
      state: "approved",
      contract: true,
      tokenBytes: 32,
      policy: started.access.policy(),
      identity: { fingerprint: FP, proof: proofFor(key, FP) },
      again: [200, "collected", null, false],
    });
    const read = await cockpit(started, "/api/cockpit/sidebar", { authorization: `Bearer ${token?.token ?? "missing"}` });
    expect(read.status, "the token signs the Mac in").toBe(200);
    const kind = deviceList((await devices(started, phone)).json).find(device => device.id === token?.endpointId);
    expect({ name: kind?.name, kind: kind?.kind }).toEqual({ name: DEVICE, kind: "app" });
    // The approval needs a passkey check from the last 5 minutes.
    const second = await begun(started);
    now += 5 * 60_000 + 1;
    const late = await approve(started, phone, second.id, second.code);
    expect([late.status, await late.json()]).toEqual([403, { error: "step_up" }]);
  });

  it("makes an app endpoint of the approving person, with the approving credential, and its first command needs a fresh passkey", async () => {
    const started = await hub();
    const member = await makeFixtureMember(started, "active");
    const link = await begun(started);
    const approved = await approve(started, member.cookie, link.id, link.code);
    const got = await collect(started, link.id, link.secret);
    const token = (got.json as { token: { token: string; endpointId: string } }).token;
    const command = await fileCommand(started, { authorization: `Bearer ${token.token}` });
    const endpoint = started.store.endpoint(token.endpointId);
    expect({
      approved: approved.status,
      kind: endpoint?.kind,
      person: endpoint?.personId,
      credential: endpoint?.credential.id === member.endpoint.credential.id,
      command: [command.status, problemCode(command.json)],
    }).toEqual({ approved: 200, kind: "app", person: PERSON.id, credential: true, command: [403, "step_up_required"] });
    const owner = phoneEndpoint(started, await started.cookie());
    const second = await begun(started);
    await approve(started, await started.cookie(), second.id, second.code);
    const other = await appToken(started, second);
    expect((await appRead(started, other.token)).status).toBe(200);
    expect(started.store.endpoint(other.endpointId)?.personId, "the owner's Mac is the owner's").toBe(owner?.personId);
  });

  it("ends the request on a wrong code, knows no wrong secret, expires an old one, and answers 503 unavailable while held", async () => {
    const started = await hub();
    const phone = await started.cookie();
    const wrong = await begun(started);
    const mistyped = await approve(started, phone, wrong.id, wrong.code === "000000" ? "000001" : "000000");
    const ended = await collect(started, wrong.id, wrong.secret);
    const retry = await approve(started, phone, wrong.id, wrong.code);
    const live = await begun(started);
    const bad = await collect(started, live.id, "not-the-secret");
    const unknown = await collect(started, "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", live.secret);
    const old = await begun(started);
    now += LINK_TTL_MS + 1;
    const lapsed = await collect(started, old.id, old.secret);
    const lateApproval = await approve(started, phone, old.id, old.code);
    expect({
      mistyped: [mistyped.status, await mistyped.json()],
      ended: [ended.status, (ended.json as { state: string }).state, (ended.json as { token: unknown }).token, "identity" in (ended.json as object)],
      retry: retry.status,
      wrongSecret: [bad.status, problemCode(bad.json)],
      unknown: [unknown.status, problemCode(unknown.json)],
      expired: [lapsed.status, (lapsed.json as { state: string }).state, (lapsed.json as { token: unknown }).token],
      lateApproval: lateApproval.status,
    }).toEqual({
      mistyped: [409, { error: "wrong_code" }],
      ended: [200, "denied", null, false],
      retry: 409,
      wrongSecret: [404, "notFound"],
      unknown: [404, "notFound"],
      expired: [200, "expired", null],
      lateApproval: 409,
    });

    const file = join(started.dir, "hold.json");
    const before = await begun(started);
    writeFileSync(file, JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
    try {
      await expect.poll(async () => {
        const health = await fetch(`${started.base}/api/health`, { headers: as(phone) });
        return ((await health.json()) as { held?: boolean }).held;
      }, { timeout: 4000 }).toBe(true);
      const starting = await start(started);
      const collecting = await collect(started, before.id, before.secret);
      const held = await fetch(`${started.base}/api/cockpit/auth/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceName: DEVICE }) });
      expect({
        start: [starting.status, problemCode(starting.json)],
        collect: [collecting.status, problemCode(collecting.json)],
        retryAfter: held.headers.get("retry-after"),
      }).toEqual({ start: [503, "unavailable"], collect: [503, "unavailable"], retryAfter: "1" });
      const cancelled = await cockpit(started, `/api/cockpit/auth/link/${before.id}/cancel`, {}, "POST", { secret: before.secret });
      expect(cancelled.json).toEqual({ state: "cancelled", token: null });
    } finally {
      rmSync(file);
    }
  });

  it("replaces the Mac of the same install id, as the sheet does", async () => {
    const started = await hub();
    const phone = await started.cookie();
    const signed: { id: string; token: string }[] = [];
    for (const name of ["North Annex Mac", "North Annex Mac again"]) {
      const link = await begun(started, { deviceName: name, installId: "install-north-annex" });
      expect((await approve(started, phone, link.id, link.code)).status).toBe(200);
      const got = (await collect(started, link.id, link.secret)).json as { token: { token: string; endpointId: string } };
      signed.push({ id: got.token.endpointId, token: got.token.token });
      expect((await appRead(started, got.token.token)).status).toBe(200);
    }
    const [first, second] = signed;
    const apps = started.store.appsByInstall("install-north-annex");
    const old = await cockpit(started, "/api/cockpit/sidebar", { authorization: `Bearer ${first?.token ?? "missing"}` });
    const current = await cockpit(started, "/api/cockpit/sidebar", { authorization: `Bearer ${second?.token ?? "missing"}` });
    expect({ apps: apps.map(device => device.name), old: old.status, current: current.status }).toEqual({
      apps: ["North Annex Mac again"], old: 401, current: 200,
    });
  });
});
