// A true maybe stays sending and is asked about again by the poll. What a re-send needs is on the row,
// so a second queue over the same store still delivers once after this process is gone.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FleetClient } from "@morndo/fleet-client";
import { Store } from "../src/adapters/store.ts";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { ManagerQueue, SENDING_DROP_AFTER_MS, type NewDelivery } from "../src/application/manager-queue.ts";

const T0 = Date.UTC(2026, 10, 30, 9);
const SID = "33333333-3333-4333-8333-333333333333";
const SESSION = `pc.session.${SID}`;
const PANE = "pc.3fa2c1d0.1";

type Lane = { name: string; node: string; workerId: string | null; conflict: boolean };

function command(request: string): NewDelivery {
  return {
    deliveryId: `hub:ep1:${request}`, kind: "command", escalationId: null, ask: null, choice: null,
    endpointId: "ep1", sessionId: "s1", requestId: request, queuedAt: T0,
  };
}

describe("the manager queue keeps a re-send", () => {
  let dir = "";
  const queues: ManagerQueue[] = [];
  afterEach(() => {
    for (const q of queues.splice(0)) q.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  function open(script: {
    now: () => number;
    lanes: () => Lane[];
    held?: () => boolean;
    sessionOp: () => unknown;
  }) {
    if (!dir) dir = mkdtempSync(join(tmpdir(), "morndo-queue-durable-"));
    const store = new Store(dir);
    const pasted: { id: string; text: string }[] = [];
    let sessionSends = 0;
    const client = {
      lanes: async () => script.lanes(),
      managerHeld: async () => script.held?.() ?? false,
      sessionOp: async () => { sessionSends += 1; return script.sessionOp(); },
      deliver: async (d: { id: string; text: string }) => {
        pasted.push({ id: d.id, text: d.text });
        return { id: d.id, node: "pc", target: { lane: "manager" }, state: "delivered", queuedAt: T0, notAfter: T0 + 1 };
      },
      events: () => () => {},
      async cancelDelivery() { return null; },
      async delivery() { return null; },
      async caps() { return { stickyLanes: ["manager"] }; },
      async nodes() { return [{ name: "pc", status: "online" }]; },
    } as unknown as FleetClient;
    const q = new ManagerQueue({
      store, deliveries: fleetDeliveries(client), lane: "manager", on: true, now: script.now, pollMs: 60_000,
    });
    queues.push(q);
    return {
      q, store, pasted,
      sends: () => sessionSends,
      close: () => { q.stop(); store.close(); },
    };
  }

  it("asks a true maybe again from the poll, and delivers it once the answer is known", async () => {
    let now = T0;
    let answer: unknown = { ok: false, error: { code: "internal", executed: "maybe", message: "the answer was lost" } };
    const world = open({
      now: () => now,
      lanes: () => [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }],
      sessionOp: () => answer,
    });
    const first = await world.q.put(command("maybe"), "are you there");
    expect(first).toMatchObject({ ok: false, problem: "uncertain" });
    expect(world.sends()).toBe(1);
    now = T0 + SENDING_DROP_AFTER_MS + 1;
    answer = { ok: true, result: { ok: true } };
    await world.q.poll();
    expect(world.store.managerDelivery("hub:ep1:maybe")?.state).toBe("delivered");
    expect(world.sends()).toBe(2);
    await world.q.poll();
    expect(world.sends()).toBe(2);
    world.close();
  });

  it("a second queue over the same store re-sends a held message once, and does not paste one the session already took", async () => {
    let now = T0;
    let held = true;
    let lanes: Lane[] = [];
    const first = open({
      now: () => now,
      lanes: () => lanes,
      held: () => held,
      sessionOp: () => ({ ok: true, result: { ok: true } }),
    });
    const waiting = await first.q.put(command("held"), "through the hold");
    expect(waiting).toMatchObject({ ok: false, problem: "uncertain" });
    expect(first.pasted).toEqual([]);
    lanes = [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }];
    held = false;
    const taken = await first.q.put(command("taken"), "already in the session");
    expect(taken.ok, JSON.stringify(taken)).toBe(true);
    first.close();

    lanes = [{ name: "manager", node: "pc", workerId: PANE, conflict: false }];
    const second = open({
      now: () => now,
      lanes: () => lanes,
      held: () => false,
      sessionOp: () => ({ ok: false, error: { code: "rejected", executed: "no", message: "no session", detail: { rpcCode: -32003 } } }),
    });
    now = T0 + SENDING_DROP_AFTER_MS + 1;
    await second.q.poll();
    expect(second.pasted).toEqual([{ id: "hub:ep1:held", text: "through the hold" }]);
    const again = await second.q.put(command("taken"), "already in the session");
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(second.pasted).toEqual([{ id: "hub:ep1:held", text: "through the hold" }]);
    second.close();
  });
});
