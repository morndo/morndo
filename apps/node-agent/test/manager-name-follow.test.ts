// A delivery already waiting on the node for the manager's name is sent to the session once that session is
// the one claimant, and stays with the window on the way back.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionStatus } from "@morndo/protocol";
import { openAgentDb } from "../src/db/open.ts";
import { Deliverer, type DelivererDeps, type PaneState } from "../src/deliveries/deliverer.ts";
import { DeliveryStore } from "../src/deliveries/store.ts";
import type { Reply, Request } from "../src/ops/executor.ts";
import { captureLog, tempHome } from "./helpers.ts";

const T0 = Date.parse("2026-10-08T05:00:00.000Z");
const SID = "3c4d5e6f-0000-4000-8000-000000000009";
const WID = "pc.0a1b2c3d.2";
const MANAGER = { lane: "manager", sticky: true } as const;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

function rig(sessionFor: (lane: string) => { sessionId: string } | null) {
  const home = tempHome();
  const adb = openAgentDb(join(home.home, "agent.db"));
  const store = new DeliveryStore(adb.db, () => T0, "pc");
  const calls: Request[] = [];
  const panes: PaneState[] = [];
  const deps = {
    store, now: () => T0, emit: () => {}, log: captureLog().log,
    executor: {
      handle: async (r: Request): Promise<Reply> => {
        calls.push(r);
        return { id: r.id, invVersion: 1, ok: true, result: { problem: null, typedAt: T0 } };
      },
    },
    panes: {
      snapshot: () => panes.map(p => ({ ...p })),
      refresh: async () => panes.map(p => ({ ...p })),
      draft: async () => null,
    },
    transcripts: { size: async () => null, lines: async () => null },
    sessionFor,
  };
  const deliverer = new Deliverer(deps as DelivererDeps);
  cleanups.push(async () => { deliverer.stop(); await deliverer.drain(); adb.close(); home.cleanup(); });
  return { deliverer, store, calls, panes };
}

const pane = (): PaneState => ({ workerId: WID, pane: "%2", window: "manager", sessionId: SID, status: "idle" as SessionStatus, startedAt: null });

describe("a delivery waiting for the manager's name", () => {
  it("is sent to the session once it is the one claimant, and not typed into the window afterwards", async () => {
    let session: { sessionId: string } | null = { sessionId: SID };
    const r = rig(lane => (lane === "manager" ? session : null));
    await r.deliverer.enqueue({ id: "hub:waiting", target: MANAGER, text: "the morning note" });
    await r.deliverer.drain();
    const sent = r.calls.filter(c => c.op === "session.send");
    expect(sent).toEqual([expect.objectContaining({
      key: "hub:waiting",
      args: expect.objectContaining({ sessionId: SID, text: "the morning note" }),
    })]);
    expect(r.calls.some(c => c.op === "pane.send")).toBe(false);
    expect(r.store.get("hub:waiting")?.state).toBe("delivered");
    session = null;
    r.panes.push(pane());
    r.deliverer.kick("timer");
    await r.deliverer.drain();
    expect(r.calls.filter(c => c.op === "pane.send")).toHaveLength(0);
    expect(r.calls.filter(c => c.op === "session.send")).toHaveLength(1);
  });

  it("stays queued on the way back until the window is there, and is typed once", async () => {
    const r = rig(() => null);
    await r.deliverer.enqueue({ id: "hub:back", target: MANAGER, text: "for the window" });
    await r.deliverer.drain();
    expect(r.store.get("hub:back")).toMatchObject({ state: "queued", waiting: { reason: "no_pane" } });
    expect(r.calls).toHaveLength(0);
    r.panes.push(pane());
    r.deliverer.kick("timer");
    await r.deliverer.drain();
    expect(r.calls.filter(c => c.op === "pane.send")).toHaveLength(1);
    expect(r.calls.filter(c => c.op === "session.send")).toHaveLength(0);
    expect(r.store.get("hub:back")?.state).toBe("typed");
    r.deliverer.kick("timer");
    await r.deliverer.drain();
    expect(r.calls.filter(c => c.op === "pane.send")).toHaveLength(1);
  });

  it("credits a held lane-event batch to the system, and a person's message to the owner", async () => {
    const r = rig(() => ({ sessionId: SID }));
    await r.deliverer.enqueue({ id: "fleet:lane-events:4", target: MANAGER, text: "the batch" });
    await r.deliverer.enqueue({ id: "hub:note", target: MANAGER, text: "the morning note" });
    await r.deliverer.drain();
    const byId = Object.fromEntries(r.calls.filter(c => c.op === "session.send").map(c => [c.key, (c.args as { as?: { personId?: string } }).as?.personId]));
    expect(byId).toEqual({ "fleet:lane-events:4": "system", "hub:note": "owner" });
  });
});
