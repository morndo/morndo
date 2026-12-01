// Every comment ends delivered, or with the thread's not-delivered notice, by its deadline, whatever path it took.
import { FleetUnavailable, type FleetClient } from "@morndo/fleet-client";
import type { CommentView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T06:00:00Z");
const SESSION = "sample-node.session.44444444-4444-4444-8444-444444444444";
const PANE = "sample-node.aabbccdd.1";

async function create(hub: InProcessHub) {
  const cookie = await signedCookie(hub);
  const got = await readCockpit(hub, "/api/cockpit/actions", cookie, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "sample-comment" },
    body: JSON.stringify({
      type: "comment.create", page: { kind: "brief" },
      target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
    }),
  });
  expect(got.status).toBe(200);
  const id = (got.body as { comment: CommentView }).comment.id;
  return { read: async (reader = cookie) => {
    const thread = await readCockpit(hub, `/api/cockpit/comments/${id}`, reader);
    return expectContract<CommentView>("CommentView", thread.status, thread.body);
  } };
}

const outbox = (hub: InProcessHub) => (hub.store.db.prepare("SELECT count(*) AS n FROM cockpit_comment_outbox").get() as { n: number }).n;

it("a Manager comment in doubt on the Manager's session gets the notice at its deadline, in words that say it was not confirmed", async () => {
  let clock = NOW;
  let sends = 0;
  const fleet = {
    lanes: async () => [{ workerId: SESSION, name: "manager", node: "sample-node", conflict: false }],
    delivery: async () => null,
    cancelDelivery: async () => null,
    deliver: async () => { throw new Error("the window queue is not used here"); },
    // The fleet took the send and the answer was lost: in doubt.
    sessionOp: async () => { sends += 1; throw new FleetUnavailable("The answer was lost.", true); },
  } as unknown as FleetClient;
  const hub = await startInProcessHub({
    now: () => clock,
    queue: store => new ManagerQueue({ store, lane: "manager", on: true, now: () => clock, deliveries: fleetDeliveries(fleet, () => clock) }),
  });
  try {
    const thread = await create(hub);
    await expect.poll(() => sends).toBeGreaterThan(0);
    clock += DAY + 1;
    const reader = await signedCookie(hub);
    await expect.poll(async () => (await thread.read(reader)).messages.at(-1)?.text, { timeout: 4000 }).toMatch(/not delivered|could not confirm/i);
    const messages = (await thread.read(reader)).messages;
    expect(messages.at(-1)?.text).toMatch(/could not confirm/i);
    expect(messages.at(-1)?.text).toMatch(/may have arrived/i);
    expect(outbox(hub)).toBe(0);
    // One notice, and nothing sent again.
    const seen = sends;
    await new Promise(resolve => setTimeout(resolve, 2500));
    expect(sends).toBe(seen);
    expect((await thread.read(reader)).messages).toHaveLength(2);
  } finally { await hub.close(); }
}, 30_000);

it("a window-queue comment the fleet never stored gets one notice and one cancel, and its row is closed", async () => {
  let clock = NOW;
  let puts = 0;
  let cancels = 0;
  const fleet = {
    lanes: async () => [{ workerId: PANE, name: "manager", node: "sample-node", conflict: false }],
    delivery: async () => null,
    // The fleet took the put, never answered, and never stored it.
    deliver: async () => { puts += 1; throw new FleetUnavailable("No answer.", true); },
    // It knows no such delivery (404).
    cancelDelivery: async () => { cancels += 1; return null; },
  } as unknown as FleetClient;
  const hub = await startInProcessHub({
    now: () => clock,
    queue: store => new ManagerQueue({ store, lane: "manager", on: true, now: () => clock, deliveries: fleetDeliveries(fleet, () => clock) }),
  });
  try {
    const thread = await create(hub);
    await expect.poll(() => puts).toBeGreaterThan(0);
    clock += DAY + 1;
    const reader = await signedCookie(hub);
    await expect.poll(async () => (await thread.read(reader)).messages.at(-1)?.text, { timeout: 4000 }).toMatch(/not delivered/i);
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(cancels).toBe(1);
    expect((await thread.read(reader)).messages).toHaveLength(2);
    expect(outbox(hub)).toBe(0);
    expect(hub.store.db.prepare("SELECT count(*) AS n FROM manager_deliveries").get()).toEqual({ n: 0 });
  } finally { await hub.close(); }
}, 30_000);
