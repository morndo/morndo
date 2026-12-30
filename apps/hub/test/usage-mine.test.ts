import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const HOUR = 3_600_000;
const ACCOUNT = "seat-plum";
const EMAIL = "plum@example.test";
let now: number;
let hub: InProcessHub;
let worker: string;

beforeEach(async () => {
  now = 1_800_000_000_000;
  hub = await startInProcessHub({
    now: () => now,
    laneNode: lane => ["builder", "reviewer", "empty"].includes(lane) ? "node-plum" : null,
    profiles: () => new Map([[ACCOUNT, { email: EMAIL, org: "team", plan: "Example Plan" }]]),
  });
  worker = hub.agents.issue("crew", "worker").secret;
});
afterEach(async () => { await hub.close(); });

const headers = (token?: string, lane?: string, account?: string) => ({
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  ...(lane ? { "x-morndo-lane": lane } : {}),
  ...(account ? { "x-morndo-account": account } : {}),
});

async function report({ lane = "builder", account = ACCOUNT, token = worker, session = "session-plum", used = 80 } = {}) {
  const response = await fetch(`${hub.base}/api/agent/usage`, {
    method: "POST",
    headers: { ...headers(token, lane, account), "content-type": "application/json" },
    body: JSON.stringify({
      session_id: session,
      rate_limits: {
        five_hour: { used_percentage: used, resets_at: (now + HOUR) / 1000 },
        seven_day: { used_percentage: 40, resets_at: (now + 24 * HOUR) / 1000 },
      },
    }),
  });
  expect(response.status).toBe(200);
}

const get = (token?: string, lane?: string, account?: string) =>
  fetch(`${hub.base}/api/agent/usage/mine`, { headers: headers(token, lane, account) });

async function mine(lane = "builder", account?: string, token = worker) {
  const response = await get(token, lane, account);
  expect(response.status, "usage mine should answer a live agent").toBe(200);
  return response.json();
}

describe("GET /api/agent/usage/mine", () => {
  it("returns the caller's own account windows using the lane header even for a manager token", async () => {
    await report();
    await report({ lane: "reviewer", account: "seat-lime", used: 30 });
    const manager = hub.agents.issue("lead", "manager").secret;
    expect(await mine("builder", undefined, manager)).toEqual({
      known: true, measuredAt: now, stale: false,
      windows: [
        { title: "5-hour", leftPercent: 20, renewsAt: now + HOUR, level: "warning" },
        { title: "Weekly", leftPercent: 60, renewsAt: now + 24 * HOUR, level: "ok" },
      ],
    });
  });

  it("requires a token", async () => {
    expect((await get(undefined, "builder")).status).toBe(401);
  });

  it.each(["worker", "manager"] as const)("requires a lane for a live %s token", async role => {
    const token = hub.agents.issue("caller", role).secret;
    expect((await get(token)).status).toBe(400);
  });

  it("returns unknown for a lane without a record or a unique fallback account", async () => {
    await report();
    await report({ lane: "reviewer", account: "seat-lime" });
    expect(await mine("empty")).toEqual({
      known: false, reason: "no_account", measuredAt: null, stale: false, windows: [],
    });
  });

  it("uses the node's only account for a lane without a record", async () => {
    await report();
    expect(await mine("empty")).toMatchObject({ known: true, windows: [{ leftPercent: 20 }, { leftPercent: 60 }] });
  });

  it("allows a known account on the same node as a fallback header for a lane without a record", async () => {
    await report();
    await report({ lane: "reviewer", account: "seat-lime", used: 30 });
    expect(await mine("empty", "seat-lime")).toMatchObject({ known: true, windows: [{ leftPercent: 70 }, { leftPercent: 60 }] });
  });

  it("reports ambiguity when two tokens disagree even with a header and a third lane fallback", async () => {
    await report();
    const other = hub.agents.issue("second-crew", "worker").secret;
    await report({ account: "seat-lime", token: other, session: "session-lime" });
    await report({ lane: "reviewer", account: "seat-pear" });
    expect(await mine("builder", "seat-pear")).toMatchObject({ known: false, reason: "ambiguous", windows: [] });
  });

  it("ignores a header naming another account than the lane record", async () => {
    await report();
    await report({ lane: "reviewer", account: "seat-lime", used: 95 });
    expect(await mine("builder", "seat-lime"), "the lane record must win over the header")
      .toMatchObject({ known: true, windows: [{ leftPercent: 20 }, { leftPercent: 60 }] });
  });

  it("makes a window past its renewal unknown", async () => {
    await report();
    now += HOUR + 1000;
    expect(await mine(), "a passed renewal must hide the old percentage").toMatchObject({
      known: true,
      windows: [
        { title: "5-hour", leftPercent: null, renewsAt: null, level: null },
        { title: "Weekly", leftPercent: 60, level: "ok" },
      ],
    });
  });

  it("marks a stale reading", async () => {
    await report();
    const measuredAt = now;
    now += 11 * 60_000;
    expect(await mine()).toMatchObject({ measuredAt, stale: true, windows: [{ leftPercent: 20 }, { leftPercent: 60 }] });
  });

  it("reports backAt for an account blocked by a limit", async () => {
    await report();
    const backAt = now + HOUR;
    expect(hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" })).toMatchObject({ ok: true });
    expect(await mine()).toMatchObject({ backAt });
  });

  it("keeps the account name and profile mail address out of the serialized answer", async () => {
    await report();
    const answer = JSON.stringify(await mine());
    expect(answer).not.toContain(ACCOUNT);
    expect(answer).not.toContain(EMAIL);
  });

  it("keeps another lane's session out of the serialized answer even on the same account", async () => {
    await report();
    await report({ lane: "reviewer", session: "session-private" });
    const answer = JSON.stringify(await mine());
    expect(answer).not.toContain("session-private");
    expect(answer).not.toContain("reviewer");
  });

  it("keeps identifying text supplied as a named window out of the serialized answer", async () => {
    const response = await fetch(`${hub.base}/api/agent/usage`, {
      method: "POST",
      headers: { ...headers(worker, "builder", ACCOUNT), "content-type": "application/json" },
      body: JSON.stringify({ session_id: "session-plum", limits: [{ label: `${ACCOUNT} ${EMAIL}`, used_percentage: 80 }] }),
    });
    expect(response.status).toBe(200);
    const answer = JSON.stringify(await mine());
    expect(answer).not.toContain(ACCOUNT);
    expect(answer).not.toContain(EMAIL);
  });
});
