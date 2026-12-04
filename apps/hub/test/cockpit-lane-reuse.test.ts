import { expect, it } from "vitest";
import { ObservationService } from "../src/application/observation-service.ts";
import { startInProcessHub } from "./inprocess-hub.ts";
import { signedCookie } from "./helpers/cockpit.ts";
import { localNode, memoryBackend } from "./helpers/fake-fleet.ts";
import { fleetRig } from "./helpers/hub-mode.ts";
import { rosterLane } from "./helpers/lane-records.ts";
import { get, send } from "./helpers/prefs.ts";

it("lists a new terminal lane when tmux reuses a closed pane ID", async () => {
  const backend = memoryBackend({ "%1": { name: "sample-builder", cwd: "/sample/build", screen: "$ " } });
  const rig = await fleetRig([localNode("local", "0123abcd", backend)]);
  // Leave the old pane in inventory until the test observes it disappear.
  rig.fleet.intercept("lane.stop", async () => ({ ok: true, result: { ok: true } }));
  const observation = new ObservationService(backend.tmux, 60_000);
  const hub = await startInProcessHub({ observation, fleetSocket: rig.fleet.socketPath });
  try {
    const owner = { hub, cookie: await signedCookie(hub) };
    await observation.poll();
    const { id } = await rosterLane(owner, "sample-builder");
    const command = { type: "lane.act", act: "close", laneId: id };
    expect((await send(owner, command, "sample-close")).status).toBe(200);
    await observation.poll();
    expect((await get(owner, `/lanes/${id}`)).status).toBe(404);

    delete backend.panes["%1"];
    await observation.poll();
    backend.panes["%1"] = { name: "sample-builder", cwd: "/sample/replacement", screen: "$ " };
    await observation.poll();

    const replacement = await get(owner, `/lanes/${id}`);
    expect(replacement).toMatchObject({ status: 200, body: { id, title: "sample-builder" } });
    expect((await rosterLane(owner, "sample-builder")).id).toBe(id);
    expect((await send(owner, command, "sample-close-replacement")).status).toBe(200);
    expect(rig.fleet.calls.filter(call => call.op === "lane.stop").map(call => call.args)).toEqual([
      { name: "sample-builder", mode: "kill" },
      { name: "sample-builder", mode: "kill" },
    ]);
  } finally {
    try { await hub.close(); } finally { await rig.close(); }
  }
});
