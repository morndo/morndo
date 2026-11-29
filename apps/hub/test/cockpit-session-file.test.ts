// lane.file names no folder, so the hub must not invent one. The node makes the lane's directory.
import { afterEach, describe, expect, it } from "vitest";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { startSessionFleet, type SessionFleet } from "./helpers/session-fleet.ts";

describe("lane.file names no folder", () => {
  let fleet: SessionFleet | null = null;
  let hub: InProcessHub | null = null;
  afterEach(async () => {
    await hub?.close();
    await fleet?.close();
    hub = null;
    fleet = null;
  });

  it("sends session.create with no cwd", async () => {
    fleet = await startSessionFleet();
    hub = await startInProcessHub({ officeName: "North Annex", fleetSocket: fleet.socketPath, deferNotificationBoard: true });
    const cookie = await hub.cookie();
    const res = await fetch(`${hub.base}/api/cockpit/actions`, {
      method: "POST",
      headers: {
        cookie: `__Host-morndo=${cookie}`,
        origin: ORIGIN,
        "content-type": "application/json",
        "idempotency-key": "file-plain",
      },
      body: JSON.stringify({ type: "lane.file", text: "Draft the note.", engine: "claude" }),
    });
    const created = fleet.ops.filter(op => op.op === "session.create");
    expect({
      status: res.status,
      count: created.length,
      cwd: created[0] !== undefined && "cwd" in created[0].args ? created[0].args.cwd : null,
      engine: created[0]?.args.engine ?? null,
      prompt: created[0]?.args.prompt ?? null,
    }, "lane.file names no folder, so session.create carries no cwd").toEqual({
      status: 200, count: 1, cwd: null, engine: "claude", prompt: "Draft the note.",
    });
  });
});
