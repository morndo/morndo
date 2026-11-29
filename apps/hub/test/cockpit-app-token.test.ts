// The one-time code and the device token (H3.3). One use, 60 seconds, bound to the challenge and the passkey.
// The exchange is the only place the token appears. Guessing spends the refusal bucket (agentRefusals).
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS } from "../src/adapters/http.ts";
import {
  CODE_TTL_MS, DEVICE, captureOutput, containsSecret, deviceList, devices, exchange, issuedCode, phoneEndpoint, problemCode, sessionForToken, stringField,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(now?: () => number): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(now ? { now } : {}) });
  close = () => started.close();
  return started;
}

async function approved(started: InProcessHub, state: string) {
  const phone = phoneEndpoint(started, await started.cookie());
  const issued = await issuedCode(started, phone?.credential.id ?? "cred-missing", state);
  return { phone, issued };
}

describe("the app sign-in code", () => {
  it("exchanges a code once for a token, an app endpoint and the policy", async () => {
    const started = await hub();
    const { issued } = await approved(started, "state-north-annex");
    const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const token = stringField(got.json, "token");
    const endpointId = stringField(got.json, "endpointId");
    const cookie = await started.cookie();
    const listed = deviceList((await devices(started, cookie)).json);
    expect({
      status: got.status,
      tokenBytes: token ? Buffer.from(token, "base64url").length : 0,
      endpointId,
      policy: got.json && typeof got.json === "object" && "policy" in got.json ? (got.json as { policy: unknown }).policy : null,
      kind: listed.find(device => device.id === endpointId)?.kind ?? null,
    }, "the exchange answers the token, the app endpoint and the policy").toEqual({
      status: 200,
      tokenBytes: 32,
      endpointId: expect.any(String),
      policy: started.access.policy(),
      kind: "app",
    });
  });

  it("refuses a second exchange of the same code", async () => {
    const started = await hub();
    const { issued } = await approved(started, "state-north-annex");
    const body = { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE };
    const first = await exchange(started, body);
    const second = await exchange(started, body);
    expect({ first: first.status, second: second.status }, "a code is single use").toEqual({ first: 200, second: 400 });
  });

  it("refuses a code older than 60 seconds", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(() => now);
    const { issued } = await approved(started, "state-north-annex");
    now += CODE_TTL_MS + 1;
    const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    expect({
      issued: issued.location !== null,
      status: got.status,
    }, "a code older than 60 seconds is refused").toEqual({ issued: true, status: 400 });
  });

  it("refuses a wrong verifier and spends the code", async () => {
    const started = await hub();
    const { issued } = await approved(started, "state-north-annex");
    const wrong = await exchange(started, { code: issued.code, codeVerifier: `${issued.verifier}-no`, deviceName: DEVICE });
    const again = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    expect({ wrong: wrong.status, again: again.status }, "a wrong verifier is refused and that spends the code").toEqual({
      wrong: 400, again: 400,
    });
  });

  it("binds the app endpoint to the passkey credential that approved the code", async () => {
    const started = await hub();
    const first = phoneEndpoint(started, await started.cookie());
    const second = phoneEndpoint(started, await started.cookie());
    const issued = await issuedCode(started, first?.credential.id ?? "cred-missing", "state-north-annex");
    const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const endpointId = stringField(got.json, "endpointId");
    const app = endpointId ? started.store.endpoint(endpointId) : null;
    expect({
      credential: app?.credential.id ?? null,
      sameDevice: app?.id === first?.id,
    }, "the app endpoint is bound to the passkey that approved the code").toEqual({
      credential: first?.credential.id ?? "missing",
      sameDevice: false,
    });
    expect(app?.credential.id ?? null).not.toBe(second?.credential.id ?? null);
  });

  it("stores only the hash of the token and leaves it out of every other response and the log", async () => {
    const started = await hub();
    const { issued } = await approved(started, "state-north-annex");
    const logs = captureOutput();
    try {
      const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
      const token = stringField(got.json, "token");
      const cookie = await started.cookie();
      const listed = await devices(started, cookie);
      const me = await fetch(`${started.base}/api/me`, { headers: { cookie: `__Host-morndo=${cookie}` } });
      const meText = await me.text();
      const workspace = token
        ? await fetch(`${started.base}/api/cockpit/workspace`, { headers: { authorization: `Bearer ${token}` } })
        : null;
      const workspaceText = workspace ? await workspace.text() : "";
      const session = sessionForToken(started, token);
      const elsewhere = [listed.text, meText, workspaceText, issued.location ?? ""].some(text => token !== null && text.includes(token));
      expect({
        status: got.status,
        hashed: session !== null,
        stored: token !== null && containsSecret(started.store, token),
        elsewhere,
        logged: token !== null && logs.text().includes(token),
      }, "the token is only in the exchange, and the session id is its hash").toEqual({
        status: 200,
        hashed: true,
        stored: false,
        elsewhere: false,
        logged: false,
      });
    } finally {
      logs.stop();
    }
  });

  it("holds guessing a code with the refusal bucket", async () => {
    const started = await hub();
    const cap = LIMITS.agentRefusals.capacity;
    const answers: { status: number; code: string | null }[] = [];
    for (let i = 0; i < cap + 1; i++) {
      const got = await exchange(started, { code: `guess-${i}`, codeVerifier: "not-the-verifier", deviceName: DEVICE });
      answers.push({ status: got.status, code: problemCode(got.json) });
    }
    const allowed = answers[cap - 1];
    const held = answers[cap];
    expect(allowed?.status, "the refusal bucket still allows a guess inside its capacity").not.toBe(429);
    expect({ status: held?.status ?? 0, code: held?.code ?? null }, "the next guess is held by the refusal bucket").toEqual({
      status: 429, code: "rateLimited",
    });
  });
});
