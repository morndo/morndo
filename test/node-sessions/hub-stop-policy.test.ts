import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cockpitLaneId } from "../../apps/hub/src/application/cockpit.ts";
import { updatePolicy } from "../fleet-harness.ts";
import { startRig, type HubRig, type Rig } from "./hub-relay-rig.ts";

describe("a node that omits both stop operations", () => {
  let rig: Rig;
  let hub: HubRig;
  let session: string;
  let windowId: string;

  beforeAll(async () => {
    rig = await startRig({ daemon: "fake" });
    const { agent, fake } = rig;
    if (!fake) throw new Error("Missing test session daemon");
    await agent.stop();
    await agent.waitOffline();
    updatePolicy(agent, { ops: agent.config().policy.ops.filter(op => op !== "session.stop" && op !== "lane.stop") });
    await agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: fake.socketPath } });
    await agent.waitOnline();
    const window = await rig.until("the mail window", async () => (await rig.direct.lanes()).find(l => l.name === "mail")?.workerId);
    windowId = cockpitLaneId(window);
    session = cockpitLaneId((await rig.session("sample-queue")).laneId);
    hub = await rig.hub();
    await hub.poll();
  });

  afterAll(async () => {
    await hub?.close();
    await rig?.close();
  });

  it.each([
    { act: "close", op: "lane.stop" },
    { act: "close", op: "session.stop" },
    { act: "stop", op: "session.stop" },
  ])("explains a refused $act through $op", async ({ act, op }) => {
    const laneId = op === "lane.stop" ? windowId : session;
    const before = rig.tap.opsOf(op).length;
    const result = await hub.act({ type: "lane.act", act, laneId }, randomUUID());
    expect(rig.tap.opsOf(op)[before]?.answer).toMatchObject({ ok: false, error: { executed: "no" } });
    expect(result).toMatchObject({ status: 409, body: { code: "conflict", detail: "Stopping is switched off here for now." } });
  });
});
