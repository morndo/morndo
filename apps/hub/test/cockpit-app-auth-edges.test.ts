// Edges the locked app sign-in tests do not send.
import { afterEach, describe, expect, it } from "vitest";
import { STEP_UP_CHOICES } from "@morndo/domain";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import {
  DEVICE, CODE_TTL_MS, deviceList, devices, exchange, fileCommand, issuedCode, pairOptions, pairQuery, pairVerify,
  phoneEndpoint, problemCode, registerSheet, sessionForToken, stepUp, stringField, verifierPair,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

function signedChallenge(response: unknown): string | null {
  const raw = (response as { response?: { clientDataJSON?: string } }).response?.clientDataJSON;
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof parsed.challenge === "string" ? parsed.challenge : null;
  } catch {
    return null;
  }
}

function passkeysOf(): Passkeys {
  let n = 0;
  return {
    registrationOptions: async () => ({ challenge: `reg-${++n}` }) as never,
    verifyRegistration: async () => ({ credential: { id: `cred-${++n}`, publicKey: new Uint8Array([1]), counter: 1, transports: [] }, userVerified: true }),
    authenticationOptions: async () => ({ challenge: `auth-${++n}` }) as never,
    verifyAuthentication: async (response: unknown, expected: string) => {
      if (signedChallenge(response) !== expected) return null;
      return { userVerified: (response as { uv?: boolean }).uv !== false, newCounter: ++n };
    },
  } as Passkeys;
}

async function started(now: () => number = Date.now, passkeys?: Passkeys): Promise<InProcessHub> {
  const hub = await startInProcessHub({ officeName: "North Annex", now, ...(passkeys ? { passkeys } : {}) });
  close = () => hub.close();
  return hub;
}

describe("app sign-in edges", () => {
  it("refuses a challenge whose method is missing", async () => {
    const hub = await started();
    const { challenge } = verifierPair();
    const registered = await registerSheet(hub, { state: "state-north-annex", challenge });
    await hub.cookie();
    const known = verifierPair();
    const query = await pairQuery(hub, { state: "state-north-annex", challenge: known.challenge, method: "S256" });
    const options = await pairOptions(hub, query);
    const refused = await pairVerify(hub, { flowId: stringField(options.json, "flowId") ?? "", response: { id: "cred-never-issued" } });
    expect({ registered: registered.status, status: refused.status, location: refused.location }).toEqual({ registered: 400, status: 400, location: null });
  });

  it("exchanges a code at the 60 second mark and refuses a bad bearer that rides a live cookie", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const hub = await started(() => now);
    const secret = await hub.cookie();
    const phone = phoneEndpoint(hub, secret);
    const issued = await issuedCode(hub, phone?.credential.id ?? "missing", "state-north-annex");
    now += CODE_TTL_MS;
    const traded = await exchange(hub, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const workspace = await fetch(`${hub.base}/api/cockpit/workspace`, {
      redirect: "manual",
      headers: { cookie: `__Host-morndo=${secret}`, authorization: "Bearer not-the-session" },
    });
    const body = await workspace.json() as unknown;
    const list = deviceList((await devices(hub, secret)).json);
    expect({
      exchange: traded.status,
      endpointId: typeof stringField(traded.json, "endpointId"),
      bearer: { status: workspace.status, code: problemCode(body), type: stringField(body, "type") },
      phoneKind: list.find(row => row.name === "phone")?.kind ?? null,
    }).toEqual({
      exchange: 200,
      endpointId: "string",
      bearer: { status: 401, code: "unauthorized", type: "urn:morndo:cockpit:problem:unauthorized" },
      phoneKind: "phone",
    });
  });

  it("accepts a bearer command from another Origin and ignores a passkey that was not user-verified", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const hub = await started(() => now, passkeysOf());
    const secret = await hub.cookie();
    const phone = phoneEndpoint(hub, secret);
    const issued = await issuedCode(hub, phone?.credential.id ?? "missing", "state-north-annex");
    const traded = await exchange(hub, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const token = stringField(traded.json, "token") ?? "";
    const command = await fileCommand(hub, { authorization: `Bearer ${token}`, origin: "https://elsewhere.example.test" });
    now += STEP_UP_CHOICES["1h"];
    const before = sessionForToken(hub, token)?.verifiedAt ?? 0;
    const stepped = await stepUp(hub, token, phone?.credential.id ?? "missing", false);
    const after = sessionForToken(hub, token)?.verifiedAt ?? 0;
    expect({
      command: { status: command.status, code: problemCode(command.json) },
      stepUp: stepped.status,
      verifiedAt: after,
      moved: after > before,
    }).toEqual({
      command: { status: 400, code: "badRequest" },
      stepUp: 400,
      verifiedAt: before,
      moved: false,
    });
  });
});
