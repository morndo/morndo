import { FleetUnavailable, type FleetClient } from "@morndo/fleet-client";
import type { Delivery } from "@morndo/protocol";
import type { CommentView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T06:00:00Z");
const PANE = "sample-node.aabbccdd.1";
const SESSION = "sample-node.session.44444444-4444-4444-8444-444444444444";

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
  return { id, read: async (reader = cookie) => {
    const thread = await readCockpit(hub, `/api/cockpit/comments/${id}`, reader);
    return expectContract<CommentView>("CommentView", thread.status, thread.body);
  } };
}

function delivered(id: string, state: Delivery["state"], at: number): Delivery {
  return { id, node: "sample-node", target: { lane: "manager" }, state, queuedAt: at, notAfter: at + DAY,
    ...(state === "given_up" ? { why: "cancelled" } : {}) };
}

function windowFleet(handlers: {
  deliver: (input: { id: string; ttlMs?: number }) => Promise<Delivery>;
  cancelDelivery?: (id: string) => Promise<Delivery | null>;
}) {
  return {
    lanes: async () => [{ workerId: PANE, name: "manager", node: "sample-node", conflict: false }],
    delivery: async () => null,
    cancelDelivery: async () => null,
    ...handlers,
  } as unknown as FleetClient;
}

it("waits for the Manager's window queue to give up the expired comment before saying not delivered", async () => {
  let clock = NOW;
  let canCancel = false;
  const retries: string[] = [];
  const queued: string[] = [];
  const fleet = windowFleet({
    async deliver({ id }) { queued.push(id); return delivered(id, "queued", clock); },
    async cancelDelivery(id) {
      retries.push(id);
      if (!canCancel) throw new FleetUnavailable("The delivery may still be queued.", true);
      return delivered(id, "given_up", clock);
    },
  });
  const hub = await startInProcessHub({
    now: () => clock,
    queue: store => new ManagerQueue({ store, lane: "manager", on: true, now: () => clock, deliveries: fleetDeliveries(fleet, () => clock) }),
  });
  try {
    const thread = await create(hub);
    await expect.poll(() => queued).toHaveLength(1);
    clock += DAY + 1;
    const reader = await signedCookie(hub);
    await expect.poll(() => retries, { timeout: 3000 }).toContain(queued[0]);
    expect((await thread.read(reader)).messages.map(message => message.text)).toEqual(["Check the sample."]);
    canCancel = true;
    await expect.poll(async () => (await thread.read(reader)).messages.at(-1)?.text, { timeout: 3000 }).toMatch(/not delivered/i);
    expect(queued).toHaveLength(1);
  } finally { await hub.close(); }
});

it("attributes the not-delivered notice to the hub in a valid comment thread", async () => {
  let clock = NOW;
  const hub = await startInProcessHub({ now: () => clock });
  try {
    const thread = await create(hub);
    clock += DAY + 1;
    const reader = await signedCookie(hub);
    await expect.poll(async () => (await thread.read(reader)).messages.at(-1)?.text, { timeout: 3000 }).toMatch(/not delivered/i);
    const view = await thread.read(reader);
    expect(view.recipient.id).toBe("manager");
    expect(view.messages.at(-1)).toMatchObject({ author: { id: "hub", name: "Hub", kind: "agent" }, system: true });
    expect(view.messages[0]).not.toHaveProperty("system");
  } finally { await hub.close(); }
});

it("reads the old Manager window's answer in the same thread once a Manager session is present", async () => {
  const window = { id: PANE, name: "manager", location: "sample", node: "sample-node", offline: false };
  let newManager = false;
  let bytes = Buffer.alloc(0);
  const observation = new ObservationService({
    listWorkers: async () => newManager ? [
      { ...window, conflict: true },
      { ...window, id: SESSION, conflict: true, session: {
        engine: "claude", state: "running", host: "sample-node", sessionId: SESSION.split(".").at(-1)!, pending: 0, asks: [],
      } },
    ] : [window],
    captureMany: async () => new Map(),
  }, 1000, () => NOW, {
    sessions: { byPane: async () => new Map([[PANE, { sessionId: "sample-window", name: null, pane: PANE, cwd: "/sample", version: null, pid: 1, status: null }]]) },
    transcripts: {
      size: async () => bytes.length,
      read: async (_id, offset, max) => ({ bytes: bytes.subarray(offset, offset + max), eof: offset + max >= bytes.length }),
      locate: async () => null,
    },
  });
  const fleet = windowFleet({ async deliver({ id }) { return delivered(id, "delivered", NOW); } });
  const hub = await startInProcessHub({
    observation, now: () => NOW,
    queue: store => new ManagerQueue({ store, lane: "manager", on: true, deliveries: fleetDeliveries(fleet) }),
  });
  try {
    await observation.poll();
    const thread = await create(hub);
    await expect.poll(() => hub.store.openManagerDeliveries()).toEqual([]);
    await expect.poll(() => hub.store.db.prepare("SELECT count(*) AS n FROM cockpit_comment_outbox").get()).toEqual({ n: 0 });
    newManager = true;
    bytes = Buffer.from(JSON.stringify({
      type: "assistant", uuid: "sample-window-answer", timestamp: new Date(NOW).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `[reply ${thread.id}] The window's answer.` }] },
    }) + "\n");
    await observation.poll();
    expect(observation.sessionOf(SESSION)?.engine).toBe("claude");
    expect((await thread.read()).messages.map(message => message.text)).toEqual(["Check the sample.", "The window's answer."]);
    await observation.poll();
    expect((await thread.read()).messages).toHaveLength(2);
  } finally { await hub.close(); }
});
