// The Mac registers its sign-in with the hub before the sheet opens (S8 amendment, H53): POST /api/cockpit/auth/sheet
// takes the PKCE challenge, the state, the Mac's name and its install id in the body, and answers the page's address,
// which carries only the flow. The page's options, and the code its passkey approves, are bound to what was
// registered, whatever the page's address adds. Synthetic data only.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@morndo/cockpit-api";
import { afterEach, expect, it } from "vitest";
import { LIMITS } from "../src/adapters/http.ts";
import { assertion, cockpit, DEVICE, field, pairOptions, pairVerify, phoneEndpoint, stringField, verifierPair } from "./helpers/app-auth.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const STATE = "north-annex-state";
const INSTALL = "north-annex-install";
let hub: InProcessHub;
afterEach(async () => { await hub?.close(); });

function register(challenge: string, installId?: string, headers = {}) {
  return cockpit(hub, "/api/cockpit/auth/sheet", headers, "POST", {
    state: STATE, deviceName: DEVICE, codeChallenge: challenge, codeChallengeMethod: "S256", ...(installId ? { installId } : {}),
  });
}

function sheetQuery(result: Awaited<ReturnType<typeof register>>) {
  expect(result.status).toBe(200);
  return new URL(stringField(result.json, "url")!).searchParams.toString();
}

function trade(code: string, codeVerifier: string, installId?: string) {
  return cockpit(hub, "/api/cockpit/auth/token", {}, "POST", { code, codeVerifier, deviceName: "Different Mac", ...(installId ? { installId } : {}) });
}

async function approve(credential: string, offered: Awaited<ReturnType<typeof pairOptions>>) {
  expect(offered.status).toBe(200);
  const answer = await pairVerify(hub, {
    flowId: stringField(offered.json, "flowId")!,
    response: assertion(credential, true, stringField(field(offered.json, "options"), "challenge")!),
  });
  expect(answer.status).toBe(200);
  const callback = new URL(stringField(answer.json, "callback")!);
  expect(callback.protocol + "//" + callback.host).toBe("morndo://auth");
  expect(callback.searchParams.get("state")).toBe(STATE);
  return callback.searchParams.get("code")!;
}

it("a registration answers a page address that carries only the flow", async () => {
  hub = await startInProcessHub();
  await hub.cookie();
  const answer = await register(verifierPair().challenge, INSTALL);
  const query = sheetQuery(answer);
  expect(validate("AppSheet", answer.json).ok).toBe(true);
  expect(stringField(answer.json, "url")).toBe(`${ORIGIN}/pair/app?${query}`);
  const params = new URLSearchParams(query);
  expect([...params.keys()]).toEqual(["flow"]);
  expect(params.get("flow")).toBeTruthy();
  expect(Date.parse(stringField(answer.json, "expiresAt")!)).toBeGreaterThan(Date.now());
});

it("the code is bound to the registered challenge, whatever the page's address adds", async () => {
  hub = await startInProcessHub();
  const credential = phoneEndpoint(hub, await hub.cookie())!.credential.id;
  const good = verifierPair();
  const bad = verifierPair();
  const query = sheetQuery(await register(good.challenge));
  expect((await pairOptions(hub, `${query}&code_challenge=${bad.challenge}`)).status).toBe(400);
  const old = await pairOptions(hub, `state=${STATE}&code_challenge=${bad.challenge}&code_challenge_method=S256&device=Fixture`);
  expect(old.status).toBe(400);
  expect(stringField(old.json, "flowId")).toBeNull();
  const code = await approve(credential, await pairOptions(hub, query));
  expect((await trade(code, bad.verifier)).status).toBe(400);
  expect((await trade(code, good.verifier)).status).toBe(400);
  const again = await approve(credential, await pairOptions(hub, sheetQuery(await register(good.challenge))));
  expect((await trade(again, good.verifier)).status).toBe(200);
});

it("a registration refuses an Origin, lives five minutes, may prompt again, and its first code spends it", async () => {
  let now = Date.now();
  hub = await startInProcessHub({ now: () => now, limits: { ...LIMITS, passkeyPerCaller: { capacity: 30, refillPerSecond: 1 } } });
  const credential = phoneEndpoint(hub, await hub.cookie())!.credential.id;
  const { challenge } = verifierPair();
  const fromPage = await register(challenge, undefined, { origin: ORIGIN });
  expect(fromPage.status).toBe(403);
  expect(validate("ApiError", fromPage.json).ok).toBe(true);
  const started = await register(challenge);
  const query = sheetQuery(started);
  expect(Date.parse(stringField(started.json, "expiresAt")!)).toBe(now + 300_000);
  const first = await pairOptions(hub, query);
  const second = await pairOptions(hub, query);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(stringField(field(first.json, "options"), "challenge")).not.toBe(stringField(field(second.json, "options"), "challenge"));
  await approve(credential, second);
  expect((await pairOptions(hub, query)).status).toBe(400);
  const expiring = sheetQuery(await register(challenge));
  now += 300_000;
  expect((await pairOptions(hub, expiring)).status).toBe(400);
});

it("a registration says the device cap, is limited per caller, is held, and fixes name and install id", async () => {
  // The clock stands still, so the caller's passkey bucket never refills: twelve requests, then 429.
  const now = Date.now();
  hub = await startInProcessHub({ now: () => now, limits: { ...LIMITS, passkeyPerCaller: { capacity: 12, refillPerSecond: 1 } } });
  const cookie = await hub.cookie();
  const credential = phoneEndpoint(hub, cookie)!.credential.id;
  const { challenge, verifier } = verifierPair();
  const code = async () => approve(credential, await pairOptions(hub, sheetQuery(await register(challenge, INSTALL))));
  expect((await trade(await code(), verifier, "another-install")).status).toBe(400);
  const first = await trade(await code(), verifier, INSTALL);
  expect(first.status).toBe(200);
  const firstId = stringField(first.json, "endpointId")!;
  expect(hub.store.endpoint(firstId)?.name).toBe(DEVICE);
  for (let i = 0; i < 4; i++) await hub.cookie();
  const capped = await register(challenge);
  expect(capped.status).toBe(409);
  expect(stringField(capped.json, "code")).toBe("limitReached");
  expect(validate("ApiError", capped.json).ok).toBe(true);
  const second = await trade(await code(), verifier, INSTALL);
  expect(second.status).toBe(200);
  const secondId = stringField(second.json, "endpointId")!;
  expect(secondId).not.toBe(firstId);
  expect(hub.store.endpoint(firstId)?.revokedAt).not.toBeNull();
  expect(hub.store.endpoint(secondId)?.name).toBe(DEVICE);
  let last = capped;
  for (let i = 0; i < 13 && last.status !== 429; i++) last = await register(challenge);
  expect(last.status).toBe(429);
  writeFileSync(join(hub.dir, "hold.json"), JSON.stringify({ since: new Date(now).toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
  await expect.poll(async () => ((await (await fetch(`${hub.base}/api/health`, { headers: { cookie: `__Host-morndo=${cookie}` } })).json()) as { held?: unknown }).held, { timeout: 4000 }).toBe(true);
  const held = await fetch(`${hub.base}/api/cockpit/auth/sheet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: STATE, deviceName: DEVICE, codeChallenge: challenge, codeChallengeMethod: "S256" }) });
  expect(held.status).toBe(503);
  expect(held.headers.get("retry-after")).toBe("1");
  const problem: unknown = await held.json();
  expect(stringField(problem, "code")).toBe("unavailable");
  expect(validate("ApiError", problem).ok).toBe(true);
});
