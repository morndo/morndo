// The second reviews of the Mac sign-in. Each test fails for the reason that review named.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RevocationJournal, type RevocationEntry } from "@morndo/service-kit";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import { LIMITS } from "../src/adapters/http.ts";
import { hashSecret } from "../src/application/access-service.ts";
import {
  DEVICE, assertion, exchange, field, issuedCode, openBearerFeed, pairOptions, pairQuery, pairVerify, phoneEndpoint,
  problemCode, read, stepUp, stringField, verifierPair, waitClose,
} from "./helpers/app-auth.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const INSTALL = "mac-north-annex";
const ELSEWHERE = "https://elsewhere.example.test";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

class WatchingJournal extends RevocationJournal {
  openAtAppend: boolean[] = [];
  #openCount: (id: string) => number;
  constructor(path: string, openCount: (id: string) => number) {
    super(path);
    this.#openCount = openCount;
  }
  override append(entry: RevocationEntry): void {
    if (entry.kind === "endpoint") this.openAtAppend.push(this.#openCount(entry.id) > 0);
    super.append(entry);
  }
}

function pausingPasskeys(): { passkeys: Passkeys; gate: () => void; release: () => void } {
  let release: (() => void) | null = null;
  let gateNext = false;
  let n = 0;
  const passkeys = {
    registrationOptions: async () => ({ challenge: `reg-${++n}` }),
    verifyRegistration: async () => ({
      credential: { id: `cred-${++n}`, publicKey: new Uint8Array([1]), counter: 0, transports: [] },
      userVerified: true,
    }),
    authenticationOptions: async () => ({ challenge: `auth-${++n}` }),
    verifyAuthentication: async () => {
      if (gateNext) {
        gateNext = false;
        await new Promise<void>(resolve => { release = resolve; });
      }
      return { userVerified: true, newCounter: 0 };
    },
  } as unknown as Passkeys;
  return { passkeys, gate: () => { gateNext = true; }, release: () => { release?.(); } };
}

async function signMac(hub: InProcessHub, credentialId: string, install: string, pageName = DEVICE, exchangeName = pageName) {
  const { verifier, challenge } = verifierPair();
  const query = await pairQuery(hub, { state: "state-north-annex", challenge, method: "S256", device: pageName, installId: install });
  const options = await pairOptions(hub, query);
  const flowId = stringField(options.json, "flowId") ?? "";
  const webauthn = stringField(field(options.json, "options"), "challenge") ?? "";
  const verified = await pairVerify(hub, { flowId, response: assertion(credentialId, true, webauthn) });
  const callback = stringField(verified.json, "callback");
  const code = callback ? new URL(callback).searchParams.get("code") ?? "" : "";
  const traded = await read(await fetch(`${hub.base}/api/cockpit/auth/token`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, codeVerifier: verifier, deviceName: exchangeName, installId: install }),
  }));
  return {
    options: options.status, verify: verified.status, status: traded.status,
    token: stringField(traded.json, "token"), endpointId: stringField(traded.json, "endpointId"),
    detail: stringField(traded.json, "detail"),
  };
}

function activeApps(hub: InProcessHub) {
  return hub.store.endpoints().filter(endpoint => endpoint.kind === "app" && endpoint.revokedAt === null);
}

describe("a step-up does not undo a revocation", () => {
  it("a revoke during the passkey check stays revoked", async () => {
    const pausing = pausingPasskeys();
    const started = await startInProcessHub({ passkeys: pausing.passkeys, officeName: "North Annex" });
    close = () => started.close();
    const phone = phoneEndpoint(started, await started.cookie());
    const credentialId = phone?.credential.id ?? "";
    const { verifier, challenge } = verifierPair();
    const sheet = started.access.registerAppSheet({ state: "s1", challenge, device: "Mac" });
    if (!("flow" in sheet)) throw new Error(sheet.refused);
    const offered = await started.access.appPairOptions(sheet.flow);
    if (!("flowId" in offered)) throw new Error(offered.refused);
    const issued = await started.access.issueAppCode({ flowId: offered.flowId, response: { id: credentialId } as never });
    if (!("callback" in issued)) throw new Error(issued.refused);
    const code = new URL(issued.callback).searchParams.get("code") ?? "";
    const traded = started.access.exchangeAppCode({ code, codeVerifier: verifier, deviceName: "Mac" });
    if (!traded.ok) throw new Error("the sign-in did not exchange");
    const who = started.access.authenticate(traded.token);
    if (!who) throw new Error("the token did not sign in");
    const step = await started.access.startAppStepUp(who, "s2");
    if (!("flowId" in step)) throw new Error(step.refused);
    pausing.gate();
    const pending = started.access.verifyAppStepUp(step.flowId, { id: credentialId } as never);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    started.access.revoke(traded.endpointId);
    pausing.release();
    const result = await pending;
    const endpoint = started.store.endpoint(traded.endpointId);
    const session = started.store.session(hashSecret(traded.token));
    expect({
      refused: "refused" in result ? result.refused : null,
      revokedAt: endpoint?.revokedAt ?? null,
      endedAt: session?.endedAt ?? null,
      authenticates: started.access.authenticate(traded.token) !== null,
    }, "a revoke that lands while the passkey check is in flight stays revoked").toEqual({
      refused: "ended",
      revokedAt: expect.any(Number),
      endedAt: expect.any(Number),
      authenticates: false,
    });
  });
});

describe("the same Mac signs in again", () => {
  it("three sign-ins with one install id leave one app, and the earlier socket closes 4401", async () => {
    const journals: WatchingJournal[] = [];
    const started = await startInProcessHub({
      officeName: "North Annex",
      journal: store => {
        const watched = new WatchingJournal(join(dirname(store.db.name), "revoked.log"), id => store.openSessionsOf(id).length);
        journals.push(watched);
        return watched;
      },
    });
    const journal = journals[0];
    if (!journal) throw new Error("the test hub did not build its journal");
    close = () => started.close();
    const phone = phoneEndpoint(started, await started.cookie());
    const credentialId = phone?.credential.id ?? "";
    const first = await signMac(started, credentialId, INSTALL);
    const feed = await openBearerFeed(started, first.token ?? "");
    const closing = waitClose(feed.ws);
    const second = await signMac(started, credentialId, INSTALL);
    const third = await signMac(started, credentialId, INSTALL);
    const names = activeApps(started).map(endpoint => endpoint.name);
    expect({
      signed: [first.status, second.status, third.status],
      apps: names,
      first: started.access.authenticate(first.token ?? "") !== null,
      second: started.access.authenticate(second.token ?? "") !== null,
      third: started.access.authenticate(third.token ?? "") !== null,
      closed: await closing,
      journaledWhileOpen: journal.openAtAppend,
    }, "signing the same Mac in again replaces it while its session is still open").toEqual({
      signed: [200, 200, 200],
      apps: [DEVICE],
      first: false,
      second: false,
      third: true,
      closed: 4401,
      journaledWhileOpen: [true, true],
    });
  });

  it("a Mac already at the device cap can sign in again, and a different install id on the exchange does not replace it", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const cookies: string[] = [];
    for (let i = 0; i < 5; i++) cookies.push(await started.cookie());
    const phone = phoneEndpoint(started, cookies[0] ?? "");
    const credentialId = phone?.credential.id ?? "";
    const first = await signMac(started, credentialId, INSTALL);
    const again = await signMac(started, credentialId, INSTALL);
    const { verifier, challenge } = verifierPair();
    const query = await pairQuery(started, { state: "state-north-annex", challenge, method: "S256", installId: INSTALL });
    const options = await pairOptions(started, query);
    const flowId = stringField(options.json, "flowId") ?? "";
    const webauthn = stringField(field(options.json, "options"), "challenge") ?? "";
    const verified = await pairVerify(started, { flowId, response: assertion(credentialId, true, webauthn) });
    const callback = stringField(verified.json, "callback");
    const code = callback ? new URL(callback).searchParams.get("code") ?? "" : "";
    const mismatched = await read(await fetch(`${started.base}/api/cockpit/auth/token`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier, deviceName: DEVICE, installId: "other-mac" }),
    }));
    expect({
      first: first.status,
      again: again.status,
      apps: activeApps(started).length,
      active: started.store.endpoints().filter(endpoint => endpoint.revokedAt === null).length,
      still: started.access.authenticate(again.token ?? "") !== null,
      mismatched: mismatched.status,
    }, "replacing the same Mac fits the cap, and the exchange cannot name a different install").toEqual({
      first: 200,
      again: 200,
      apps: 1,
      active: 6,
      still: true,
      mismatched: 400,
    });
  });

  it("records the name the person approved on the sheet", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const told: string[] = [];
    started.access.onLinked(event => { told.push(event.name); });
    const phone = phoneEndpoint(started, await started.cookie());
    const signed = await signMac(started, phone?.credential.id ?? "", INSTALL, DEVICE, "Other Name");
    const paired = started.store.auditOf("EndpointPaired", 0).flatMap(event =>
      event.type === "EndpointPaired" && event.name !== "phone" ? [event.name] : []);
    expect({
      status: signed.status,
      device: activeApps(started).map(endpoint => endpoint.name),
      audit: paired,
      told,
    }, "the exchange's device name does not override the sheet").toEqual({
      status: 200,
      device: [DEVICE],
      audit: [DEVICE],
      told: [DEVICE],
    });
  });
});

describe("the token route's refusal bucket", () => {
  it("answers 429 with Retry-After before it tries the code, and the code still exchanges once the bucket refills", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await startInProcessHub({
      now: () => now,
      officeName: "North Annex",
      limits: { ...LIMITS, agentRefusals: { capacity: 1, refillPerSecond: 1 / 6 } },
    });
    close = () => started.close();
    const phone = phoneEndpoint(started, await started.cookie());
    const issued = await issuedCode(started, phone?.credential.id ?? "", "state-north-annex");
    const guess = await exchange(started, { code: "guess", codeVerifier: "not-the-verifier", deviceName: DEVICE });
    const held = await fetch(`${started.base}/api/cockpit/auth/token`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE }),
    });
    const heldBody = await held.json() as unknown;
    now += 6_000;
    const later = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    expect({
      guess: guess.status,
      held: held.status,
      retryAfter: held.headers.get("retry-after"),
      code: problemCode(heldBody),
      later: later.status,
      token: typeof stringField(later.json, "token") === "string",
    }, "an empty refusal bucket does not spend the code").toEqual({
      guess: 400,
      held: 429,
      retryAfter: "6",
      code: "rateLimited",
      later: 200,
      token: true,
    });
  });
});

describe("step-up start is for the app", () => {
  it("refuses a cookie, a foreign Origin and ?as=, and a bearer from another Origin still starts", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const cookie = await started.cookie();
    const phone = phoneEndpoint(started, cookie);
    const signed = await signMac(started, phone?.credential.id ?? "", INSTALL);
    const cookieForeign = await read(await fetch(`${started.base}/api/cockpit/auth/step-up`, {
      method: "POST", redirect: "manual",
      headers: { origin: ELSEWHERE, cookie: `__Host-morndo=${cookie}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "s" }),
    }));
    const cookieAs = await read(await fetch(`${started.base}/api/cockpit/auth/step-up?as=someone-else`, {
      method: "POST", redirect: "manual",
      headers: { origin: ELSEWHERE, cookie: `__Host-morndo=${cookie}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "s" }),
    }));
    const cookieHome = await read(await fetch(`${started.base}/api/cockpit/auth/step-up`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, cookie: `__Host-morndo=${cookie}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "s" }),
    }));
    const bearerForeign = await read(await fetch(`${started.base}/api/cockpit/auth/step-up`, {
      method: "POST", redirect: "manual",
      headers: { origin: ELSEWHERE, authorization: `Bearer ${signed.token ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "s" }),
    }));
    expect({
      foreign: cookieForeign.status,
      as: cookieAs.status,
      home: cookieHome.status,
      bearer: bearerForeign.status,
      url: typeof stringField(bearerForeign.json, "url") === "string",
    }, "the step-up route follows the cockpit caller rules and stays bearer-only").toEqual({
      foreign: 403,
      as: 400,
      home: 401,
      bearer: 200,
      url: true,
    });
  });
});

describe("an update hold", () => {
  it("refuses a new Mac and still finishes the Mac's step-up", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const cookie = await started.cookie();
    const phone = phoneEndpoint(started, cookie);
    const credentialId = phone?.credential.id ?? "";
    const signed = await signMac(started, credentialId, INSTALL);
    const pending = await issuedCode(started, credentialId, "state-north-annex-2");
    writeFileSync(join(started.dir, "hold.json"), JSON.stringify({
      services: ["hub"], reason: "drain", version: "0.0.0", since: new Date().toISOString(),
    }));
    await new Promise<void>(resolve => { setTimeout(resolve, 1600); });
    const exchanged = await fetch(`${started.base}/api/cockpit/auth/token`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pending.code, codeVerifier: pending.verifier, deviceName: DEVICE }),
    });
    const verified = await stepUp(started, signed.token ?? "", credentialId);
    const web = await started.post("/api/stepup/options", {}, { cookie: `__Host-morndo=${cookie}` });
    expect({
      exchange: exchanged.status,
      retryAfter: exchanged.headers.get("retry-after"),
      apps: activeApps(started).length,
      stepUp: verified.status,
      callback: stringField(verified.json, "callback"),
      web: web.status,
    }, "a hold refuses the token exchange and lets the Mac's step-up through, as it lets the web's").toEqual({
      exchange: 503,
      retryAfter: "1",
      apps: 1,
      stepUp: 200,
      callback: expect.stringMatching(/^morndo:\/\/step-up\?/),
      web: 200,
    });
  }, 20_000);
});

describe("the new JSON routes use protocol schemas", () => {
  it("refuses a body the schema does not accept before the service sees it", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const phone = phoneEndpoint(started, await started.cookie());
    const credentialId = phone?.credential.id ?? "";
    const { challenge } = verifierPair();
    const options = await pairOptions(started, await pairQuery(started, { state: "state-north-annex", challenge, method: "S256" }));
    const flowId = stringField(options.json, "flowId") ?? "";
    const huge = await pairVerify(started, {
      flowId,
      response: { id: "a".repeat(2000), type: "public-key", response: {} },
    });
    const notObject = await pairVerify(started, { flowId: "flow-north-annex", response: "nope" });
    const step = await read(await fetch(`${started.base}/api/pair/app/step-up/verify`, {
      method: "POST", redirect: "manual",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({
        flow: "f".repeat(200),
        response: { id: "a", type: "public-key", response: {} },
      }),
    }));
    const signed = await signMac(started, credentialId, INSTALL);
    const named = await exchange(started, { code: "guess", codeVerifier: "not-the-verifier", deviceName: "n".repeat(81) });
    const startedStep = await read(await fetch(`${started.base}/api/cockpit/auth/step-up`, {
      method: "POST", redirect: "manual",
      headers: { authorization: `Bearer ${signed.token ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify({ state: "s".repeat(201) }),
    }));
    expect({
      huge: huge.json,
      notObject: notObject.json,
      step: step.json,
      named: stringField(named.json, "detail"),
      state: stringField(startedStep.json, "detail"),
    }, "a body outside the protocol schema is bad_request").toEqual({
      huge: { error: "bad_request" },
      notObject: { error: "bad_request" },
      step: { error: "bad_request" },
      named: "bad_request",
      state: "bad_request",
    });
  });
});
