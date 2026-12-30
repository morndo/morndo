import { parseResponse } from "@morndo/cockpit-api";
import { afterEach, expect, it, vi } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import { pullsView } from "../src/application/cockpit-views/pulls.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { addPerson } from "./helpers/rights.ts";
import { openFeed, readCockpit, signedCookie, waitUntil } from "./helpers/cockpit.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

const at = "2026-04-04T11:00:00Z";
const row = {
  repo: "sample-repo", slug: "pack-sample", title: null, number: 7, url: null,
  openedAt: at, updatedAt: at, workerId: null, tests: null, review: null,
  qa: false, finished: null, waiting: 0,
};
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

it("serves the latest change per pull, shows honest gates and emits only changed pulls", async () => {
  const later = "2026-04-05T11:00:00Z";
  const review = { p0: 0, p1: 2, p2: 1, rounds: 3 };
  const blocked = { ...row, title: "Pack\u202esample API_TOKEN=sample-value", updatedAt: later, review, tests: "failed" as const };
  const waiting = { ...row, number: 8, waiting: 1 };
  const finished = { ...row, number: 9, updatedAt: later, review, qa: true, finished: { at: later, text: "Sample shipped" } };
  const bare = { ...row, number: 10, finished: { at: later, text: "" } };
  let rows = [row, blocked, waiting, finished, bare];
  const listeners = new Set<() => void>();
  const changes = {
    list: () => rows,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
  const hub = await startInProcessHub({ changes });
  close = () => hub.close();
  const cookie = await signedCookie(hub);
  const read = () => readCockpit(hub, "/api/cockpit/pulls", cookie);
  const view = await read();
  expect(view.status).toBe(200);
  expect(parseResponse("PullsView", view.body)).toMatchObject({ ok: true });
  expect(view.body).toMatchObject({
    intro: "Changes your agents made with keryx in the last 14 days. A change made without keryx is not listed.",
    summary: "2 in work · 2 finished",
    items: [
      { number: 7, title: "Pack\u202esample API_TOKEN=[redacted]", state: "blocked", verdict: "Blocked by the review", author: "an agent",
        laneId: null, target: null, url: "", gates: [
          { name: "Tests", state: "fail" }, { name: "Fresh review", state: "fail", detail: "2 serious points found" },
          { name: "QA by hand", state: "todo" },
        ] },
      { number: 8, state: "inReview", title: "pack sample", verdict: "Waits for an answer", gates: [
        { name: "Tests", state: "unknown", detail: "No result noted" }, { name: "Fresh review", state: "todo" },
        { name: "QA by hand", state: "todo" },
      ] },
      { number: 9, state: "released", verdict: "Finished, Sample shipped", gates: [
        { name: "Tests", state: "unknown" },
        { name: "Fresh review", state: "unknown", detail: "2 serious points in the last review, finished after it" },
        { name: "QA by hand", state: "pass" },
      ] },
      { number: 10, state: "released", gates: [
        { name: "Tests", state: "unknown" }, { name: "Fresh review", state: "skipped", detail: "No review noted" },
        { name: "QA by hand", state: "skipped" },
      ] },
    ],
  });
  const feed = await openFeed(hub, "/api/cockpit/feed?after=999999", cookie);
  try {
    await waitUntil(() => feed.messages.length > 0, 2000);
    const events = () => feed.messages.map(raw => JSON.parse(raw)).filter(event => event.type === "pull.changed");
    for (const fn of listeners) fn();
    await read();
    expect(events()).toEqual([]);
    rows = rows.filter(change => change !== waiting);
    for (const fn of listeners) fn();
    await vi.waitFor(() => expect(events()).toEqual([expect.objectContaining({ pullId: expect.any(String) })]));
    for (const fn of listeners) fn();
    await read();
    expect(events()).toHaveLength(1);
  } finally { feed.ws.close(); }
});

it.each([
  { finished: false, p1: 0, details: ["1 round", "2 rounds"] },
  { finished: false, p1: 1, details: ["1 serious point found", "2 serious points found"] },
  { finished: true, p1: 1, details: [
    "1 serious point in the last review, finished after it",
    "2 serious points in the last review, finished after it",
  ] },
])("uses the review count in the gate detail ($details)", ({ finished, p1, details }) => {
  const changes = [1, 2].map(count => ({
    ...row, number: count, review: { p0: 0, p1: p1 * count, p2: 0, rounds: count },
    finished: finished ? { at, text: "Sample shipped" } : null,
  }));
  expect(pullsView(changes, []).items.map(item => item.gates.find(gate => gate.name === "Fresh review")?.detail)).toEqual(details);
});

it("returns an empty pulls view to a member while the owner has changes", async () => {
  const hub = await startInProcessHub({ changes: { list: () => [row], subscribe: () => () => {} } });
  close = () => hub.close();
  const owner = await signedCookie(hub);
  const member = await addPerson(hub, {
    id: "p-777777777777", name: "Sample Reader", email: "reader@example.test", state: "active", grants: {},
  });
  const path = "/api/cockpit/pulls";
  expect(await readCockpit(hub, path, owner)).toMatchObject({ status: 200, body: { items: [{ number: row.number }] } });
  expect(await readCockpit(hub, path, member)).toEqual({ status: 200, body: { intro: "", summary: null, items: [] } });
});

it("attributes a known worker to its lane and an unknown worker to an agent", async () => {
  const worker = { id: "sample-node.0123abcd.1", name: "Sample builder", location: "sample-repo", node: "sample-node", offline: false };
  const observation = new ObservationService({
    listWorkers: async () => [worker], captureMany: async () => new Map(),
  }, 1000);
  await observation.poll();
  const changes = [{
    ...row, workerId: worker.id,
  }, {
    ...row, number: 8, workerId: "sample-node.0123abcd.2",
  }];
  const hub = await startInProcessHub({ observation, changes: { list: () => changes, subscribe: () => () => {} } });
  close = () => hub.close();
  const cookie = await signedCookie(hub);
  expect(await readCockpit(hub, "/api/cockpit/pulls", cookie)).toMatchObject({ status: 200, body: { items: [
    { number: 7, author: "Sample builder", laneId: cockpitLaneId(worker.id) },
    { number: 8, author: "an agent", laneId: null },
  ] } });
});
