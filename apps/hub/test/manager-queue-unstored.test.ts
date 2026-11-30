// A message the fleet did not store (the switch holds the queue, the session is not running, or the window is
// gone after a rollback) stays on the manager queue and is delivered once when that ends. A row inserted as
// sending without put() is still dropped: the queue only keeps what it classified as unstored.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FleetClient } from "@morndo/fleet-client";
import { LIMITS } from "@morndo/protocol";
import { Store } from "../src/adapters/store.ts";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import type { Deliveries } from "../src/application/ports.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";

const SID = "33333333-3333-4333-8333-333333333333";
const PANE = "pc.3fa2c1d0.1";
const SESSION = `pc.session.${SID}`;
type Lane = { name: string; node: string; workerId: string | null; conflict: boolean };

function row(id: string, requestId: string, at: number) {
  return {
    deliveryId: id, kind: "command" as const, escalationId: null, ask: null, choice: null,
    endpointId: "ep1", sessionId: "s1", requestId, queuedAt: at,
  };
}

describe("a manager message the fleet did not store", () => {
  it("stays queued through the hold and is delivered once when the hold ends", async () => {
    await run({
      lanes: () => [{ name: "manager", node: "pc", workerId: PANE, conflict: false }],
      held: () => held,
      send: () => ({ ok: true, result: { ok: true } }),
      release() { held = false; },
      success: "deliver",
    });
  });

  it("is put again after a session that was not running is restarted, and only once", async () => {
    await run({
      lanes: () => [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }],
      held: () => false,
      send: () => (running
        ? { ok: true, result: { ok: true } }
        : { ok: false, error: { code: "rejected", executed: "no", message: "The session is not running.", detail: { rpcCode: -32003 } } }),
      release() { running = true; },
      success: "session.send",
    });
  });

  it("is pasted once when the window is back after a rollback, and an id already sent to the session is not", async () => {
    let phase: "session" | "absent" | "pane" = "session";
    const dir = mkdtempSync(join(tmpdir(), "morndo-mq-"));
    const store = new Store(dir);
    let now = Date.UTC(2026, 10, 30, 9);
    const calls: string[] = [];
    const client = standIn({
      lanes: () => (phase === "session"
        ? [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }]
        : phase === "absent" ? []
          : [{ name: "manager", node: "pc", workerId: PANE, conflict: false }]),
      held: () => false,
      send: () => ({ ok: true, result: { ok: true } }),
      calls, now: () => now,
    });
    const q = queue(store, client, () => now);
    await q.start();
    const earlier = await q.put(row("hub:ep1:r0", "r0", now), "an earlier note");
    expect(earlier.ok, JSON.stringify(earlier)).toBe(true);
    phase = "absent";
    calls.length = 0;
    const put = await q.put(row("hub:ep1:r1", "r1", now), "check the deploy");
    expect(put).toMatchObject({ ok: false, problem: "uncertain" });
    for (let s = 5; s <= 20; s += 5) {
      now += 5_000;
      await q.poll();
      expect(store.managerDelivery("hub:ep1:r1")?.state, `+${s}s`).toBe("sending");
    }
    phase = "pane";
    const before = calls.filter(c => c.startsWith("deliver(")).length;
    now += 5_000;
    await q.poll();
    expect(store.managerDelivery("hub:ep1:r1")?.state).toBe("queued");
    expect(calls.filter(c => c.startsWith("deliver(")).length).toBe(before + 1);
    expect(calls.filter(c => c.startsWith("deliver(hub:ep1:r0)")).length).toBe(0);
    now += 5_000;
    await q.poll();
    expect(calls.filter(c => c.startsWith("deliver(")).length).toBe(before + 1);
    q.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("forgets a delivered id and a session lane name once they are older than the keep window", async () => {
    let now = 1_700_000_000_000;
    let sends = 0;
    let pastes = 0;
    let lanes: Lane[] = [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }];
    const client = {
      lanes: async () => lanes,
      nodes: async () => [{ name: "pc", status: "online" }],
      managerHeld: async () => false,
      sessionOp: async () => { sends += 1; return { ok: true, result: { ok: true } }; },
      deliver: async (d: { id: string }) => {
        pastes += 1;
        return { id: d.id, node: "pc", target: { lane: "manager" }, state: "queued", queuedAt: now, notAfter: now + 86_400_000 };
      },
      delivery: async () => null,
      events: () => () => {},
      cancelDelivery: async () => null,
      caps: async () => ({ api: [1], stickyLanes: ["manager"] }),
    };
    const port = (fleetDeliveries as (c: FleetClient, now?: () => number) => Deliveries)(client as unknown as FleetClient, () => now);
    const first = await port.deliver({ id: "hub:aged", lane: "manager", text: "the morning note" });
    expect(first).toMatchObject({ ok: true, delivery: { state: "delivered" } });
    expect(sends).toBe(1);
    now += LIMITS.deliveryKeepMs + 1;
    const again = await port.deliver({ id: "hub:aged", lane: "manager", text: "the morning note" });
    expect(again).toMatchObject({ ok: true });
    expect(sends).toBe(2);
    now += LIMITS.deliveryKeepMs + 1;
    lanes = [];
    const fresh = await port.deliver({ id: "hub:fresh", lane: "manager", text: "for the window" });
    expect(fresh.ok === false && "inDoubt" in fresh).toBe(false);
    expect(pastes).toBe(1);
  });
});

let held = true;
let running = false;

function standIn(o: { lanes: () => Lane[]; held: () => boolean; send: () => unknown; calls: string[]; now: () => number }) {
  return {
    lanes: async () => o.lanes(),
    nodes: async () => [{ name: "pc", status: "online" }],
    managerHeld: async () => { const h = o.held(); o.calls.push(`held?${h}`); return h; },
    sessionOp: async () => { o.calls.push("session.send"); return o.send(); },
    deliver: async (d: { id: string }) => {
      o.calls.push(`deliver(${d.id})`);
      const now = o.now();
      return { id: d.id, node: "pc", target: { lane: "manager" }, state: "queued", queuedAt: now, notAfter: now + 86_400_000 };
    },
    delivery: async () => null,
    events: () => () => {},
    cancelDelivery: async () => null,
    caps: async () => ({ api: [1], stickyLanes: ["manager"] }),
  };
}

function queue(store: Store, client: ReturnType<typeof standIn>, now: () => number) {
  return new ManagerQueue({
    store, deliveries: fleetDeliveries(client as unknown as FleetClient), lane: "manager", on: true, now, pollMs: 3_600_000,
  });
}

async function run(o: { lanes: () => Lane[]; held: () => boolean; send: () => unknown; release: () => void; success: string }) {
  held = true;
  running = false;
  const dir = mkdtempSync(join(tmpdir(), "morndo-mq-"));
  const store = new Store(dir);
  let now = Date.UTC(2026, 10, 30, 9);
  const calls: string[] = [];
  const client = standIn({ ...o, calls, now: () => now });
  const q = queue(store, client, () => now);
  await q.start();
  calls.length = 0;
  const put = await q.put(row("hub:ep1:r1", "r1", now), "check the deploy");
  expect(put).toMatchObject({ ok: false, problem: "uncertain" });
  expect(store.managerDelivery("hub:ep1:r1")?.state).toBe("sending");
  for (let s = 5; s <= 20; s += 5) {
    now += 5_000;
    await q.poll();
    expect(store.managerDelivery("hub:ep1:r1")?.state, `still held at +${s}s`).toBe("sending");
  }
  o.release();
  const before = calls.filter(c => c === o.success || c.startsWith(`${o.success}(`)).length;
  now += 5_000;
  await q.poll();
  const state = store.managerDelivery("hub:ep1:r1")?.state;
  expect(state === "queued" || state === "delivered", state).toBe(true);
  const after = calls.filter(c => c === o.success || c.startsWith(`${o.success}(`)).length;
  expect(after).toBe(before + 1);
  now += 5_000;
  await q.poll();
  expect(calls.filter(c => c === o.success || c.startsWith(`${o.success}(`)).length).toBe(after);
  q.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
