import { parseResponse } from "@morndo/cockpit-api";
import { afterEach, expect, it, vi } from "vitest";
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
