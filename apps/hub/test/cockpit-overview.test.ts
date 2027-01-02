import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { OverviewProject, OverviewPut, OverviewSheet } from "@morndo/cockpit-api";
import { createValidator, validateWith } from "../../../packages/cockpit-api/src/validate.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../../board-cli/src/cli.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { GrantTables } from "../src/adapters/grant-tables.ts";
import { log } from "../src/adapters/log.ts";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { expectApiError, openFeed, readCockpit } from "./helpers/cockpit.ts";
import { makeFixtureMember, PERSON } from "./helpers/people.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const ROUTE = "/api/cockpit/overview";
const AGENT_ROUTE = "/api/agent/overview";
const AT = "2026-10-04T13:00:00+02:00";
const DAY = "2026-10-04";
const PROJECT_ID = "folding-kites";
const TOPIC_ID = "kite-workshop";

let hub: InProcessHub;
let manager: string;
let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "morndo-test-overview-"));
  hub = await startInProcessHub({ dataDir: dir, now: () => Date.parse(AT) });
  manager = hub.agents.issue("Sample Manager", "manager").secret;
});
afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

function project(id = PROJECT_ID, topicId: string | null = TOPIC_ID): OverviewProject {
  return {
    id, topicId, name: "Folding Kites", at: AT, health: { state: "ok", word: "Steady" },
    line: "The paper folds held.", next: { day: DAY, word: "Wind test" },
    counts: { live: 1, dated: 1, undated: 0 }, strip: [{ state: "live", share: 1 }],
    steps: ["Cut"], parts: [{ name: "Sail", line: "Test sail dried.", step: 1, day: null, word: "Dry", state: "calm" }],
    holds: [{ who: "Workshop", what: "The drying rack is occupied." }],
    done: [{ what: "Frame", line: "The frame held its shape.", at: AT }],
    numbers: [{ label: "Frames", value: "2", sub: "Test batch" }],
  };
}

function sheet(): OverviewSheet & { shippedSince: string } {
  return {
    at: AT, lede: "The workshop had a steady day.", projects: [project()],
    burns: [{ project: PROJECT_ID, title: "Short cord", detail: "The spool ran out.", at: AT }],
    shippedSince: AT,
    shipped: [{ project: PROJECT_ID, text: "The first sail dried.", at: AT }],
    work: { zone: "Europe/Paris", providers: [{ provider: "Sample Engine", days: [{ date: DAY, hours: [...Array(14).fill(0), ...Array(10).fill(null)] }] }] },
  };
}

function put(body: unknown = { expectedVersion: 0, sheet: sheet() }, token: string | null = manager, cookie: string | null = null, dry = false) {
  return readCockpit(hub, ROUTE + (dry ? "?dry=1" : ""), cookie, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-morndo-lane": "manager",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function readAsManager() {
  return readCockpit(hub, AGENT_ROUTE, null, { headers: { authorization: `Bearer ${manager}` } });
}

function replace(body: OverviewPut, path: string, value: unknown): void {
  const keys = path.slice(1).split("/");
  const field = keys.pop()!;
  const parent = keys.reduce((record, key) => record[key] as Record<string, unknown>, body as unknown as Record<string, unknown>);
  if (value === undefined) delete parent[field];
  else parent[field] = value;
}

function addTopic(id: string) {
  hub.store.db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
    VALUES (?, 'dev', 'project', 'Kite Workshop', 'file', '', 1, 0, 'owner', 'person')`).run(id);
}

it("returns a null sheet to signed-in readers and the Manager before the first write", async () => {
  expect(await readCockpit(hub, ROUTE, await hub.cookie())).toEqual({ status: 200, body: { sheet: null } });
  expect(await readAsManager()).toEqual({ status: 200, body: { sheet: null } });
  expect((await readCockpit(hub, ROUTE, null)).status).toBe(401);
});

it("accepts only the unscoped Manager agent token", async () => {
  const worker = hub.agents.issue("Sample Lane", "worker");
  const pool = hub.agents.issue("Sample Pool", "manager", ["usage-pool"]);
  const revoked = hub.agents.issue("Sample Revoked", "manager");
  hub.agents.revoke(revoked.token.id);
  const owner = await hub.cookie();
  const member = await makeFixtureMember(hub, "active");
  for (const [token, cookie, status] of [
    [null, null, 401], [null, owner, 401], [null, member.cookie, 401],
    [worker.secret, null, 403], [pool.secret, null, 403], [revoked.secret, null, 401],
  ] as const) {
    expect((await put(undefined, token, cookie)).status).toBe(status);
  }
  expect(await put()).toEqual({ status: 200, body: { version: 1 } });
});

it("refuses agent overview reads from worker, scoped, outside, and revoked tokens", async () => {
  const worker = hub.agents.issue("Sample Lane", "worker");
  const scoped = hub.agents.issue("Sample Pool", "manager", ["usage-pool"]);
  const outside = hub.agents.issue("Sample Outside", "manager", ["outside"]);
  const revoked = hub.agents.issue("Sample Revoked", "manager");
  hub.agents.revoke(revoked.token.id);
  expect((await put()).status).toBe(200);
  for (const [token, status] of [[worker, 403], [scoped, 403], [outside, 403], [revoked, 401]] as const) {
    expect(await readCockpit(hub, AGENT_ROUTE, null, { headers: {
      authorization: `Bearer ${token.secret}`, "x-morndo-lane": "sample-lane",
    } })).toMatchObject({ status, body: { status } });
  }
});

it("filters by current topic grants and changes the ETag when access is withdrawn", async () => {
  const otherTopic = "paper-workshop";
  addTopic(TOPIC_ID);
  addTopic(otherTopic);
  const owner = await hub.cookie();
  const guest = await makeFixtureMember(hub, "active");
  const whole = sheet();
  for (const entry of [project("paper-towers", otherTopic), project("loose-models", null), project("delta-kites")]) {
    whole.projects.push(entry);
    whole.burns.push({ project: entry.id, title: "Sample issue", detail: "A sample detail", at: AT });
    whole.shipped.push({ project: entry.id, text: "Sample delivery", at: AT });
  }
  const read = (etag?: string) => fetch(hub.base + ROUTE, { headers: {
    cookie: `__Host-morndo=${guest.cookie}`, ...(etag ? { "if-none-match": etag } : {}),
  } });
  const empty = await read();
  const emptyEtag = empty.headers.get("etag")!;
  expect(await empty.json()).toEqual({ sheet: null });
  expect((await put({ expectedVersion: 0, sheet: whole })).status).toBe(200);
  expect(await readCockpit(hub, ROUTE, owner)).toEqual({ status: 200, body: { version: 1, sheet: whole } });
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 1, sheet: whole } });
  expect((await read(emptyEtag)).status).toBe(304);

  const guestView = { ...whole, lede: null, work: { zone: "UTC", providers: [] } };
  const grants = new GrantTables(hub.store);
  grants.set(TOPIC_ID, PERSON.id, "view", "owner", 0);
  const response = await read();
  const etag = response.headers.get("etag")!;
  expect(etag).toBeTruthy();
  expect(await response.json()).toEqual({ sheet: {
    ...guestView, projects: [whole.projects[0], whole.projects[3]],
    burns: [whole.burns[0], whole.burns[3]], shipped: [whole.shipped[0], whole.shipped[3]],
  } });
  whole.lede = "The paper workshop has a new plan.";
  whole.projects[1]!.line = "The tower held its shape.";
  expect(await put({ expectedVersion: 1, sheet: whole })).toEqual({ status: 200, body: { version: 2 } });
  expect((await read(etag)).status).toBe(304);
  grants.set(otherTopic, PERSON.id, "all", "owner", 1);
  const allTopics = await readCockpit(hub, ROUTE, guest.cookie);
  expect(allTopics.body).toEqual({ sheet: {
    ...guestView, projects: [whole.projects[0], whole.projects[1], whole.projects[3]],
    burns: [whole.burns[0], whole.burns[1], whole.burns[3]],
    shipped: [whole.shipped[0], whole.shipped[1], whole.shipped[3]],
  } });
  grants.set(otherTopic, PERSON.id, "none", "owner", 2);
  grants.set(TOPIC_ID, PERSON.id, "none", "owner", 2);
  const after = await read(etag);
  expect(after.status).toBe(200);
  expect(after.headers.get("etag")).toBe(emptyEtag);
  expect(await after.json()).toEqual({ sheet: null });
});

it("does not overwrite the latest sheet when writes race or a version is stale", async () => {
  expect((await put()).status).toBe(200);
  const next = { ...sheet(), lede: "The next kites are ready." };
  const writes = [
    { expectedVersion: 1, sheet: next },
    { expectedVersion: 1, sheet: { ...next, lede: "The workshop is quiet." } },
  ];
  const results = await Promise.all(writes.map(input => put(input)));
  expect(results.map(result => result.status).sort((a, b) => a - b)).toEqual([200, 409]);
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 2, sheet: writes[results.findIndex(r => r.status === 200)]!.sheet } });
});

it("validates a dry run without saving anything or publishing a change", async () => {
  const feed = await openFeed(hub, "/api/cockpit/feed", await hub.cookie());
  expect((await put({ sheet: sheet() }, manager, null, true)).status).toBe(422);
  expect(await put(undefined, manager, null, true)).toEqual({ status: 200, body: { version: 1 } });
  expect(await readAsManager()).toEqual({ status: 200, body: { sheet: null } });
  expect(feed.messages.some(message => message.includes("overview.changed"))).toBe(false);
});

const invalid: [string, unknown][] = [
  ["/expectedVersion", -1], ["/sheet", null], ["/sheet/at", "2026-10-04T13:00:00"], ["/sheet/lede", 12],
  ["/sheet/projects", {}], ["/sheet/projects/0/id", ""], ["/sheet/projects/0/name", undefined],
  ["/sheet/projects/0/topicId", "INVALID ID"], ["/sheet/projects/0/at", "2026-02-31T12:00:00Z"],
  ["/sheet/projects/0/health/state", "green"], ["/sheet/projects/0/health/word", false],
  ["/sheet/projects/0/line", "Folds\tready"], ["/sheet/projects/0/next/day", "2026-02-31"],
  ["/sheet/projects/0/next/word", false], ["/sheet/projects/0/counts/live", 0.1],
  ["/sheet/projects/0/counts/dated", -1], ["/sheet/projects/0/counts/undated", "3"],
  ["/sheet/projects/0/strip/0/state", "ok"], ["/sheet/projects/0/strip/0/share", 1.01],
  ["/sheet/projects/0/steps/0", false], ["/sheet/projects/0/parts/0/name", 3],
  ["/sheet/projects/0/parts/0/line", "<img src=x>"], ["/sheet/projects/0/parts/0/step", 2],
  ["/sheet/projects/0/parts/0/day", "2026-13-01"], ["/sheet/projects/0/parts/0/word", false],
  ["/sheet/projects/0/parts/0/state", "done"], ["/sheet/projects/0/holds/0/who", {}],
  ["/sheet/projects/0/holds/0/what", "See http://example.test/kit"], ["/sheet/projects/0/done/0/what", 5],
  ["/sheet/projects/0/done/0/line", "[See](https://example.test)"], ["/sheet/projects/0/done/0/at", DAY],
  ["/sheet/projects/0/numbers/0/label", null], ["/sheet/projects/0/numbers/0/value", 20],
  ["/sheet/projects/0/numbers/0/sub", []], ["/sheet/burns/0/project", "missing-project"],
  ["/sheet/burns/0/title", null], ["/sheet/burns/0/detail", "See ftp://example.test"], ["/sheet/burns/0/at", DAY],
  ["/sheet/shipped/0/project", undefined], ["/sheet/shipped/0/text", "See javascript:void(0)"], ["/sheet/shipped/0/at", DAY],
  ["/sheet/work/zone", "Sample/Zone"], ["/sheet/work/providers/0/provider", ""],
  ["/sheet/work/providers/0/days/0/date", "yesterday"], ["/sheet/work/providers/0/days/0/hours", Array(23).fill(0)],
  ["/sheet/work/providers/0/days/0/hours/0", -1], ["/sheet/decision", "Sample choice"],
  ["/sheet/projects/0/next/order", "Sample instruction"], ["/sheet/projects/0/extra~field", true],
  ["/sheet/projects/0/holds/0/what", "api_token=sample-placeholder"], ["/sheet/burns/0/detail", "The spool\u0000ran out."],
  ["/sheet/shipped/0/text", "See https://sample-login@example.test/notes"],
  ["/sheet/projects", Array(21).fill(project())], ["/sheet/projects/0/steps", Array(7).fill("Fold")],
  ["/sheet/projects/0/parts", Array(31).fill(project().parts[0])],
  ["/sheet/projects/0/holds", Array(7).fill(project().holds[0])],
  ["/sheet/projects/0/done", Array(11).fill(project().done[0])],
  ["/sheet/projects/0/numbers", Array(7).fill(project().numbers[0])],
  ["/sheet/burns", Array(61).fill(sheet().burns[0])], ["/sheet/shipped", Array(61).fill(sheet().shipped[0])],
  ["/sheet/work/providers/0/days", Array(15).fill(sheet().work.providers[0]!.days[0])],
];

it("reports the exact JSON Pointer for invalid, missing, and unknown fields", async () => {
  for (const [field, value] of invalid) {
    const body = { expectedVersion: 0, sheet: sheet() };
    replace(body, field, value);
    expect(await put(body), field).toMatchObject({
      status: 422, body: { errors: [{ path: field.replace("~", "~0"), message: expect.any(String) }] },
    });
  }
  expect(await readAsManager()).toEqual({ status: 200, body: { sheet: null } });
});

function withField(path: string, value: unknown): OverviewPut {
  const body = { expectedVersion: 0, sheet: sheet() };
  replace(body, path, value);
  return body;
}

async function refusedAt(path: string, value: unknown): Promise<void> {
  expect(await put(withField(path, value))).toMatchObject({ status: 422, body: { errors: [{ path }] } });
}

it.each([["/sheet/lede", "\ud800"], ["/sheet/projects/0/steps/0", "\udfff"]])(
  "refuses an unpaired surrogate at %s", async (path, text) => {
    await refusedAt(path, text);
  },
);

it("preserves a paired surrogate through the overview read", async () => {
  const body = withField("/sheet/lede", "The first kite flew. \ud83e\ude81");
  expect(await put(body)).toEqual({ status: 200, body: { version: 1 } });
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 1, sheet: body.sheet } });
});

it.each(["+05:00", "-0430"])("refuses the offset %s as a work zone", async zone => {
  await refusedAt("/sheet/work/zone", zone);
});

it("allows six providers, 24 nullable hours per day, and values from zero to one hundred", async () => {
  const work = "/sheet/work/providers";
  const hours = work + "/0/days/0/hours";
  const day = { date: DAY, hours: [0, 100, 99.5, ...Array(21).fill(null)] };
  const providers = Array.from({ length: 6 }, (_, index) => ({
    provider: `Engine ${index}`, days: [day, { date: "2026-10-03", hours: null }],
  }));
  expect((await put(withField(work, providers), manager, null, true)).status).toBe(200);
  await refusedAt(work, [...providers, { provider: "Extra Engine", days: [] }]);
  await refusedAt(hours, [...day.hours, 0]);
  await refusedAt(hours, day.hours.slice(1));
  await refusedAt(hours + "/1", 100.001);
  await refusedAt(hours + "/0", -0.001);
});

it("requires future hours and future days to have no known values in the work zone", async () => {
  const path = "/sheet/work/providers/0/days";
  // At 13:00 Europe/Paris, the 13:00 slot has begun and the 14:00 slot is still future.
  const hours = [...Array(13).fill(null), 100, ...Array(10).fill(null)];
  const days = [{ date: DAY, hours }, { date: "2026-10-05", hours: null }];
  expect((await put(withField(path, days), manager, null, true)).status).toBe(200);
  const day = { expectedVersion: 0, sheet: sheet() };
  replace(day, path, days);
  replace(day, path + "/0/hours/14", 0);
  expect(await put(day)).toMatchObject({ status: 422, body: { errors: [{ path: path + "/0/hours/14" }] } });
  replace(day, path + "/0/hours/14", null);
  replace(day, path + "/1/hours", [0, ...Array(23).fill(null)]);
  expect(await put(day)).toMatchObject({ status: 422, body: { errors: [{ path: path + "/1/hours/0" }] } });
});

it("allows up to thirty strip segments and a total share at the tolerance boundary", async () => {
  const path = "/sheet/projects/0/strip";
  const strip = [{ state: "open", share: 0.9 }, { state: "live", share: 0.105 }, ...Array(28).fill({ state: "dated", share: 0 })];
  expect((await put(withField(path, strip), manager, null, true)).status).toBe(200);
  expect((await put(withField(path, [{ state: "open", share: 0.5 }]), manager, null, true)).status).toBe(200);
  await refusedAt(path, [...strip, { state: "dated", share: 0 }]);
  await refusedAt(path, [{ state: "open", share: 0.9 }, { state: "live", share: 0.105001 }]);
});

it("requires a zoned shippedSince and accepts rows at or after the same instant across offsets", async () => {
  const path = "/sheet/shippedSince";
  const at = "/sheet/shipped/0/at";
  for (const since of [AT, "2026-10-04T11:00:00Z", "2026-10-04T10:59:59.999999Z"]) {
    expect((await put(withField(path, since), manager, null, true)).status).toBe(200);
  }
  await refusedAt(path, undefined);
  await refusedAt(path, "2026-10-04T11:00:00");
  await refusedAt(at, "2026-10-04T12:59:59.999999+02:00");
  expect(await put(withField(path, "2026-10-04T11:00:00.000001Z"))).toMatchObject({
    status: 422, body: { errors: [{ path: at }] },
  });
});

it("orders an ISO leap second between the adjacent whole seconds", async () => {
  const leap = { ...sheet(), shippedSince: "2016-12-31T23:59:60Z" };
  leap.shipped[0]!.at = "2017-01-01T00:59:60+01:00";
  expect((await put({ expectedVersion: 0, sheet: leap }, manager, null, true)).status).toBe(200);
  leap.shipped[0]!.at = "2016-12-31T23:59:59.999999Z";
  expect(await put({ expectedVersion: 0, sheet: leap })).toMatchObject({
    status: 422, body: { errors: [{ path: "/sheet/shipped/0/at" }] },
  });
  leap.shipped[0]!.at = "2017-01-01T00:00:00Z";
  expect((await put({ expectedVersion: 0, sheet: leap }, manager, null, true)).status).toBe(200);
});

it("limits timestamps to 40 characters and compares fractions with trailing zeros", async () => {
  const at = "/sheet/shipped/0/at";
  const body = withField("/sheet/shippedSince", "2026-10-04T11:00:00.1234Z");
  const timestamp = "2026-10-04T11:00:00.1234" + "0".repeat(15);
  replace(body, at, timestamp + "Z");
  expect((await put(body, manager, null, true)).status).toBe(200);
  replace(body, "/sheet/shippedSince", timestamp + "Z");
  replace(body, at, "2026-10-04T11:00:00.1234Z");
  expect((await put(body, manager, null, true)).status).toBe(200);
  replace(body, at, timestamp + "0Z");
  expect(await put(body)).toMatchObject({ status: 422, body: { errors: [{ path: at }] } });
});

it("rejects duplicate project IDs and unknown references in both row lists", async () => {
  const whole = sheet();
  whole.projects.push(project("paper-towers", null));
  expect((await put({ expectedVersion: 0, sheet: whole }, manager, null, true)).status).toBe(200);
  whole.projects[1]!.id = PROJECT_ID;
  expect(await put({ expectedVersion: 0, sheet: whole })).toMatchObject({
    status: 422, body: { errors: [{ path: "/sheet/projects/1/id" }] },
  });
  await refusedAt("/sheet/burns/0/project", "absent");
  await refusedAt("/sheet/shipped/0/project", "absent");

  const longId = "k".repeat(80);
  const atLimit = { ...sheet(), projects: [project(longId)],
    burns: [{ ...sheet().burns[0]!, project: longId }], shipped: [{ ...sheet().shipped[0]!, project: longId }] };
  expect((await put({ expectedVersion: 0, sheet: atLimit }, manager, null, true)).status).toBe(200);
  for (const path of ["/sheet/projects/0/id", "/sheet/burns/0/project", "/sheet/shipped/0/project"]) {
    await refusedAt(path, longId + "k");
  }
});

const textFields: [string, number][] = [
  ["lede", 240], ["projects/0/name", 80], ["projects/0/health/word", 40], ["projects/0/line", 240],
  ["projects/0/next/word", 80], ["projects/0/steps/0", 80], ["projects/0/parts/0/name", 80],
  ["projects/0/parts/0/line", 240], ["projects/0/parts/0/word", 40], ["projects/0/holds/0/who", 80],
  ["projects/0/holds/0/what", 240], ["projects/0/done/0/what", 240], ["projects/0/done/0/line", 240],
  ["projects/0/numbers/0/label", 80], ["projects/0/numbers/0/value", 40], ["projects/0/numbers/0/sub", 240],
  ["burns/0/title", 80], ["burns/0/detail", 600], ["shipped/0/text", 240], ["work/providers/0/provider", 80],
];

it.each(textFields)("limits %s to %d Unicode characters", async (field, limit) => {
  const path = "/sheet/" + field;
  const text = "🪁".repeat(limit);
  expect((await put(withField(path, text), manager, null, true)).status).toBe(200);
  await refusedAt(path, text + "🪁");
});

it.each([
  "See https://example.test/kit", "See _https://example.test_", "See sample+kit://example.test", "See ://",
  "See news:sample.group", "See mailto:desk@example.test", "See data:text/plain,kites",
])("refuses a link in %s", async text => {
  await refusedAt("/sheet/projects/0/line", text);
});

it.each([
  "New prices: 47, 29 and 59 euros",
  "New prices: €47, €29 and €59",
  "New prices: 47 EUR, 29 EUR and 59 EUR",
  "waits for your answer",
  "[tap sample] yes",
  "The frame held at < 20 knots & the sail stayed dry.",
  "- See workshop.example.test and index.html",
  "1. Check _folds_, **sails**, and `rigging`",
  "Checks read &amp;, <!>, and 7 > 3.",
  "The kit is listed at //example.test/kit",
  "Data: ready. The count stayed < 12.",
  "Data: 3 rows",
  "Data:3 rows",
  "news: soon",
  "javascript: sample notes",
])("preserves plain project text %s", async (line) => {
  const body = withField("/sheet/projects/0/line", line);
  expect(await put(body)).toEqual({ status: 200, body: { version: 1 } });
  expect(await readCockpit(hub, ROUTE, await hub.cookie())).toEqual({
    status: 200, body: { version: 1, sheet: body.sheet },
  });
});

it("caps the sheet in UTF-8 bytes and leaves the version untouched", async () => {
  const value = { ...sheet(), lede: "" };
  value.projects = Array.from({ length: 20 }, (_, index) => ({
    ...project(index === 0 ? PROJECT_ID : `kite-${index}`),
    parts: Array.from({ length: 30 }, () => ({ ...project().parts[0]!, line: "" })),
  }));
  let remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(value));
  for (const project of value.projects) {
    for (const part of project.parts) {
      const bytes = Math.min(960, remaining);
      part.line = "🪁".repeat(Math.floor(bytes / 4)) + "a".repeat(bytes % 4);
      remaining -= bytes;
    }
  }
  expect(remaining).toBe(0);
  expect((await put({ expectedVersion: 0, sheet: { ...value, lede: value.lede + "a" } })).status).toBe(413);
  expect((await put({ expectedVersion: 0, sheet: value })).status).toBe(200);
  expect((await put({ expectedVersion: 1, sheet: { ...value, lede: "🪁" } })).status).toBe(413);
  expect((await readAsManager()).body).toMatchObject({ version: 1 });
});

it("refuses requests above the 1 KiB envelope allowance before parsing JSON", async () => {
  const response = await readCockpit(hub, ROUTE, null, {
    method: "PUT",
    headers: { authorization: `Bearer ${manager}`, "content-type": "application/json" },
    body: "[".repeat(256 * 1024 + 1024 + 1),
  });
  expect(response).toMatchObject({ status: 413, body: { code: "payloadTooLarge" } });
  expect(await readAsManager()).toEqual({ status: 200, body: { sheet: null } });
});

function damageLatest(clear: string | null) {
  const stored = clear === null ? "broken" : hub.store.seals.seal(clear, { table: "overview_sheets", row: "2", column: "sheet" });
  hub.store.db.prepare("UPDATE overview_sheets SET sheet = ? WHERE version = 2").run(stored);
}

for (const [fault, value] of [
  ["unopenable", null], ["invalid JSON", "Sample torn sheet"],
  ["odd projects", JSON.stringify({ ...sheet(), projects: {} })],
  ["odd nested row", JSON.stringify({ ...sheet(), projects: [null] })],
] as const) {
  it(`reports a cockpit error for the ${fault} latest sheet on both routes`, async () => {
    expect((await put()).status).toBe(200);
    expect((await put({ expectedVersion: 1, sheet: sheet() })).status).toBe(200);
    damageLatest(value);
    const guest = await makeFixtureMember(hub, "active");
    using errors = vi.spyOn(log, "error").mockImplementation(() => {});
    using warnings = vi.spyOn(log, "warn").mockImplementation(() => {});
    for (const response of [await readAsManager(), await readCockpit(hub, ROUTE, await hub.cookie()), await readCockpit(hub, ROUTE, guest.cookie)]) {
      expect(response.status).toBe(500);
      expectApiError(response.status, response.body);
      expect(JSON.stringify(response.body)).not.toContain("Sample torn sheet");
    }
    const calls = [...errors.mock.calls, ...warnings.mock.calls];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toEqual([expect.stringMatching(/overview/i)]);
  });

  it(`replaces the ${fault} latest sheet and invalidates even a reader losing their last project`, async () => {
    addTopic(TOPIC_ID);
    const guest = await makeFixtureMember(hub, "active");
    new GrantTables(hub.store).set(TOPIC_ID, PERSON.id, "view", "owner", 0);
    expect((await put()).status).toBe(200);
    expect((await put({ expectedVersion: 1, sheet: sheet() })).status).toBe(200);
    damageLatest(value);
    const replacement = sheet();
    replacement.projects[0]!.topicId = null;
    expect((await put({ expectedVersion: 1, sheet: replacement })).status).toBe(409);
    const feed = await openFeed(hub, "/api/cockpit/feed", guest.cookie);
    expect(await put({ expectedVersion: 2, sheet: replacement })).toEqual({ status: 200, body: { version: 3 } });
    expect(await readAsManager()).toEqual({ status: 200, body: { version: 3, sheet: replacement } });
    await expect.poll(() => feed.messages.filter(line => line.includes("overview.changed")).length).toBe(1);
  });
}

it.each([false, true])("push replaces a damaged sheet once unless another save wins (race=%s)", async race => {
  expect((await put()).status).toBe(200);
  expect((await put({ expectedVersion: 1, sheet: sheet() })).status).toBe(200);
  damageLatest(null);
  const replacement = { ...sheet(), lede: "The kites flew." };
  const calls: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const code = await run(["overview", "push", "-"], { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager }, {
    lane: async () => null, readFile: async () => JSON.stringify(replacement),
    fetch: async (url, init) => {
      calls.push(init!.method!);
      if (race && init?.method === "PUT") expect((await put({ expectedVersion: 2, sheet: sheet() })).status).toBe(200);
      return fetch(url, init);
    },
    out: line => output.push(line), err: line => errors.push(line),
  });
  expect(calls).toEqual(["GET", "PUT"]);
  expect(code).toBe(race ? 1 : 0);
  if (race) {
    expect(errors.join(" ")).toContain("The overview changed.");
    expect(output).toEqual([]);
  } else expect(output).toEqual(["The old sheet could not be read and was replaced with overview version 3."]);
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 3, sheet: race ? sheet() : replacement } });
});

it("keeps the committed version successful when overview publication fails", async () => {
  using publish = vi.spyOn(CockpitFeed.prototype, "publish").mockImplementationOnce(() => { throw new Error("Sample failure"); });
  expect(await put()).toEqual({ status: 200, body: { version: 1 } });
  expect(publish).toHaveBeenCalled();
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 1, sheet: sheet() } });
});

it("sends only projected changes live and on replay, rechecking the changed topics", async () => {
  const guest = await makeFixtureMember(hub, "active");
  const other = "paper-workshop";
  addTopic(TOPIC_ID);
  addTopic(other);
  const grants = new GrantTables(hub.store);
  grants.set(TOPIC_ID, PERSON.id, "view", "owner", 0);
  using resume = vi.spyOn(CockpitFeed.prototype, "resume");
  const feed = await openFeed(hub, "/api/cockpit/feed", guest.cookie);
  const source = resume.mock.contexts[0] as CockpitFeed;
  const value = sheet();
  value.projects.push(project("paper-towers", other));
  value.projects[0]!.strip[0]!.share = 0;
  const save = async (expectedVersion: number) => {
    expect((await put({ expectedVersion, sheet: value })).status).toBe(200);
  };
  await save(0);
  value.projects[1]!.line = "The tower held.";
  await save(1);
  value.lede = "A fresh plan.";
  await save(2);
  value.burns[0]!.detail = "The spool is full.";
  await save(3);
  const signedZero = JSON.stringify({ expectedVersion: 4, sheet: value }).replace('"share":0', '"share":-0');
  expect((await put(signedZero)).status).toBe(200);
  const pong = once(feed.ws, "pong");
  feed.ws.ping();
  await pong;
  const replay = () => source.resume(0, source.epoch, PERSON.id);
  const live = feed.messages.map(line => JSON.parse(line) as { type: string }).filter(frame => frame.type === "overview.changed");
  expect(live).toHaveLength(2);
  expect(replay()).toEqual(live);
  grants.set(other, PERSON.id, "view", "owner", 1);
  expect(replay()).toEqual(live);
  grants.set(TOPIC_ID, PERSON.id, "none", "owner", 2);
  expect(replay()).toEqual([]);
  value.projects.reverse();
  await save(5);
  expect(replay()).toEqual([]);
  grants.set(TOPIC_ID, PERSON.id, "view", "owner", 3);
  await save(6);
  value.projects.reverse();
  await save(7);
  expect(replay()).toHaveLength(3);
  expect(source.resume(0, source.epoch, "owner")).toHaveLength(8);
  grants.set(other, PERSON.id, "none", "owner", 4);
  expect(replay()).toEqual(live);
});

it("keeps the released Brief readable and sends a content-free overview feed frame after save", async () => {
  const owner = await hub.cookie();
  const guest = await makeFixtureMember(hub, "active");
  addTopic(TOPIC_ID);
  const briefPath = "/api/cockpit/brief";
  const before = await readCockpit(hub, briefPath, owner);
  const oldSchema: unknown = JSON.parse(readFileSync(new URL("../../../packages/cockpit-api/schema/released/1.json", import.meta.url), "utf8"));
  const oldReader = createValidator(oldSchema);
  const feedPath = "/api/cockpit/feed";
  using resume = vi.spyOn(CockpitFeed.prototype, "resume");
  const full = await openFeed(hub, feedPath, owner);
  const scoped = await openFeed(hub, feedPath, guest.cookie);
  const { epoch } = resume.mock.contexts[0] as CockpitFeed;
  const frames = (feed: typeof full) => feed.messages.map(line => JSON.parse(line) as { type: string; seq: number });
  const changes = (feed: typeof full) => frames(feed).filter(frame => frame.type === "overview.changed");
  const drain = async (feed: typeof full) => {
    const pong = once(feed.ws, "pong");
    feed.ws.ping();
    await pong;
  };
  expect((await put()).status).toBe(200);
  await drain(scoped);
  expect(changes(scoped)).toEqual([]);

  const grants = new GrantTables(hub.store);
  grants.set(TOPIC_ID, PERSON.id, "view", "owner", 0);
  const linked = sheet();
  linked.projects[0]!.line = "The second sail held.";
  expect((await put({ expectedVersion: 1, sheet: linked })).status).toBe(200);
  const contentFree = { type: "overview.changed", seq: expect.any(Number), at: expect.any(String) };
  await expect.poll(() => changes(full)).toEqual([contentFree, contentFree]);
  await expect.poll(() => changes(scoped)).toEqual([contentFree]);
  expect(full.invalid).toEqual([]);
  expect(scoped.invalid).toEqual([]);

  const unlinked = sheet();
  unlinked.projects[0]!.topicId = null;
  const afterLinked = changes(scoped)[0]!.seq;
  expect((await put({ expectedVersion: 2, sheet: unlinked })).status).toBe(200);
  await drain(scoped);
  expect(changes(scoped)).toEqual([contentFree, contentFree]);
  expect(await readCockpit(hub, ROUTE, guest.cookie)).toEqual({ status: 200, body: { sheet: null } });
  const replayPath = `${feedPath}?after=${afterLinked}&epoch=${epoch}`;
  const replay = await openFeed(hub, replayPath, guest.cookie);
  await drain(replay);
  expect(changes(replay)).toEqual([changes(scoped)[1]]);

  grants.set(TOPIC_ID, PERSON.id, "none", "owner", 1);
  expect((await put({ expectedVersion: 3, sheet: sheet() })).status).toBe(200);
  await drain(scoped);
  expect(changes(scoped)).toEqual([contentFree, contentFree]);
  const afterRevocation = await openFeed(hub, replayPath, guest.cookie);
  await drain(afterRevocation);
  expect(frames(afterRevocation).some(frame => frame.type === "feed.reset")).toBe(false);
  expect(changes(afterRevocation)).toEqual([]);
  const after = await readCockpit(hub, briefPath, owner);
  expect(after).toEqual(before);
  expect(after.status).toBe(200);
  expect(validateWith(oldReader, "BriefView", after.body).ok).toBe(true);
});

it("keeps the saved sheet and its version across a restart", async () => {
  const path = join(dir, "sample-ring.json");
  await hub.close();
  hub = await startInProcessHub({ dataDir: dir, keys: openKeyring({ path }), now: () => Date.parse(AT) });
  expect((await put()).status).toBe(200);
  await hub.close();
  try {
    execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import { openKeyring } from "../src/adapters/record-keys.ts";
      import { startInProcessHub } from "./inprocess-hub.ts";
      import { readCockpit } from "./helpers/cockpit.ts";
      const { dataDir, path, expected } = JSON.parse(readFileSync(0, "utf8"));
      const keys = openKeyring({ path, create: false });
      const hub = await startInProcessHub({ dataDir, keys, now: () => Date.parse(expected.at) });
      try {
        const result = await readCockpit(hub, "/api/cockpit/overview", await hub.cookie());
        assert.deepEqual(result, { status: 200, body: { version: 1, sheet: expected } });
      } finally { await hub.close(); }
    `], { cwd: import.meta.dirname, input: JSON.stringify({ dataDir: dir, path, expected: sheet() }), timeout: 10000 });
  } finally {
    hub = await startInProcessHub({ dataDir: dir, keys: openKeyring({ path, create: false }), now: () => Date.parse(AT) });
  }
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 1, sheet: sheet() } });
  expect((await put({ expectedVersion: 1, sheet: sheet() })).body).toEqual({ version: 2 });
});

it("on the 51st write drops only the oldest version", async () => {
  for (let latest = 0; latest < 51; latest++) {
    const value = { ...sheet(), lede: `Kite update ${latest + 1}.` };
    expect((await put({ expectedVersion: latest, sheet: value })).body).toEqual({ version: latest + 1 });
  }
  const rows = hub.store.db.prepare("SELECT version, sheet FROM overview_sheets ORDER BY version").all() as { version: number; sheet: string }[];
  expect(rows.map(({ version, sheet }) => {
    const clear = hub.store.seals.open(sheet, { table: "overview_sheets", row: String(version), column: "sheet" });
    return [version, JSON.parse(clear).lede];
  })).toEqual(
    Array.from({ length: 50 }, (_, index) => [index + 2, `Kite update ${index + 2}.`]),
  );
});

it("rolls back the 51st insert when pruning fails", async () => {
  for (let latest = 0; latest < 50; latest++) {
    expect(await put({ expectedVersion: latest, sheet: sheet() })).toEqual({ status: 200, body: { version: latest + 1 } });
  }
  hub.store.db.exec(`CREATE TEMP TRIGGER fail_overview_prune BEFORE DELETE ON overview_sheets
    BEGIN SELECT RAISE(FAIL, 'Sample pruning failure'); END`);
  expect((await put({ expectedVersion: 50, sheet: sheet() })).status).toBe(500);
  expect(await readAsManager()).toEqual({ status: 200, body: { version: 50, sheet: sheet() } });
  const versions = hub.store.db.prepare("SELECT version FROM overview_sheets ORDER BY version").pluck();
  expect(versions.all()).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
  hub.store.db.exec("DROP TRIGGER fail_overview_prune");
  expect(await put({ expectedVersion: 50, sheet: sheet() })).toEqual({ status: 200, body: { version: 51 } });
});

it("migrates an existing database additively and preserves its data", () => {
  const db = new Database(":memory:");
  try {
    const previous = MIGRATIONS.filter(m => m.version <= 53);
    migrate(db, previous);
    db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES (?, 'dev', 'project', 'Kite Workshop', 'file', '', 1, 0, 'owner', 'person')`).run(TOPIC_ID);
    expect(migrate(db, MIGRATIONS.filter(m => m.version <= 54))).toEqual({ from: 53, to: 54 });
    expect(db.prepare("SELECT * FROM overview_sheets").all()).toEqual([]);
    expect(db.prepare("SELECT name FROM topics WHERE id = ?").get(TOPIC_ID)).toEqual({ name: "Kite Workshop" });
    expect(migrate(db, previous)).toEqual({ from: 54, to: 54 });
  } finally { db.close(); }
});
