// The Mac signs in by a link request (S8b, H23 as amended by H51). POST /api/cockpit/auth/link starts a request with a
// code and the address the QR carries (the Mac appends `&k=` to its fragment). A device of the person that is signed in
// approves it on the web's /api/link/{id}/approve with the code and a passkey from the last 5 minutes, sending the hub
// identity it pinned and an HMAC of that under the QR's key. The Mac asks with its secret: it is answered an AppToken
// once, with that identity, and then `collected`. The Mac that results belongs to the approving person, keeps the
// credential that approved it, and needs a fresh passkey for its first command (AC12). Synthetic data only.
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import { LINK_TTL_MS } from "@morndo/domain";
import { LIMITS } from "../src/adapters/http.ts";
import { DEVICE, cockpit, deviceList, devices, fileCommand, problemCode, phoneEndpoint, stringField } from "./helpers/app-auth.ts";
import { PERSON, makeFixtureMember } from "./helpers/people.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

let now = Date.UTC(2026, 10, 2, 12);
async function hub(o: { limits?: typeof LIMITS } = {}): Promise<InProcessHub> {
  now = Date.UTC(2026, 10, 2, 12);
  const started = await startInProcessHub({ officeName: "North Annex", now: () => now, ...o });
  close = () => started.close();
  return started;
}

const FP = "ab".repeat(32);
const as = (cookie: string) => ({ cookie: `__Host-morndo=${cookie}` });
const proofFor = (key: Buffer, fingerprint: string) => createHmac("sha256", key).update(fingerprint).digest("base64url");

function start(h: InProcessHub, body: unknown = { deviceName: DEVICE, installId: "install-north-annex" }) {
  return cockpit(h, "/api/cockpit/auth/link", {}, "POST", body);
}
function collect(h: InProcessHub, id: string, secret: string) {
  return cockpit(h, `/api/cockpit/auth/link/${id}/collect`, {}, "POST", { secret });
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
    const endpoint = started.store.endpoint(token.endpointId);
    const command = await fileCommand(started, { authorization: `Bearer ${token.token}` });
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
    const other = (await collect(started, second.id, second.secret)).json as { token: { endpointId: string } };
    expect(started.store.endpoint(other.token.endpointId)?.personId, "the owner's Mac is the owner's").toBe(owner?.personId);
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

    const { writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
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
