// The hub's first look at the session lanes. The fleet replays a node's inventory and then its health, as two frames, and
// a lane shows only once its node's health is known: the start waits for both, so the first poll lists the lane.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FleetClient, type FleetEvent } from "@morndo/fleet-client";
import { SessionLanes } from "../src/application/session-lanes.ts";

const NODE = "sample-node";
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const HEALTH = { sessiond: { state: "up", version: "9.9.9-test" } };
const inventory: FleetEvent = {
  t: "inventory", node: NODE,
  body: { sessions: [{ sessionId: SID, laneId: `${NODE}.session.${SID}`, title: "notes", engine: "claude", state: "exited", cwd: "/sample" }] },
};
const LONG = 60_000;   // far past the test's own limit: only the frames may end the wait

// `nodes`: what GET /v1/nodes answers, or null while it stays unanswered.
function started(nodes: { name: string; status: string; health: unknown }[] | null) {
  let on: (e: FleetEvent) => void = () => {};
  const client = {
    events: (listener: (e: FleetEvent) => void, o?: { onOpen?: () => unknown }) => { on = listener; void o?.onOpen?.(); return () => {}; },
    nodes: () => (nodes ? Promise.resolve(nodes) : new Promise(() => {})),
    lanes: async () => [],
    sessions: () => ({ close: () => {}, lastSeq: () => null }),
  };
  const lanes = new SessionLanes({ client: client as unknown as FleetClient });
  let ready = false;
  const first = lanes.start(LONG).then(() => { ready = true; });
  open.push(lanes);
  return { lanes, first, send: (e: FleetEvent) => on(e), ready: async () => { await new Promise(r => setImmediate(r)); return ready; } };
}
const open: SessionLanes[] = [];
afterEach(() => { for (const lanes of open.splice(0)) lanes.stop(); vi.restoreAllMocks(); });

describe("the hub's first look at the session lanes", () => {
  it("waits for the node's health when its inventory comes first, and then lists the lane", async () => {
    const hub = started(null);
    hub.send(inventory);
    expect(await hub.ready(), "the inventory alone cannot show a lane yet").toBe(false);
    hub.send({ t: "health", node: NODE, body: HEALTH });
    await hub.first;
    expect((await hub.lanes.rows()).map(row => row.name)).toEqual(["notes"]);
  });

  it("is over on the inventory when the node list already gave the health", async () => {
    const hub = started([{ name: NODE, status: "online", health: HEALTH }]);
    expect(await hub.ready(), "a node without its inventory lists nothing yet").toBe(false);
    hub.send(inventory);
    await hub.first;
    expect((await hub.lanes.rows()).map(row => row.name)).toEqual(["notes"]);
  });

  it("is over when the node list is read after the inventory, for a node that sends no health", async () => {
    const hub = started([{ name: NODE, status: "online", health: null }]);
    hub.send(inventory);
    await hub.first;
    expect(await hub.lanes.rows(), "a node without a session daemon shows no session lane").toEqual([]);
  });

  it("is over at once when the fleet has no node", async () => {
    const hub = started([]);
    await hub.first;
    expect(await hub.lanes.rows()).toEqual([]);
  });
});
