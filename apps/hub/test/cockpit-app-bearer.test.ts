// The device bearer on the cockpit (H3.5). Same session checks as the cookie. No Origin. Background reads stay quiet.
import { afterEach, describe, expect, it } from "vitest";
import { STAY_CHOICES } from "@morndo/domain";
import { hashSecret } from "../src/application/access-service.ts";
import {
  DEVICE, cockpit, exchange, issuedCode, openBearerFeed, phoneEndpoint, problemCode, stringField,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(now?: () => number): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(now ? { now } : {}) });
  close = () => started.close();
  return started;
}

async function tokenOf(started: InProcessHub): Promise<string | null> {
  const phone = phoneEndpoint(started, await started.cookie());
  const issued = await issuedCode(started, phone?.credential.id ?? "cred-missing", "state-north-annex");
  const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
  return stringField(got.json, "token");
}

function seen(started: InProcessHub, token: string | null): number | null {
  if (!token) return null;
  return started.store.session(hashSecret(token))?.lastSeenAt ?? null;
}

describe("the app bearer", () => {
  it("a bearer opens a cockpit route with no cookie and no Origin", async () => {
    const started = await hub();
    const token = await tokenOf(started);
    const got = await cockpit(started, "/api/cockpit/workspace", { authorization: `Bearer ${token ?? "missing"}` });
    expect(got.status, "a bearer opens the cockpit without a cookie or an Origin").toBe(200);
  });

  it("a bearer opens the cockpit feed socket with no cookie and no Origin", async () => {
    const started = await hub();
    const token = await tokenOf(started);
    const feed = await openBearerFeed(started, token ?? "missing");
    feed.ws?.close();
    expect(feed.open, "a bearer opens the cockpit feed without an Origin").toBe(true);
  });

  it("a bearer read with x-morndo-background does not touch the session", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(() => now);
    const token = await tokenOf(started);
    const before = seen(started, token);
    now += 61_000;
    const background = await cockpit(started, "/api/cockpit/workspace", {
      authorization: `Bearer ${token ?? "missing"}`, "x-morndo-background": "1",
    });
    const afterBackground = seen(started, token);
    now += 61_000;
    const foreground = await cockpit(started, "/api/cockpit/workspace", { authorization: `Bearer ${token ?? "missing"}` });
    const afterForeground = seen(started, token);
    expect({
      background: background.status,
      foreground: foreground.status,
      backgroundTouched: before !== null && afterBackground !== before,
      foregroundTouched: afterBackground !== null && afterForeground !== afterBackground,
    }, "a background bearer read leaves the session's last seen time unchanged").toEqual({
      background: 200,
      foreground: 200,
      backgroundTouched: false,
      foregroundTouched: true,
    });
  });

  it("a bad bearer on a cockpit route is 401 unauthorized", async () => {
    const started = await hub();
    const got = await cockpit(started, "/api/cockpit/workspace", { authorization: "Bearer not-a-device-token" });
    expect({ status: got.status, code: problemCode(got.json) }, "a bad bearer is unauthorized").toEqual({
      status: 401, code: "unauthorized",
    });
  });

  it("a bad bearer on the feed socket is 401 unauthorized", async () => {
    const started = await hub();
    const feed = await openBearerFeed(started, "not-a-device-token");
    expect({ status: feed.status, code: feed.code }, "a bad bearer on the feed socket is unauthorized").toEqual({
      status: 401, code: "unauthorized",
    });
  });

  it("an expired bearer is 401 unauthorized", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(() => now);
    const token = await tokenOf(started);
    now += STAY_CHOICES["7d"].idle;
    const got = await cockpit(started, "/api/cockpit/workspace", { authorization: `Bearer ${token ?? "missing"}` });
    expect({ status: got.status, code: problemCode(got.json) }, "an expired bearer is unauthorized").toEqual({
      status: 401, code: "unauthorized",
    });
  });
});
