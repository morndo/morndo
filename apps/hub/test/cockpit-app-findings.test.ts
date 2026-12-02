// The two reviews of the Mac sign-in. Each test fails for the reason that review named.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointId, pairingTokenId, sessionId } from "@morndo/domain";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import { passkeys } from "../src/adapters/passkeys.ts";
import { hashSecret } from "../src/application/access-service.ts";
import { Store } from "../src/adapters/store.ts";
import {
  DEVICE, exchange, issuedCode, openBearerFeed, pairQuery, phoneEndpoint, problemCode, registerSheet, revokeDevice, stringField, verifierPair,
  waitClose,
} from "./helpers/app-auth.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await close?.();
  close = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function presentedChallenge(response: unknown): string | null {
  const raw = (response as { response?: { clientDataJSON?: string } }).response?.clientDataJSON;
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof parsed.challenge === "string" ? parsed.challenge : null;
  } catch {
    return null;
  }
}

function checkingPasskeys(newCounter: () => number): Passkeys {
  let n = 0;
  return {
    registrationOptions: async () => ({ challenge: `reg-${++n}` }) as never,
    verifyRegistration: async () => ({ credential: { id: `cred-${++n}`, publicKey: new Uint8Array([1]), counter: 0, transports: [] }, userVerified: true }),
    authenticationOptions: async () => ({ challenge: `auth-${++n}` }) as never,
    verifyAuthentication: async (response: unknown, expected: string) => {
      if (presentedChallenge(response) !== expected) return null;
      const userVerified = (response as { uv?: boolean }).uv !== false;
      return { userVerified, newCounter: newCounter() };
    },
  } as Passkeys;
}

function assertion(id: string, challenge: string, userVerified = true): unknown {
  return {
    id, rawId: id, type: "public-key",
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN })).toString("base64url"),
      authenticatorData: "", signature: "", userHandle: "",
    },
    clientExtensionResults: {},
    uv: userVerified,
  };
}

async function hub(passkeys?: Passkeys, now?: () => number): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(passkeys ? { passkeys } : {}), ...(now ? { now } : {}) });
  close = () => started.close();
  return started;
}

async function readJson(res: Response): Promise<{ status: number; json: Record<string, unknown>; location: string | null; csp: string | null }> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = {}; }
  }
  return { status: res.status, json, location: res.headers.get("location"), csp: res.headers.get("content-security-policy") };
}

describe("the sheet and the challenge", () => {
  it("serves the sign-in page under the hub's normal CSP, not a bare page", async () => {
    const started = await hub();
    const { challenge } = verifierPair();
    const page = await fetch(`${started.base}/pair/app?${await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" })}`, { redirect: "manual" });
    const text = await page.text();
    expect({
      csp: page.headers.get("content-security-policy") ?? "",
      bare: text.includes("Sign in Morndo for Mac"),
    }, "the hub no longer serves its own page under default-src 'none'").toEqual({
      csp: expect.not.stringContaining("default-src 'none'"),
      bare: false,
    });
  });

  it("checks the assertion against the challenge the options route just issued", async () => {
    const started = await hub(checkingPasskeys(() => 2));
    const phone = phoneEndpoint(started, await started.cookie());
    const { challenge } = verifierPair();
    const query = await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" });
    const options = await readJson(await fetch(`${started.base}/api/pair/app/options?${query}`));
    const flowId = options.json.flowId;
    const webauthn = (options.json.options as { challenge?: string } | undefined)?.challenge ?? "";
    const signed = await readJson(await fetch(`${started.base}/api/pair/app/verify`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ flowId, response: assertion(phone?.credential.id ?? "missing", webauthn) }),
    }));
    // Its code spent that registration (H53): the PKCE challenge is tried on a second one.
    const second = await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" });
    const again = await readJson(await fetch(`${started.base}/api/pair/app/options?${second}`));
    const wrong = await readJson(await fetch(`${started.base}/api/pair/app/verify`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ flowId: again.json.flowId, response: assertion(phone?.credential.id ?? "missing", challenge) }),
    }));
    const callback = typeof signed.json.callback === "string" ? signed.json.callback : "";
    expect({
      flow: typeof flowId,
      signed: signed.status,
      callback: callback.startsWith("morndo://auth?"),
      pkce: wrong.status,
    }, "the options challenge verifies once, and the PKCE challenge does not").toEqual({
      flow: "string",
      signed: 200,
      callback: true,
      pkce: 400,
    });
  });

  it("refuses a replayed pairing assertion even when the counter stays 0", async () => {
    const started = await hub(checkingPasskeys(() => 0));
    const phone = phoneEndpoint(started, await started.cookie());
    const { challenge } = verifierPair();
    const query = await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" });
    const options = await readJson(await fetch(`${started.base}/api/pair/app/options?${query}`));
    const webauthn = (options.json.options as { challenge?: string } | undefined)?.challenge ?? "";
    const body = JSON.stringify({ flowId: options.json.flowId, response: assertion(phone?.credential.id ?? "missing", webauthn) });
    const post = () => fetch(`${started.base}/api/pair/app/verify`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body,
    });
    const first = await readJson(await post());
    const second = await readJson(await post());
    expect({ first: first.status, second: second.status, location: second.location }, "a replayed assertion mints no second code").toEqual({
      first: 200, second: 400, location: null,
    });
  });
});

describe("step-up belongs to the session that asks", () => {
  it("refuses a replayed step-up assertion even when the counter stays 0", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(checkingPasskeys(() => 0), () => now);
    const phone = phoneEndpoint(started, await started.cookie());
    const issued = await issuedCode(started, phone?.credential.id ?? "missing", "state-north-annex");
    const traded = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const token = typeof (traded.json as { token?: unknown }).token === "string" ? (traded.json as { token: string }).token : "";
    now += 60_000;
    const startedUp = await readJson(await fetch(`${started.base}/api/cockpit/auth/step-up`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "state-north-annex" }),
    }));
    const url = typeof startedUp.json.url === "string" ? new URL(startedUp.json.url) : null;
    const flow = url?.searchParams.get("flow") ?? "";
    const options = await readJson(await fetch(`${started.base}/api/pair/app/step-up/options?flow=${encodeURIComponent(flow)}`));
    const webauthn = (options.json.options as { challenge?: string } | undefined)?.challenge ?? "";
    const body = JSON.stringify({ flow, response: assertion(phone?.credential.id ?? "missing", webauthn) });
    const post = () => fetch(`${started.base}/api/pair/app/step-up/verify`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body,
    });
    const first = await readJson(await post());
    const second = await readJson(await post());
    const session = token ? started.store.session(hashSecret(token)) : null;
    expect({
      page: url?.pathname ?? "",
      first: first.status,
      callback: typeof first.json.callback === "string" && first.json.callback.startsWith("morndo://step-up?"),
      second: second.status,
      stepped: session !== null && session.verifiedAt === now,
    }, "the flow's challenge steps up that session once").toEqual({
      page: "/step-up/app",
      first: 200,
      callback: true,
      second: 400,
      stepped: true,
    });
  });

  it("rate-limits the step-up ceremony the way a passkey route is limited", async () => {
    const started = await hub();
    let last = 0;
    for (let n = 0; n < 11; n++) {
      const res = await fetch(`${started.base}/api/pair/app/step-up/verify`, {
        method: "POST", redirect: "manual",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ flow: "absent-flow", response: {} }),
      });
      last = res.status;
      await res.arrayBuffer();
    }
    expect(last, "the eleventh step-up attempt is rate limited").toBe(429);
  });
});

describe("a Mac is a device", () => {
  it("says the device cap before any passkey prompt, and again at the exchange", async () => {
    const started = await hub();
    for (let n = 0; n < 4; n++) await started.cookie();
    const phone = phoneEndpoint(started, await started.cookie());
    const { verifier, challenge } = verifierPair();
    const query = await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" });
    const offered = await readJson(await fetch(`${started.base}/api/pair/app/options?${query}`));
    const fromOptions = (offered.json.options as { challenge?: unknown } | undefined)?.challenge;
    const webauthn = typeof fromOptions === "string" ? fromOptions : typeof offered.json.challenge === "string" ? offered.json.challenge : "";
    const verified = await readJson(await fetch(`${started.base}/api/pair/app/verify?${query}`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(typeof offered.json.flowId === "string"
        ? { flowId: offered.json.flowId, response: assertion(phone?.credential.id ?? "missing", webauthn) }
        : assertion(phone?.credential.id ?? "missing", challenge)),
    }));
    await started.cookie();
    const code = typeof verified.json.callback === "string"
      ? new URL(verified.json.callback).searchParams.get("code") ?? ""
      : new URL(verified.location ?? "http://unused.example.test").searchParams.get("code") ?? "";
    const traded = await exchange(started, { code, codeVerifier: verifier, deviceName: DEVICE });
    const again = await registerSheet(started, { state: "state-north-annex", challenge, method: "S256" });
    const detail = stringField(traded.json, "detail") ?? "";
    expect({
      beforePrompt: [again.status, problemCode(again.json)],
      exchange: traded.status,
      words: detail.includes("Six devices are paired already"),
    }, "the cap is said before any sheet opens (the registration's 409) and again at the exchange").toEqual({
      beforePrompt: [409, "limitReached"],
      exchange: 409,
      words: true,
    });
  });

  it("records the pairing and tells the other devices", async () => {
    const started = await hub();
    const told: { name: string; by: string | null }[] = [];
    started.access.onLinked(event => told.push({ name: event.name, by: event.by }));
    const phone = phoneEndpoint(started, await started.cookie());
    const issued = await issuedCode(started, phone?.credential.id ?? "missing", "state-north-annex");
    await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const paired = started.store.auditOf("EndpointPaired", 0).filter(event => event.type === "EndpointPaired" && event.name === DEVICE);
    expect({
      audit: paired.length,
      by: paired[0]?.type === "EndpointPaired" && paired[0].issuedBy.kind === "endpoint" ? phone?.id === paired[0].issuedBy.endpointId : false,
      told,
    }, "signing a Mac in records EndpointPaired and tells the other devices").toEqual({
      audit: 1,
      by: true,
      told: [{ name: DEVICE, by: "phone" }],
    });
  });

  it("revoking the approving phone revokes the Mac and names that phone on the devices list", async () => {
    const started = await hub();
    const cookie = await started.cookie();
    const phone = phoneEndpoint(started, cookie);
    const issued = await issuedCode(started, phone?.credential.id ?? "missing", "state-north-annex");
    const traded = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const token = typeof (traded.json as { token?: unknown }).token === "string" ? (traded.json as { token: string }).token : "";
    const listed = await readJson(await fetch(`${started.base}/api/devices`, { headers: { cookie: `__Host-morndo=${cookie}` } }));
    const rows = Array.isArray(listed.json) ? listed.json as { name?: string; approvedBy?: string | null }[] : [];
    const feed = await openBearerFeed(started, token);
    const closed = waitClose(feed.ws);
    await revokeDevice(started, cookie, phone?.id ?? "missing");
    const session = token ? started.store.session(hashSecret(token)) : null;
    const again = await fetch(`${started.base}/api/cockpit/workspace`, { headers: { authorization: `Bearer ${token}` } });
    expect({
      approvedBy: rows.find(row => row.name === DEVICE)?.approvedBy ?? null,
      endReason: session?.endReason ?? null,
      bearer: again.status,
      socket: await closed,
    }, "revoking the phone revokes the Mac it approved, and the list names that phone").toEqual({
      approvedBy: "phone",
      endReason: "revoked",
      bearer: 401,
      socket: 4401,
    });
    await again.arrayBuffer();
  });
});

describe("migration 30 stays additive", () => {
  it("an app row keeps a WebAuthn credential id the previous hub can still exclude", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-app-row-"));
    dirs.push(dir);
    const store = new Store(dir);
    const phoneKey = randomBytes(32).toString("base64url");
    const mac = endpointId("33333333-3333-4333-8333-333333333333");
    store.saveEndpoint({
      id: endpointId("11111111-1111-4111-8111-111111111111"),
      name: "Pocket",
      credential: { id: phoneKey, publicKey: new Uint8Array([1, 2, 3]), counter: 1, transports: ["internal"] },
      pairedAt: 10, pairedWith: pairingTokenId("22222222-2222-4222-8222-222222222222"),
      lastSeenAt: 10, revokedAt: null,
    });
    store.saveEndpoint({
      id: mac, name: "North Annex Mac", kind: "app",
      credential: { id: phoneKey, publicKey: new Uint8Array([1, 2, 3]), counter: 1, transports: ["internal"] },
      pairedAt: 11, pairedWith: pairingTokenId("44444444-4444-4444-8444-444444444444"),
      lastSeenAt: 11, revokedAt: null,
    });
    store.saveSession({
      id: sessionId(createHash("sha256").update("mac-session").digest("hex")),
      endpointId: mac, startedAt: 11, lastSeenAt: 11, verifiedAt: 11, endedAt: null, endReason: null,
    });
    const row = store.db.prepare("SELECT credential_id, public_key, counter, transports, revoked_at FROM endpoints WHERE id = ?").get(mac) as {
      credential_id: string; public_key: Buffer; counter: number; transports: string; revoked_at: number | null;
    };
    const previous = passkeys({ rpId: "hub.example.test", rpName: "Morndo", origin: ORIGIN });
    const options = await previous.registrationOptions({
      deviceName: "next",
      exclude: [{ id: row.credential_id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) as string[] }],
    });
    const session = store.db.prepare("SELECT endpoint_id, ended_at FROM sessions WHERE endpoint_id = ?").get(mac) as { endpoint_id: string; ended_at: number | null };
    const listed = store.db.prepare("SELECT name, revoked_at FROM endpoints WHERE id = ?").get(session.endpoint_id) as { name: string; revoked_at: number | null };
    expect({
      id: /^[A-Za-z0-9_-]+$/.test(row.credential_id) && !row.credential_id.includes(":"),
      excluded: typeof options.challenge === "string" && options.challenge.length > 0,
      sessionOpen: session.ended_at === null,
      device: listed,
    }, "the previous hub's passkey options, devices list and session check still read an app row").toEqual({
      id: true,
      excluded: true,
      sessionOpen: true,
      device: { name: "North Annex Mac", revoked_at: null },
    });
  });
});
