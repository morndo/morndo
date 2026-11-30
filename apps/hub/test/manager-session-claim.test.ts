// A session titled manager while a tmux window of that name is listed is a conflict. The port already
// refuses a delivery (lane_conflict). The product does not yet refuse to create the session.
import { afterEach, describe, expect, it } from "vitest";
import type { FleetClient } from "@morndo/fleet-client";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { managerOf } from "../src/application/escalation-service.ts";
import { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "11111111-1111-4111-8111-111111111111";
const PANE = "pc.3fa2c1d0.1";
const SESSION = `pc.session.${SID}`;

describe("a manager session while its window is listed", () => {
  const lanes: SessionLanes[] = [];
  afterEach(() => { for (const lane of lanes.splice(0)) lane.stop(); });

  it("is a conflict for delivery, and creating the session is refused while the window is listed", async () => {
    const named = [
      { id: PANE, name: "manager", conflict: true },
      { id: SESSION, name: "manager", conflict: true },
    ];
    expect(managerOf(named, "manager")).toBeNull();

    const pasted: unknown[] = [];
    const sent: unknown[] = [];
    const listed = [
      { name: "manager", node: "pc", workerId: PANE, conflict: true },
      { name: "manager", node: "pc", workerId: SESSION, conflict: true },
    ];
    const port = fleetDeliveries({
      lanes: async () => listed,
      sessionOp: async () => { sent.push("session.send"); return { ok: true, result: { ok: true } }; },
      deliver: async (d: unknown) => { pasted.push(d); throw new Error("pasted"); },
    } as unknown as FleetClient);
    const delivered = await port.deliver({ id: "hub:mix", lane: "manager", text: "which one" });
    expect(delivered).toMatchObject({ ok: false, refused: "lane_conflict" });
    expect(pasted).toEqual([]);
    expect(sent).toEqual([]);

    const created: unknown[] = [];
    const client = {
      lanes: async () => [{ name: "manager", node: "pc", workerId: PANE, conflict: false }],
      sessionOp: async (_target: unknown, op: string) => { created.push(op); return { ok: true, result: { sessionId: SID, laneId: SESSION } }; },
      events: () => () => {},
    } as unknown as FleetClient;
    const sessions = new SessionLanes({ client });
    lanes.push(sessions);
    const out = await sessions.op("pc", "session.create", { title: "manager", engine: "claude", cwd: "/work/lane" }, { key: "hub:m1" });
    expect(out).toMatchObject({ ok: false, code: "lane_conflict", executed: "no" });
    expect(created).toEqual([]);
  });
});
