// The app pairing page (H3.2). A passkey with user verification, every time. A cookie never skips it.
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it } from "vitest";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import {
  DEVICE, assertion, callbackOf, field, getPairPage, issuedCode, pairOptions, pairQuery, pairVerify, phoneEndpoint, stringField, verifierPair,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(passkeys?: Passkeys): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(passkeys ? { passkeys } : {}) });
  close = () => started.close();
  return started;
}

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

function passkeysOf(userVerified: (response: unknown) => boolean): Passkeys {
  let n = 0;
  return {
    registrationOptions: async () => ({ challenge: `reg-${++n}` }) as never,
    verifyRegistration: async () => ({ credential: { id: `cred-${++n}`, publicKey: new Uint8Array([1]), counter: 1, transports: [] }, userVerified: true }),
    authenticationOptions: async () => ({ challenge: `auth-${++n}` }) as never,
    verifyAuthentication: async (response: unknown, expected: string) => {
      if (signedChallenge(response) !== expected) return null;
      return { userVerified: userVerified(response), newCounter: ++n };
    },
  } as Passkeys;
}

describe("the app pairing page", () => {
  it("asks for a user-verified passkey on /pair/app even when a cookie is already signed in", async () => {
    const started = await hub();
    const cookie = await started.cookie();
    const { challenge } = verifierPair();
    const query = pairQuery({ state: "state-north-annex", challenge, method: "S256" });
    const page = await getPairPage(started, query, cookie);
    const options = await pairOptions(started, query, cookie);
    expect({
      status: page.status,
      location: page.location,
      hubPage: page.text.includes(`Sign in Morndo for Mac on ${DEVICE}?`),
      userVerification: field(field(options.json, "options"), "userVerification"),
    }, "a signed-in cookie still gets a user-verified passkey challenge, and the hub does not serve the page").toEqual({
      status: 200,
      location: null,
      hubPage: false,
      userVerification: "required",
    });
  });

  it("redirects to morndo://auth with the caller's state after that passkey", async () => {
    const started = await hub();
    const phone = phoneEndpoint(started, await started.cookie());
    const state = "state-north-annex";
    const issued = await issuedCode(started, phone?.credential.id ?? "cred-missing", state);
    const callback = callbackOf(issued.location);
    expect({
      location: issued.location,
      state: callback.state,
      bytes: callback.bytes,
    }, "the verify answer is the morndo://auth callback, with the caller's state and a 32-byte code").toEqual({
      location: expect.stringMatching(/^morndo:\/\/auth\?/),
      state,
      bytes: 32,
    });
  });

  it("refuses a /pair/app request that has no code challenge", async () => {
    const started = await hub();
    const options = await pairOptions(started, pairQuery({ state: "state-north-annex" }));
    expect(options.status, "options without a challenge are refused").toBe(400);
  });

  it("refuses a /pair/app request whose challenge method is not S256", async () => {
    const started = await hub();
    const { challenge } = verifierPair();
    const options = await pairOptions(started, pairQuery({ state: "state-north-annex", challenge, method: "plain" }));
    expect(options.status, "a challenge method other than S256 is refused").toBe(400);
  });

  it("refuses the passkey when user verification did not succeed", async () => {
    const started = await hub(passkeysOf(response => (response as { uv?: boolean }).uv !== false));
    const phone = phoneEndpoint(started, await started.cookie());
    const { challenge } = verifierPair();
    const query = pairQuery({ state: "state-north-annex", challenge, method: "S256" });
    const options = await pairOptions(started, query, await started.cookie());
    const webauthn = stringField(field(options.json, "options"), "challenge") ?? "";
    const refused = await pairVerify(started, {
      flowId: stringField(options.json, "flowId") ?? "",
      response: assertion(phone?.credential.id ?? "cred-missing", false, webauthn),
    });
    expect({
      userVerification: field(field(options.json, "options"), "userVerification"),
      status: refused.status,
      location: refused.location,
    }, "a passkey that was not user-verified is refused and issues no code").toEqual({
      userVerification: "required",
      status: 400,
      location: null,
    });
  });
});
