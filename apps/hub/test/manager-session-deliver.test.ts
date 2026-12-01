// The manager queue, once the name is a session: a send the daemon refused as not running stays sending
// and is put again; a maybe stays sending; a row session.send already delivered is not pasted when the
// name is a window again; and a put while the name is not a single claimant is not a pane delivery.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FleetUnavailable, type FleetClient } from "@morndo/fleet-client";
import { Store } from "../src/adapters/store.ts";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { ManagerQueue, type NewDelivery } from "../src/application/manager-queue.ts";

const SID = "33333333-3333-4333-8333-333333333333";
const SESSION = `pc.session.${SID}`;
const PANE = "pc.3fa2c1d0.1";
const T0 = Date.UTC(2026, 9, 8, 9);

type Lane = { name: string; node: string; workerId: string | null; conflict: boolean };

function command(request: string): NewDelivery {
  return {
    deliveryId: `hub:ep1:${request}`, kind: "command", escalationId: null, ask: null, choice: null,
    endpointId: "ep1", sessionId: "s1", requestId: request, queuedAt: T0,
  };
}

describe("the manager queue and a session claimant", () => {
  let dir = "";
  let store: Store | null = null;
  const queues: ManagerQueue[] = [];
  afterEach(() => {
    for (const q of queues.splice(0)) q.stop();
    store?.close();
    store = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function world(script: {
    lanes: () => Lane[];
    sessionOp: () => unknown;
    refuseWindowReply?: () => boolean;
  }) {
    dir = mkdtempSync(join(tmpdir(), "morndo-manager-session-"));
    store = new Store(dir);
    const pasted: { id: string; text: string }[] = [];
    const windowTargets: unknown[] = [];
    const client = {
      lanes: async () => script.lanes(),
      sessionOp: async () => script.sessionOp(),
      deliver: async ({ id, text, ...target }: { id: string; text: string; lane?: string; workerId?: string }) => {
        pasted.push({ id, text });
        windowTargets.push(target);
        if (script.refuseWindowReply?.()) throw new FleetUnavailable("The delivery answer was lost", true);
        return { id, node: "pc", target: { lane: "manager" }, state: "queued", queuedAt: T0, notAfter: T0 + 1 };
      },
      events: () => () => {},
      async cancelDelivery() { return null; },
      async delivery() { return null; },
      async caps() { return { stickyLanes: ["manager"] }; },
      async nodes() { return [{ name: "pc", status: "online" }]; },
    } as unknown as FleetClient;
    const newQueue = (db: Store) => new ManagerQueue({
      store: db, deliveries: fleetDeliveries(client), lane: "manager", on: true, now: () => T0, pollMs: 60_000,
    });
    const q = newQueue(store);
    queues.push(q);
    const restart = () => {
      q.stop();
      store?.close();
      store = new Store(dir);
      const restarted = newQueue(store);
      queues.push(restarted);
      return restarted;
    };
    return { q, pasted, store, restart, windowTargets };
  }

  it("keeps a maybe as sending and does not paste it", async () => {
    const { q, pasted, store: rows } = world({
      lanes: () => [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }],
      sessionOp: () => ({ ok: false, error: { code: "internal", executed: "maybe", message: "the answer was lost" } }),
    });
    const out = await q.put(command("maybe"), "are you there");
    expect(out).toMatchObject({ ok: false, problem: "uncertain" });
    expect(rows.managerDelivery("hub:ep1:maybe")?.state).toBe("sending");
    expect(pasted).toEqual([]);
  });

  it("never reroutes a comment whose session send is in doubt to a replacement window after restart", async () => {
    let workerId = SESSION;
    let accepted = false;
    const { q, pasted, store: rows, restart } = world({
      lanes: () => [{ name: "manager", node: "pc", workerId, conflict: false }],
      sessionOp: () => accepted ? { ok: true, result: { ok: true } }
        : { ok: false, error: { code: "internal", executed: "maybe", message: "the answer was lost" } },
    });
    const comment = { ...command("sample-comment"), commentTarget: "unbound" };
    expect(await q.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(rows.managerDelivery(comment.deliveryId)?.commentTarget).toBe(SESSION);
    workerId = PANE;
    const restarted = restart();
    expect(await restarted.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(pasted).toEqual([]);
    workerId = SESSION;
    accepted = true;
    expect(await restarted.put(comment, "Check the sample.")).toMatchObject({ ok: true });
    expect(pasted).toEqual([]);
  });

  it("can route a comment to the current Manager after the first session refused before sending", async () => {
    let workerId = SESSION;
    const { q, store: rows, restart, windowTargets } = world({
      lanes: () => [{ name: "manager", node: "pc", workerId, conflict: false }],
      sessionOp: () => ({ ok: false, error: { executed: "no", detail: { rpcCode: -32003 } } }),
    });
    const comment = { ...command("sample-comment"), commentTarget: "unbound" };
    expect(await q.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(rows.managerDelivery(comment.deliveryId)?.commentTarget).toBe("unbound");
    const restarted = restart();
    workerId = PANE;
    expect(await restarted.put(comment, "Check the sample.")).toMatchObject({ ok: true, row: { commentTarget: "window-queue" } });
    expect(windowTargets).toEqual([{ lane: "manager" }]);
  });

  it("uses the Manager name for a queued comment, asks the window queue again with the same id after an ambiguous reply, and never enters another transport", async () => {
    let workerId = PANE;
    const { q, store: rows, restart, windowTargets } = world({
      lanes: () => [{ name: "manager", node: "pc", workerId, conflict: false }],
      sessionOp: () => { throw new Error("An ambiguous delivery must not enter another transport."); },
      refuseWindowReply: () => true,
    });
    const comment = { ...command("sample-comment"), commentTarget: "unbound" };
    expect(await q.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(rows.managerDelivery(comment.deliveryId)?.commentTarget).toBe("window-queue");
    const restarted = restart();
    workerId = SESSION;
    expect(await restarted.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    workerId = PANE;
    await restarted.poll();
    // The window queue answers what became of the same id (spec 4.1), so the retry is the same call again.
    expect(await restarted.put(comment, "Check the sample.")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(windowTargets).toEqual([{ lane: "manager" }, { lane: "manager" }]);
  });

  it("puts a send again after the daemon refused it as not running, and the first try stays sending", async () => {
    let running = false;
    const { q, pasted, store: rows } = world({
      lanes: () => [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }],
      sessionOp: () => (running
        ? { ok: true, result: { ok: true } }
        : { ok: false, error: { code: "rejected", executed: "no", message: "The session is not running.", detail: { rpcCode: -32003 } } }),
    });
    const first = await q.put(command("again"), "after the restart");
    expect(first).toMatchObject({ ok: false, problem: "uncertain" });
    expect(rows.managerDelivery("hub:ep1:again")?.state).toBe("sending");
    expect(pasted).toEqual([]);
    running = true;
    const second = await q.put(command("again"), "after the restart");
    expect(second.ok, JSON.stringify(second)).toBe(true);
    if (second.ok) expect(second.row.state).toBe("delivered");
    expect(pasted).toEqual([]);
  });

  it("does not pane-send while the name is not a single claimant, and does not paste a row session.send already delivered", async () => {
    let lanes: Lane[] = [{ name: "manager", node: "pc", workerId: SESSION, conflict: false }];
    const { q, pasted } = world({
      lanes: () => lanes,
      sessionOp: () => ({ ok: true, result: { ok: true } }),
    });
    const sent = await q.put(command("sent"), "already in the session");
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(pasted).toEqual([]);
    lanes = [];
    const held = await q.put(command("held"), "while the name is switching");
    expect(held).toMatchObject({ ok: false, problem: "uncertain" });
    expect(pasted).toEqual([]);
    lanes = [{ name: "manager", node: "pc", workerId: PANE, conflict: false }];
    const again = await q.put(command("sent"), "already in the session");
    expect(again.ok, JSON.stringify(again)).toBe(true);
    if (again.ok) expect(again.delivery.state).toBe("delivered");
    expect(pasted).toEqual([]);
    const fresh = await q.put(command("fresh"), "a new note for the window");
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expect(pasted).toEqual([{ id: "hub:ep1:fresh", text: "a new note for the window" }]);
  });
});
