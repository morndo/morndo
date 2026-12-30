import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HUB_TTL_MS, type Message } from "@morndo/domain";
import { parseBriefMarkdown } from "../src/adapters/brief-template.ts";
import { log } from "../src/adapters/log.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const NOW = Date.parse("2026-10-01T23:30:00Z");
const DAY = 86_400_000;
const ROUTE = "/api/agent/decisions";
const HEADLINE = "Approve option B: extend the in-house triage script";
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const example = doc.split("## An example\n")[1]!.split("```markdown\n")[1]!.split("\n```")[0]!;
const history: Message[] = [];
let now: number;
let hub: InProcessHub;
let manager: string;
let lanes: string;

beforeEach(async () => {
  now = NOW;
  history.length = 0;
  hub = await startInProcessHub({ now: () => now, watch: {
    workers: () => [{ id: "%1", name: "manager" }], history: () => history, openQuestions: () => [], screen: () => undefined,
  } });
  manager = hub.agents.issue("manager", "manager").secret;
  lanes = hub.agents.issue("lanes", "worker").secret;
  hub.store.saveSetting("time_zone", "Europe/Berlin");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await hub?.close();
});

const draft = (headline = HEADLINE) => ({
  ...parseBriefMarkdown(example).draft, due: now + DAY, headline,
});
const call = (path = "", body?: unknown, lane?: string, method = "POST") => fetch(hub.base + ROUTE + path, {
  method,
  headers: { authorization: `Bearer ${lane ? lanes : manager}`, "content-type": "application/json", ...(lane ? { "x-morndo-lane": lane } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function file(body = draft(), lane?: string) {
  const response = await call("", body, lane);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}
async function settle(id: string, note?: string) {
  expect((await call(`/${id}/settle`, { note })).status).toBe(200);
}
async function refused(response: Response) {
  expect(response.status).toBe(422);
  const body = await response.json() as { error: string; warnings: unknown[]; problems: { level: string; code: string; where: string; text: string }[] };
  expect(body).toMatchObject({ error: "brief_refused", warnings: [] });
  return body.problems;
}
const state = () => ({
  rows: hub.store.currentBriefs(), next: hub.store.peekBriefNumber(),
  audit: hub.store.audit().filter(row => row.type.startsWith("Brief")),
});

it("finds a stored answer off the board, for new and dry, without writing", async () => {
  const id = await file();
  const note = "The sample worked.\nUse the new queue.";
  await settle(id, note);
  // A stored answer may have the label used for delivery. Use the brief's own label.
  hub.store.saveDecision(id, { choice: { kind: "option", key: "b", label: "Old label" }, at: now, endpointId: null, sessionId: null });
  now += 10 * DAY;
  hub.escalations.poll();
  expect(hub.escalations.board().items.some(item => item.id === id)).toBe(false);
  const before = state();
  const problem = {
    level: "error", code: "already_answered", where: "headline",
    text: `${id} · 2026-10-02 · ${HEADLINE} · b: Extend the triage script · The sample worked. Use the new queue. · If it is really open again, file it with --again ${id}`,
  };
  expect(await refused(await call("", draft()))).toEqual([problem]);
  expect(await refused(await call("?dry=1", draft()))).toEqual([problem]);
  expect(await refused(await call("?again=d-99", draft()))).toEqual([problem]);
  expect((await call(`?dry=1&again=${id}`, draft())).status).toBe(200);
  expect(state()).toEqual(before);
  const filed = await call(`?again=${id}`, draft());
  expect(filed.status).toBe(201);
  const { id: filedId } = await filed.json() as { id: string };
  expect(hub.store.audit().find(row => row.type === "BriefFiled" && "id" in row.body && row.body.id === filedId)?.body)
    .toMatchObject({ again: id });
});

it("finds the same earlier question when its checked numbers change", async () => {
  const withNumber = (value: string) => ({
    ...draft(), numbers: [{ label: "Trial size", value, checkedBy: "Aster Vale", where: "Trial log" }],
  });
  const id = await file(withNumber("27"));
  await settle(id, "Use the trial settings.");
  expect(await refused(await call("", withNumber("31")))).toEqual([
    expect.objectContaining({ code: "already_answered", text: expect.stringContaining(id) }),
  ]);
});

it("keeps a tap as an earlier answer after the brief leaves the board", async () => {
  const id = await file();
  history.push({ id: "sample-tap", at: now, author: { kind: "principal", name: "You" }, kind: "text", text: `[tap ${id}] b (Extend the triage script)` });
  hub.escalations.poll();
  expect(hub.escalations.board().items.find(item => item.id === id)?.status).toBe("answered");
  await settle(id);
  now += 10 * DAY;
  history.length = 0;
  hub.escalations.poll();
  expect(hub.escalations.board().items.some(item => item.id === id)).toBe(false);
  expect((await refused(await call("", draft())))[0]?.text).toContain(`${id} · 2026-10-02`);
});

it("reports words by reference and stops matching after a take-back", async () => {
  const id = await file();
  const cookie = `__Host-morndo=${await hub.cookie()}`;
  const item = hub.escalations.board().items.find(item => item.id === id)!;
  const words = "Try the plum basket.";
  const response = await hub.post(`/api/escalations/${id}/answer`, { text: words, requestId: randomUUID(), seen: item.version }, { cookie });
  expect(response.status).toBe(200);
  const problems = await refused(await call("", draft()));
  expect(problems[0]?.text).toContain(`answered in words, look for "About ${id}:" in your conversation`);
  expect(JSON.stringify({ problems, saved: hub.store.decisions(), audit: hub.store.audit() })).not.toContain(words);
  const authenticated = hub.access.authenticate(cookie.split("=")[1]!);
  expect(authenticated).toBeTruthy();
  expect(await hub.escalations.takeBack(authenticated!, id, randomUUID())).toMatchObject({ ok: true });
  await file();
});

it("tells the drafting lane to ask the manager about an answer in words", async () => {
  const id = await file(draft(), "sprout");
  expect((await call(`/${id}/forward`)).status).toBe(200);
  const cookie = `__Host-morndo=${await hub.cookie()}`;
  const item = hub.escalations.board().items.find(item => item.id === id)!;
  const words = "Try the plum basket.";
  const response = await hub.post(`/api/escalations/${id}/answer`, { text: words, requestId: randomUUID(), seen: item.version }, { cookie });
  expect(response.status).toBe(200);
  const problems = await refused(await call("", draft(), "sprout"));
  expect(problems[0]?.text).toContain("answered in words, ask the manager what was said");
  expect(problems[0]?.text).not.toContain("About");
  expect(problems[0]?.text).not.toContain(words);
});

it("matches an answered withdrawal and skips a withdrawal with only a note", async () => {
  const answered = await file();
  const unanswered = await file();
  const cookie = `__Host-morndo=${await hub.cookie()}`;
  const item = hub.escalations.board().items.find(item => item.id === answered)!;
  const response = await hub.post(`/api/escalations/${answered}/answer`, { key: "b", requestId: randomUUID(), seen: item.version }, { cookie });
  expect(response.status).toBe(200);
  expect((await call(`/${answered}/withdraw`, { why: "The trial ended." })).status).toBe(200);
  expect((await call(`/${unanswered}/withdraw`, { why: "The sample expired." })).status).toBe(200);
  const problems = await refused(await call("", draft()));
  expect(problems).toEqual([{ level: "error", code: "already_answered", where: "headline",
    text: expect.stringMatching(new RegExp(`^${answered} .*b: Extend the triage script · The trial ended\\.`)),
  }]);
});

it.each(["file", "forward", "unmatched override"])("logs only the refusal codes and earlier ids for %s", async mode => {
  const earlier = await file(draft(), "sprout");
  expect((await call(`/${earlier}/forward`)).status).toBe(200);
  const repeat = await file(draft(), "pebble");
  await settle(earlier, "Keep the trial settings.");
  const info = vi.spyOn(log, "info").mockImplementation(() => {});
  const attempt = mode === "file" ? call("", draft())
    : mode === "forward" ? call(`/${repeat}/forward`) : call("?again=d-99", draft(), "pebble");
  await refused(await attempt);
  const line = mode === "unmatched override" ? /^brief refused \(1\): bad_again$/ : new RegExp(`^brief refused \\(1\\): already_answered \\(${earlier}\\)$`);
  expect(info.mock.calls).toEqual([[expect.stringMatching(line)]]);
});

it("shows a lane its own decisions and checks across lanes when the manager forwards", async () => {
  const earlier = await file(draft(), "sprout");
  expect((await call(`/${earlier}/forward`)).status).toBe(200);
  await settle(earlier, "Keep the trial settings.");
  const repeat = await file(draft(), "pebble");
  const before = state();
  const forwarded = await refused(await call(`/${repeat}/forward`));
  const own = await refused(await call("", draft(), "sprout"));
  expect(own[0]?.text).toContain(`${earlier} · 2026-10-02`);
  expect(own[0]?.text).toContain("Keep the trial settings.");
  expect(forwarded).toEqual(own);
  expect(await refused(await call(`/${repeat}/forward?again=d-99`))).toEqual(own);
  const hidden = await refused(await call(`?again=${earlier}`, draft(), "pebble"));
  expect(hidden).toEqual([{ level: "error", code: "bad_again", where: "again", text: expect.stringMatching(/use --again only .*earlier decision/i) }]);
  expect(JSON.stringify(hidden)).not.toContain(earlier);
  expect(state()).toEqual(before);
  expect((await call(`/${repeat}/forward?again=${earlier}`)).status).toBe(200);
  expect(hub.store.audit().find(row => row.type === "BriefForwarded")?.body).toMatchObject({ id: repeat, again: earlier });
});

it("returns the best three and accepts only ids in that list", async () => {
  const partial = await file(draft(HEADLINE + " today"));
  const exact = [await file(), await file(), await file()];
  for (const id of [partial, ...exact]) {
    now += 1000;
    await settle(id, "Trial complete.");
  }
  const matches = await refused(await call("", draft()));
  expect(matches.map(p => p.text.split(" ")[0])).toEqual(exact.toReversed());
  expect(await refused(await call(`?again=${partial}`, draft()))).toEqual(matches);
});

it("ignores unanswered closures, expired briefs, old answers and earlier versions", async () => {
  const old = await file();
  await settle(old, "Trial complete.");
  now += 180 * DAY;
  expect((await refused(await call("?dry=1", draft())))[0]?.text).toContain(old);
  now += 1;
  const withdrawn = await file();
  const unsettled = await file();
  const expired = await file();
  const restated = await file(draft("Approve option B: replace the old lantern"));
  const declined = await file(draft(), "sprout");
  expect((await call(`/${withdrawn}/withdraw`, { why: "Trial cancelled." })).status).toBe(200);
  expect((await call(`/${declined}/decline`, { why: "Trial cancelled." })).status).toBe(200);
  await settle(unsettled);
  hub.store.saveDecision(restated, { choice: { kind: "option", key: "b", label: "Replace it" }, at: now, endpointId: null, sessionId: null });
  now += 1000;
  expect((await call(`/${restated}`, draft(), undefined, "PUT")).status).toBe(201);
  await file();
  now += DAY + HUB_TTL_MS;
  hub.escalations.poll();
  expect(hub.store.brief(expired)?.state).toBe("expired");
  await file();
});

it("lets a restate through and compares owner tasks only with other owner tasks", async () => {
  const decision = await file();
  const restate = await file(draft("Approve option B: replace the old lantern"));
  await settle(decision, "Trial complete.");
  expect((await call(`/${restate}`, draft(), undefined, "PUT")).status).toBe(201);
  const task = {
    kind: "task", topic: "Support inbox triage", headline: HEADLINE, due: now + DAY, minutes: 4,
    whyOnlyYou: "Only you have the sample.", steps: ["Check the sample."], ifNoAnswer: "The trial pauses.",
  };
  const filed = await call("", task);
  expect(filed.status).toBe(201);
  const { id } = await filed.json() as { id: string };
  await settle(id, "Sample checked.");
  expect((await refused(await call("", task))).map(p => p.text.split(" ")[0])).toEqual([id]);
});
