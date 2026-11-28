// The app pairing page (H3.2). A passkey with user verification, every time. A cookie never skips it.
import { afterEach, describe, expect, it } from "vitest";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import {
  DEVICE, assertion, callbackOf, field, getPairPage, issuedCode, pairOptions, pairQuery, pairVerify, phoneEndpoint, verifierPair,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(passkeys?: Passkeys): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(passkeys ? { passkeys } : {}) });
  close = () => started.close();
  return started;
}

function passkeysOf(userVerified: (response: unknown) => boolean): Passkeys {
  let n = 0;
  return {
    registrationOptions: async () => ({ challenge: `reg-${++n}` }) as never,
    verifyRegistration: async () => ({ credential: { id: `cred-${++n}`, publicKey: new Uint8Array([1]), counter: 1, transports: [] }, userVerified: true }),
    authenticationOptions: async () => ({ challenge: `auth-${++n}` }) as never,
    verifyAuthentication: async (response: unknown) => ({ userVerified: userVerified(response), newCounter: ++n }),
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
      question: page.text.includes(`Sign in Morndo for Mac on ${DEVICE}?`),
      userVerification: field(options.json, "userVerification"),
    }, "a signed-in cookie still asks for a user-verified passkey").toEqual({
      status: 200,
      location: null,
      question: true,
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
    }, "the passkey redirects to morndo://auth with the caller's state and a 32-byte code").toEqual({
      location: expect.stringMatching(/^morndo:\/\/auth\?/),
      state,
      bytes: 32,
    });
  });

  it("refuses a /pair/app request that has no code challenge", async () => {
    const started = await hub();
    const page = await getPairPage(started, pairQuery({ state: "state-north-annex" }));
    expect(page.status, "a page request without a challenge is refused").toBe(400);
  });

  it("refuses a /pair/app request whose challenge method is not S256", async () => {
    const started = await hub();
    const { challenge } = verifierPair();
    const page = await getPairPage(started, pairQuery({ state: "state-north-annex", challenge, method: "plain" }));
    expect(page.status, "a challenge method other than S256 is refused").toBe(400);
  });

  it("refuses the passkey when user verification did not succeed", async () => {
    const started = await hub(passkeysOf(response => (response as { uv?: boolean }).uv !== false));
    const phone = phoneEndpoint(started, await started.cookie());
    const { challenge } = verifierPair();
    const query = pairQuery({ state: "state-north-annex", challenge, method: "S256" });
    const options = await pairOptions(started, query, await started.cookie());
    const refused = await pairVerify(started, query, assertion(phone?.credential.id ?? "cred-missing", false));
    expect({
      userVerification: field(options.json, "userVerification"),
      status: refused.status,
      location: refused.location,
    }, "a passkey that was not user-verified is refused and issues no code").toEqual({
      userVerification: "required",
      status: 400,
      location: null,
    });
  });
});
