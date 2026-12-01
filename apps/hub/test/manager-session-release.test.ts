// lane.act release is not a cockpit command. The protected remove is the switch command's, on the node's own machine.
import { afterEach, describe, expect, it } from "vitest";
import type { FleetClient, FleetEvent } from "@morndo/fleet-client";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { SessionCommands } from "../src/application/session-commands.ts";
import { carryOut } from "./helpers/session-execute.ts";
import { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "22222222-2222-4222-8222-222222222222";
const LANE = `harbor.session.${SID}`;

describe("lane.act release", () => {
  const lanes: SessionLanes[] = [];
  afterEach(() => { for (const lane of lanes.splice(0)) lane.stop(); });

  it("refuses release and does not remove the session", async () => {
    const ops: { op: string; args: unknown }[] = [];
    const client = {
      events(onEvent: (e: FleetEvent) => void, o?: { onOpen?: () => void }) {
        onEvent({ t: "health", node: "harbor", body: { sessiond: { state: "up" } } } as FleetEvent);
        onEvent({
          t: "inventory", node: "harbor", body: {
            sessions: [{ sessionId: SID, laneId: LANE, title: "manager", engine: "claude", state: "idle", pendingActions: 0, cwd: "/work/lane" }],
          },
        } as FleetEvent);
        o?.onOpen?.();
        return () => {};
      },
      async nodes() { return [{ name: "harbor", status: "online", health: { sessiond: { state: "up" } } }]; },
      async lanes() { return []; },
      async sessionOp(_target: unknown, op: string, args: unknown) {
        ops.push({ op, args });
        return { ok: true, result: { ok: true } };
      },
      sessions() { return { close() {}, lastSeq: () => null }; },
    } as unknown as FleetClient;
    const sessions = new SessionLanes({ client });
    lanes.push(sessions);
    await sessions.start();
    const commands = new SessionCommands(sessions, () => 1);
    const out = await carryOut(commands, { type: "lane.act", act: "release", laneId: cockpitLaneId(LANE) }, "release-1");
    expect(out).toMatchObject({ ok: false, status: 400 });
    expect(ops).toEqual([]);
  });
});
