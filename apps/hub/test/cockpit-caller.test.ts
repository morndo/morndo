// The cockpit caller check (H4.1). Errors are ApiError, never the web's `{error}` body. `?as=` is refused.
// A POST with no Origin still reaches this check: the branch sits before the hub's Origin rule.
import { afterEach, describe, expect, it } from "vitest";
import { commandErrors } from "@morndo/cockpit-api";
import { expectApiError, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(): Promise<InProcessHub> {
  const started = await startInProcessHub();
  close = () => started.close();
  return started;
}

describe("cockpit caller", () => {
  it("refuses a cockpit read with no cookie as 401 ApiError", async () => {
    const started = await hub();
    const got = await readCockpit(started, "/api/cockpit/workspace", null);
    expect(got.status).toBe(401);
    expectApiError(401, got.body);
  });

  it("refuses a revoked device as 401 ApiError", async () => {
    const started = await hub();
    const cookie = await signedCookie(started);
    const who = started.access.authenticate(cookie, false);
    if (!who) throw new Error("paired cookie did not authenticate");
    started.access.revoke(who.endpoint.id);
    const web = await fetch(`${started.base}/api/me`, { headers: { cookie: `__Host-morndo=${cookie}` } });
    if (web.status !== 401) throw new Error("revoke did not sign the device out");
    const got = await readCockpit(started, "/api/cockpit/workspace", cookie);
    expect(got.status).toBe(401);
    expectApiError(401, got.body);
  });

  it("refuses ?as= as 400 ApiError", async () => {
    const started = await hub();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/workspace?as=lea", cookie);
    expect(got.status).toBe(400);
    expectApiError(400, got.body);
  });

  it("answers an unknown cockpit route as 404 ApiError", async () => {
    const started = await hub();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/sample-missing", cookie);
    expect(got.status).toBe(404);
    expectApiError(404, got.body);
  });

  it("a POST with no Origin and no cookie reaches the cockpit caller check", async () => {
    const started = await hub();
    const command = { type: "lane.file", text: "Look at the logs." };
    expect(commandErrors(command)).toEqual([]);
    const got = await readCockpit(started, "/api/cockpit/actions", null, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(command),
    });
    expect(got.status).toBe(401);
    expectApiError(401, got.body);
  });
});
