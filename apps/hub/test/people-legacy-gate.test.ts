import { expect, it } from "vitest";
import { cockpit } from "./helpers/app-auth.ts";
import { browserHeaders, makeFixtureMember } from "./helpers/people.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

// The fixture deliberately leaves optional ports unwired. A route's normal 404 still shows it reached its own handler.
const LEGACY = [
  ["GET", "/api/chats", 404], ["POST", "/api/workers/field-worker/send", 404],
  ["GET", "/api/board", 200], ["GET", "/api/escalations", 200], ["GET", "/api/usage", 200],
  ["GET", "/api/engines", 404], ["GET", "/api/connections", 404], ["GET", "/api/secrets", 404],
  ["POST", "/api/uploads", 415], ["GET", "/api/files/aa000000000000000000000000000001", 404],
  ["POST", "/api/devices/add", 200], ["GET", "/api/policy", 200], ["GET", "/api/push/key", 200],
  ["GET", "/api/updates", 404], ["POST", "/api/memory/notes/N-1/approval-code", 404],
  ["GET", "/api/transcriptions/fixture", 404], ["GET", "/api/never-a-route", 404],
] as const;

async function expectLegacy(hub: InProcessHub, cookie: string, member: boolean) {
  const results = await Promise.all(LEGACY.map(async ([method, path, ownerStatus]) => [
    path, (await cockpit(hub, path, browserHeaders(cookie), method, method === "POST" ? {} : undefined)).status, member ? 403 : ownerStatus,
  ]));
  expect(results.map(([path, actual]) => [path, actual])).toEqual(results.map(([path, , expected]) => [path, expected]));
}

it("a member's session gets 403 on every legacy route outside the allowlist", async () => {
  const hub = await startInProcessHub();
  try {
    const { cookie } = await makeFixtureMember(hub);
    await expectLegacy(hub, cookie, true);
    for (const path of ["/api/me", "/api/devices", "/api/identity"]) {
      expect((await cockpit(hub, path, browserHeaders(cookie))).status, path).toBe(200);
    }
    expect((await cockpit(hub, "/api/stepup/options", browserHeaders(cookie), "POST", {})).status).toBe(200);
    expect((await cockpit(hub, "/api/logout", browserHeaders(cookie), "POST", {})).status).toBe(200);
  } finally { await hub.close(); }
});

it("a member cannot open /api/feed, /api/terminal or /api/desktop", async () => {
  const hub = await startInProcessHub();
  try {
    const { cookie } = await makeFixtureMember(hub);
    const attempts = await Promise.all(["/api/feed", "/api/terminal?pane=%251", "/api/desktop"].map(async path => {
      try { (await hub.socket(path, cookie)).terminate(); return [path, "opened"]; }
      catch (error) { return [path, (error as Error).message]; }
    }));
    expect(attempts.map(([, result]) => result)).toEqual(Array<string>(3).fill("upgrade refused: 403"));
  } finally { await hub.close(); }
});

it("the owner's session reaches every legacy route as before", async () => {
  const hub = await startInProcessHub();
  try { await expectLegacy(hub, await hub.cookie(), false); }
  finally { await hub.close(); }
});
