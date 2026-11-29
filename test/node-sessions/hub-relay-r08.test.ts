// lane.file retried after a create in doubt, on the real fleet with two nodes (hub relay round 08, G2; R7a). The first
// create goes to a second node (second-node.ts, whose stand-in daemon makes the session and then drops the link before
// it answers), while this rig's node is away; the node answers in doubt. This rig's node comes back, so lane.file
// would now pick it. The retry with the same Idempotency-Key must go to the second node only, and one lane must exist.
// Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cockpitLaneId } from "../../apps/hub/src/application/cockpit.ts";
import { pathWithSessiond } from "./daemon.ts";
import { NODE, startRig, type HubRig, type Rig } from "./hub-relay-rig.ts";
import { startSecondNode, type SecondNode } from "./second-node.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const TEXT = "Check the queue.";
const sessionsOf = (listed: unknown): { sessionId: string; title: string }[] =>
  (isRecord(listed) && Array.isArray(listed.sessions) ? listed.sessions.flatMap(s => (isRecord(s) && typeof s.sessionId === "string" && typeof s.title === "string" ? [{ sessionId: s.sessionId, title: s.title }] : [])) : []);

describe("a lane.file retried after a create in doubt, on two nodes (round 08)", () => {
  let rig: Rig;
  let second: SecondNode | null = null;
  let h: HubRig | null = null;
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => {
    await h?.close();
    await second?.close();
    await rig?.close();
  });

  it("goes to the node the first try went to, and makes one lane", async () => {
    second = await startSecondNode(rig, "pc5");
    h = await rig.hub();
    // The first try: this rig's node is away, so the second node is the only session host.
    await rig.agent.stop();
    await rig.until(`${NODE} offline at the fleet`, async () => (await rig.direct.nodes()).some(n => n.name === NODE && n.status !== "online"), 60_000);
    await delay(300);
    second.fake.dropAfterNext("session.create");
    const key = randomUUID().toUpperCase();
    const command = { type: "lane.file", text: TEXT, engine: "claude" };
    const first = await h.act(command, key);
    // This rig's node comes back, first among the hosts the hub knows.
    await rig.agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: rig.daemon?.socketPath ?? "", PATH: pathWithSessiond(rig.agent.home) } });
    await rig.agent.waitOnline(30_000);
    await rig.until(`${NODE}'s daemon up at the fleet`, async () => (await rig.direct.nodes()).some(n => n.name === NODE && n.status === "online"
      && isRecord(n.health) && isRecord(n.health.sessiond) && n.health.sessiond.state === "up"), 30_000);
    await delay(500);
    const again = await h.act(command, key);
    const onSecond = sessionsOf(await second.fake.direct("session.list", {})).filter(s => s.title.startsWith(TEXT));
    const onRig = sessionsOf(await rig.daemon?.call("session.list", {})).filter(s => s.title.startsWith(TEXT));
    expect({
      first: first.status,
      again: { status: again.status, laneId: isRecord(again.body) ? again.body.laneId ?? null : null },
      creates: rig.tap.opsOf("session.create").map(op => op.node),
      lanes: { second: onSecond.length, rig: onRig.length },
    }, "the retry goes to the second node only, and answers the one lane the first try made there").toEqual({
      first: 409,
      again: { status: 200, laneId: onSecond[0] ? cockpitLaneId(`pc5.session.${onSecond[0].sessionId}`) : "no lane on the second node" },
      creates: ["pc5", "pc5"],
      lanes: { second: 1, rig: 0 },
    });
  });
});
