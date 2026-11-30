// While the switch holds the manager queue, a delivery is not sent to the session and not pasted.
import { describe, expect, it } from "vitest";
import type { FleetClient } from "@morndo/fleet-client";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";

const SID = "c0ffee00-0000-4000-8000-0000000000aa";

describe("the manager queue hold", () => {
  it("does not send while the name is held", async () => {
    const sent: string[] = [];
    const client = {
      async lanes() {
        return [{ name: "manager", node: "pc", workerId: `pc.session.${SID}`, conflict: false }];
      },
      async sessionOp() {
        sent.push("session.send");
        return { ok: true, result: {} };
      },
      async deliver() {
        sent.push("lane.deliver");
        throw new Error("pasted");
      },
      async managerHeld() { return true; },
    };
    const port = fleetDeliveries(client as unknown as FleetClient);
    const answer = await port.deliver({ id: "hub:held-note", lane: "manager", text: "the held note" });
    expect(answer).toEqual({ ok: false, inDoubt: true });
    expect(sent).toEqual([]);
  });
});
