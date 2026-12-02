// A comment to the Manager's window goes through the fleet's delivery queue (ADR-0014), and the durable comment outbox
// owns its retry: one put again with the same delivery id until the fleet stores it or reports it done; a queue row
// that was given up or cancelled is never counted as delivered; the outbox row goes only once the comment was
// delivered; and a comment that can no longer be delivered is said in its thread. Synthetic data only.
import { openMessage } from "../src/adapters/comment-seal.ts";
import { FleetUnavailable, type FleetClient } from "@morndo/fleet-client";
import type { Delivery } from "@morndo/protocol";
import { expect, it } from "vitest";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const target = { kind: "section", sectionId: "outcomes", label: "Outcomes" };

async function comment(hub: InProcessHub, key: string, text = "Check the sample."): Promise<string> {
  const cookie = await signedCookie(hub);
  const created = await readCockpit(hub, "/api/cockpit/actions", cookie, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ type: "comment.create", page: { kind: "brief" }, target, text }),
  });
  expect(created.status).toBe(200);
  return (created.body as { comment: { id: string } }).comment.id;
}

const outbox = (hub: InProcessHub) => hub.store.db.prepare("SELECT message_id FROM cockpit_comment_outbox").all() as { message_id: string }[];
const messages = (hub: InProcessHub, id: string) =>
  (hub.store.db.prepare("SELECT id, body FROM cockpit_comment_messages WHERE comment_id = ? ORDER BY position").all(id) as { id: string; body: string }[])
    .map(row => JSON.parse(openMessage(row.body, row.id, hub.store.seals)) as { text: string; author: { kind: string; id: string } });

const delivery = (id: string, state: Delivery["state"], extra: Partial<Delivery> = {}): Delivery =>
  ({ id, node: "sample-node", target: { lane: "manager" }, state, queuedAt: 1, notAfter: 2, ...extra }) as Delivery;

it("puts a comment again with the same delivery id after the fleet's answer was lost, until the fleet stores it", async () => {
  const submitted: string[] = [];
  let answers = 0;
  const client = {
    lanes: async () => [],
    deliver: async ({ id }: { id: string }) => {
      submitted.push(id);
      if (++answers === 1) throw new FleetUnavailable("The delivery answer was lost", true);
      return delivery(id, "queued");
    },
    events: () => () => {},
    async cancelDelivery() { return null; },
    async delivery() { return null; },
    async caps() { return { stickyLanes: ["manager"] }; },
    async nodes() { return [{ name: "sample-node", status: "online" }]; },
  } as unknown as FleetClient;
  const hub = await startInProcessHub({
    queue: store => new ManagerQueue({ store, lane: "manager", on: true, deliveries: fleetDeliveries(client), pollMs: 200 }),
  });
  try {
    await comment(hub, "in-doubt");
    // The fleet answers 404 to a read of it meanwhile (it stored nothing the first time): the outbox owns the retry.
    await expect.poll(() => submitted.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    expect(new Set(submitted).size, "one delivery id on every try").toBe(1);
    expect(submitted[0]).toMatch(/^hub:comment:cm-/);
  } finally {
    await hub.close();
  }
});

it("never counts a queue row that was given up as delivered: it is put again under the next attempt's id", async () => {
  const submitted: string[] = [];
  let push: (d: Delivery) => void = () => {};
  const held: { queue: ManagerQueue | null } = { queue: null };
  const hub = await startInProcessHub({
    queue: store => held.queue = new ManagerQueue({
      store, lane: "manager", on: true, pollMs: 60_000,
      deliveries: {
        async deliver({ id }) { submitted.push(id); return { ok: true, delivery: delivery(id, "queued") }; },
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe(on) { push = on; return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  try {
    await held.queue!.start();                                       // main.ts starts it: its events reach the rows
    const id = await comment(hub, "given-up");
    await expect.poll(() => submitted.length, { timeout: 4000 }).toBe(1);
    const first = submitted[0]!;
    expect(outbox(hub), "handed to the fleet, not yet delivered: the outbox keeps it").toHaveLength(1);
    push(delivery(first, "given_up", { why: "cancelled" }));
    await expect.poll(() => submitted.length, { timeout: 4000 }).toBe(2);
    expect(submitted[1]).toBe(`${first}~2`);
    push(delivery(`${first}~2`, "delivered", { deliveredAt: 5 }));
    await expect.poll(() => outbox(hub).length, { timeout: 4000 }).toBe(0);
    expect(messages(hub, id).map(message => message.text), "nothing was lost, so the thread says nothing more").toHaveLength(1);
  } finally {
    held.queue?.stop();
    await hub.close();
  }
});

it("types a comment directly once the switch is off and its queue row was cancelled", async () => {
  const typed: string[] = [];
  let present = false;
  const observation = new ObservationService({
    listWorkers: async () => present ? [{ id: "%8", name: "manager", location: "sample", node: "sample-node", offline: false }] : [],
    captureMany: async () => new Map(),
  }, 1000);
  const hub = await startInProcessHub({
    observation,
    steering: store => new SteeringService(store, { send: async (_pane, text) => { typed.push(text); return { problem: null, typedAt: Date.now() }; } }),
    queue: store => new ManagerQueue({
      store, lane: "manager", on: false, pollMs: 60_000,
      deliveries: {
        async deliver() { throw new Error("the queue is off"); },
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe() { return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  try {
    await comment(hub, "queue-off");
    const [{ message_id }] = outbox(hub) as [{ message_id: string }];
    // A previous run (the switch on) handed it to the window queue, and this start cancelled it: given up.
    hub.store.saveManagerDelivery({
      deliveryId: `hub:comment:${message_id}`, kind: "command", escalationId: null, ask: null, choice: null,
      endpointId: "sample-endpoint", sessionId: "sample-session", requestId: `hub:comment:${message_id}`, queuedAt: 1,
      commentTarget: "window-queue", state: "given_up", updatedAt: 2,
    });
    present = true;
    await observation.poll();
    await expect.poll(() => typed, { timeout: 4000 }).toEqual([expect.stringContaining("Check the sample.")]);
    await expect.poll(() => outbox(hub).length, { timeout: 4000 }).toBe(0);
  } finally {
    await hub.close();
  }
});

it("says in the thread that a comment was not delivered once the outbox gives up on it", async () => {
  let clock = Date.parse("2026-11-29T06:00:00Z");
  const hub = await startInProcessHub({ now: () => clock });
  try {
    const id = await comment(hub, "never-delivered");
    expect(outbox(hub)).toHaveLength(1);
    clock += 25 * 3_600_000;
    await expect.poll(() => outbox(hub).length, { timeout: 4000 }).toBe(0);
    const thread = messages(hub, id);
    expect(thread).toHaveLength(2);
    expect(thread[1]?.text).toMatch(/not delivered/i);
    expect(thread[1]?.author.kind).toBe("agent");
  } finally {
    await hub.close();
  }
});

it("stops the hub within seconds though the fleet never answers a delivery in flight", async () => {
  let asked = 0;
  const hub = await startInProcessHub({
    queue: store => new ManagerQueue({
      store, lane: "manager", on: true, pollMs: 60_000,
      deliveries: {
        deliver() { asked += 1; return new Promise(() => {}); },        // the fleet takes it and never answers
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe() { return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  await comment(hub, "never-answered");
  await expect.poll(() => asked, { timeout: 4000 }).toBe(1);
  const started = Date.now();
  const outcome = await Promise.race([hub.close().then(() => "closed"), new Promise<string>(resolve => setTimeout(() => resolve("hung"), 12_000))]);
  expect(outcome, "stopping the hub does not wait for a delivery that will never be answered").toBe("closed");
  expect(Date.now() - started).toBeLessThan(8000);
}, 30_000);
