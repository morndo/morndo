import { createHmac } from "node:crypto";
import type { LaneUsage } from "@morndo/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ObservationService } from "../src/application/observation-service.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const HOUR = 3_600_000;
const ACCOUNT = "seat-plum";
const EMAIL = "plum@example.test";
let now: number;
let hub: InProcessHub;
let worker: string;
let secondNode: boolean;
let observation: ObservationService;

beforeEach(async () => {
  now = 1_800_000_000_000;
  secondNode = false;
  observation = new ObservationService({
    async listWorkers() {
      return [
        { id: "node-plum.aaaaaaaa.1", name: "builder", location: "sample", node: "node-plum", offline: false },
        ...(secondNode ? [{ id: "node-lime.bbbbbbbb.1", name: "builder", location: "sample", node: "node-lime", offline: false }] : []),
      ];
    },
    async captureMany() { return new Map(); },
  }, 1000, () => now);
  await observation.poll();
  hub = await startInProcessHub({
    now: () => now, observation,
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

async function report({ lane = "builder", account = ACCOUNT, token = worker, session = "session-plum", used = 80, weekly = 40 }:
  { lane?: string; account?: string; token?: string; session?: string; used?: number; weekly?: number | null } = {}) {
  const response = await fetch(`${hub.base}/api/agent/usage`, {
    method: "POST",
    headers: { ...headers(token, lane, account), "content-type": "application/json" },
    body: JSON.stringify({
      session_id: session,
      rate_limits: {
        five_hour: { used_percentage: used, resets_at: (now + HOUR) / 1000 },
        ...(weekly === null ? {} : { seven_day: { used_percentage: weekly, resets_at: (now + 24 * HOUR) / 1000 } }),
      },
    }),
  });
  expect(response.status).toBe(200);
}

async function reading(windows: { id: string; used_percent: number; length_mins: number; resets_at?: number }[]) {
  const response = await hub.post("/api/agent/usage/readings", {
    source: "app-server", captured_at: now / 1000, windows,
  }, headers(worker, "builder", ACCOUNT));
  expect(response.status).toBe(200);
}

const opaque = (token: string, ...parts: string[]) =>
  createHmac("sha256", token).update(JSON.stringify(parts)).digest("hex").slice(0, 16);

const get = (token?: string, lane?: string, account?: string) =>
  fetch(`${hub.base}/api/agent/usage/mine`, { headers: headers(token, lane, account) });

async function mine(lane = "builder", account?: string, token = worker) {
  const response = await get(token, lane, account);
  expect(response.status, "usage mine should answer a live agent").toBe(200);
  return await response.json() as LaneUsage;
}

describe("GET /api/agent/usage/mine", () => {
  it("returns the caller's own account windows using the lane header even for a manager token", async () => {
    await report();
    await report({ lane: "reviewer", account: "seat-lime", used: 30 });
    const manager = hub.agents.issue("lead", "manager").secret;
    expect(await mine("builder", undefined, manager)).toEqual({
      known: true, seat: opaque(manager, "morndo-lane-usage-seat", ACCOUNT),
      windows: [
        { id: opaque(manager, "morndo-lane-usage-window", ACCOUNT, "five_hour"), title: "5-hour", leftPercent: 20, renewsAt: now + HOUR, level: "warning", measuredAt: now, stale: false },
        { id: opaque(manager, "morndo-lane-usage-window", ACCOUNT, "seven_day"), title: "Weekly", leftPercent: 60, renewsAt: now + 24 * HOUR, level: "ok", measuredAt: now, stale: false },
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
      known: false, reason: "no_account", windows: [],
    });
  });

  it("uses the node's only account for a lane without a record", async () => {
    await report();
    expect(await mine("empty")).toMatchObject({ known: true, windows: [{ leftPercent: 20 }, { leftPercent: 60 }] });
  });

  it("refuses an unseen account header instead of giving the node's only account", async () => {
    await report();
    expect(await mine("empty", "seat-unseen")).toEqual({ known: false, reason: "no_account", windows: [] });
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
        { title: "5-hour", leftPercent: null, renewsAt: null, level: null, measuredAt: null, stale: false },
        { title: "Weekly", leftPercent: 60, level: "ok" },
      ],
    });
  });

  it("marks a stale reading", async () => {
    await report();
    const measuredAt = now;
    now += 11 * 60_000;
    expect(await mine()).toMatchObject({ windows: [{ leftPercent: 20, measuredAt, stale: true }, { leftPercent: 60, measuredAt, stale: true }] });
  });

  it("reports backAt for an account blocked by a limit", async () => {
    await report();
    const backAt = now + HOUR;
    expect(hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" })).toMatchObject({ ok: true });
    expect(await mine()).toMatchObject({ backAt });
  });

  it("treats a default back time as unknown while keeping the seat's internal timer", async () => {
    await report({ used: 100 });
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt: null, at: now, by: "builder" });
    const stored = hub.store.usageSeat(ACCOUNT);
    expect(stored?.record).toMatchObject({ state: "out", backAt: now + HOUR });
    expect(await mine()).toMatchObject({ backAt: null });
    expect(hub.store.usageSeat(ACCOUNT)).toEqual(stored);
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt: now + HOUR, at: now, by: "builder" });
    expect(await mine()).toMatchObject({ backAt: now + HOUR });
  });

  it("keeps a pool block even after fresh headroom in every window", async () => {
    const backAt = now + HOUR;
    hub.usage.poolSeat({ account: ACCOUNT, action: "set", state: "out", backAt, at: now, by: "pool-bot" });
    now += 1000;
    await report();
    expect(await mine()).toMatchObject({ backAt });
  });

  it("keeps a weekly block when only the short window has a measurement", async () => {
    await report({ weekly: null });
    await reading([{ id: "seven_day", length_mins: 10080, used_percent: 100, resets_at: now / 1000 + 60 }]);
    const backAt = now + HOUR;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" });
    expect(hub.store.usageSeat(ACCOUNT)?.record.windowId).toBe("seven_day");
    now += 61_000;
    await report({ weekly: null });
    const answer = await mine();
    expect(answer.windows[1]?.leftPercent).toBeNull();
    expect(answer).toMatchObject({ backAt });
    now += 1000;
    await report();
    expect(await mine()).not.toHaveProperty("backAt");
  });

  it("requires every window when the hit named none", async () => {
    const backAt = now + HOUR;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" });
    now += 1000;
    await report({ weekly: null });
    expect(await mine()).toMatchObject({ backAt });
    now += 1000;
    await report();
    expect(await mine()).not.toHaveProperty("backAt");
  });

  it("shows the reported back time even when a later default extends the seat", async () => {
    await report();
    const backAt = now + 10 * 60_000;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" });
    now += 1000;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt: null, at: now, by: "builder" });
    expect(await mine()).toMatchObject({ backAt });
    now = backAt;
    expect(await mine()).toMatchObject({ backAt: null });
  });

  it("omits a block after all reported windows show fresh headroom, without clearing the seat", async () => {
    await report({ used: 100, weekly: 100 });
    const backAt = now + HOUR;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" });
    const stored = hub.store.usageSeat(ACCOUNT);
    now += 1000;
    await report({ used: 80, weekly: null });
    expect(await mine()).toMatchObject({ backAt });
    now += 1000;
    await report({ used: 80, weekly: 90 });
    expect(await mine()).not.toHaveProperty("backAt");
    expect(hub.store.usageSeat(ACCOUNT)).toEqual(stored);
    now += 1000;
    hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" });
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
      body: JSON.stringify({ session_id: "session-plum", limits: [{ label: `private-label ${ACCOUNT} ${EMAIL}`, used_percentage: 80 }] }),
    });
    expect(response.status).toBe(200);
    const answer = JSON.stringify(await mine());
    expect(answer).not.toContain(ACCOUNT);
    expect(answer).not.toContain(EMAIL);
    expect(answer).not.toContain("private-label");
  });

  it("reports the renewed short window as fresh and the retained weekly window as stale", async () => {
    const first = now;
    await report({ used: 90, weekly: 60 });
    now += HOUR + 1000;
    await report({ used: 93, weekly: null });
    const result = await mine();
    expect(result.windows).toMatchObject([
      { title: "5-hour", leftPercent: 7, measuredAt: now, stale: false },
      { title: "Weekly", leftPercent: 40, measuredAt: first, stale: true },
    ]);
    expect(result).not.toHaveProperty("measuredAt");
    expect(result).not.toHaveProperty("stale");
  });

  it("keeps the selected collector reading's own time and staleness", async () => {
    await report();
    now += 1000;
    const first = now;
    await reading([{ id: "seven_day", length_mins: 10080, used_percent: 60 }]);
    now += 20 * 60_000;
    await report({ used: 93, weekly: null });
    expect((await mine()).windows).toMatchObject([
      { leftPercent: 7, measuredAt: now, stale: false },
      { leftPercent: 40, measuredAt: first, stale: true },
    ]);
  });

  it("keeps a named window's identity when another sorts first and gives both their cadence title", async () => {
    const later = { id: "pear-private-limit", used_percent: 90, length_mins: 120 };
    await report();
    await reading([later]);
    const first = (await mine()).windows[2]!;
    now += 1000;
    await reading([{ ...later, id: "apple-private-limit", used_percent: 95 }, later]);
    const result = await mine();
    expect(result.windows.slice(2)).toMatchObject([
      { id: opaque(worker, "morndo-lane-usage-window", ACCOUNT, "named:apple-private-limit"), title: "2-hour window", leftPercent: 5 },
      { id: first.id, title: "2-hour window", leftPercent: 10 },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/apple-private-limit|pear-private-limit/);
  });

  it("derives private seat and window identities from the caller token, and changes them after an account move", async () => {
    const alternate = hub.agents.issue("second-crew", "worker").secret;
    await report();
    const first = await mine();
    expect(first).toMatchObject({
      seat: opaque(worker, "morndo-lane-usage-seat", ACCOUNT),
      windows: [
        { id: opaque(worker, "morndo-lane-usage-window", ACCOUNT, "five_hour") },
        { id: opaque(worker, "morndo-lane-usage-window", ACCOUNT, "seven_day") },
      ],
    });
    expect(await mine()).toEqual(first);
    const otherCaller = await mine("builder", undefined, alternate);
    expect(otherCaller).toMatchObject({ seat: opaque(alternate, "morndo-lane-usage-seat", ACCOUNT) });
    expect(otherCaller.windows[0]?.id).not.toBe(first.windows[0]?.id);
    now += 1000;
    await report({ account: "seat-lime", used: 95 });
    const after = await mine();
    expect(after).toMatchObject({ seat: opaque(worker, "morndo-lane-usage-seat", "seat-lime"), windows: [{ leftPercent: 5 }, { leftPercent: 60 }] });
    expect(after.windows[0]?.id).not.toBe(first.windows[0]?.id);
    expect(JSON.stringify([first, otherCaller, after])).not.toMatch(/seat-plum|seat-lime|plum@example\.test|session-plum/);
  });

  it("refuses a lane listed on two nodes without picking the first", async () => {
    await report();
    expect(await mine()).toMatchObject({ known: true });
    secondNode = true;
    await observation.poll();
    expect(observation.snapshot().workers.filter(w => w.name === "builder")).toHaveLength(2);
    expect(await mine()).toMatchObject({ known: false, reason: "ambiguous", windows: [] });
  });

  it("returns an unknown back time while a limit still blocks after its back time", async () => {
    await report();
    const backAt = now + 60_000;
    expect(hub.usage.noteLimit({ account: ACCOUNT, kind: "usage_limit", backAt, at: now, by: "builder" })).toMatchObject({ ok: true });
    now = backAt + 1000;
    expect(await mine()).toMatchObject({ backAt: null });
  });
});
