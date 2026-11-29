// The hub's session relay on the real fleet, round 07: the second reviews' findings that cross the hub, the fleet, the
// node and the daemon. The rig is hub-relay-rig.ts (and second-node.ts where two nodes are needed). Each test names the
// behaviour and fails on its assertion while the hub does not do it. Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fleetDeliveries } from "../../apps/hub/src/adapters/fleet-deliveries.ts";
import { cockpitLaneId } from "../../apps/hub/src/application/cockpit.ts";
import { sessionSchemaErrors } from "./core-relay.ts";
import { NODE, startRig, type HubRig, type Lane, type Rig } from "./hub-relay-rig.ts";
import { startSecondNode, type SecondNode } from "./second-node.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// The Mac's Idempotency-Key: Swift's UUID().uuidString.
const appKey = () => randomUUID().toUpperCase();
const laneIdOf = (body: unknown): string | null => (isRecord(body) && typeof body.laneId === "string" ? body.laneId : null);

// The board's open decision for this lane, whole, as GET /api/escalations answers it; null when none comes in `ms`.
async function boardItem(h: HubRig, lane: Lane, ms = 12_000): Promise<Record<string, unknown> | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await h.poll();
    const got = await h.cockpit("/api/escalations");
    const items = isRecord(got.body) && Array.isArray(got.body.items) ? got.body.items.filter(isRecord) : [];
    const found = items.find(item => isRecord(item.asker) && item.asker.workerId === lane.laneId && item.status === "open");
    if (found) return found;
    await delay(250);
  }
  return null;
}
const shownOf = (item: Record<string, unknown> | null) => (item ? `${String(item.title)}\n${typeof item.context === "string" ? item.context : ""}` : "");
const labelsOf = (item: Record<string, unknown> | null) =>
  (item && Array.isArray(item.options) ? item.options.flatMap(o => (isRecord(o) && typeof o.label === "string" ? [o.label] : [])) : []);

describe("the hub's session lanes, round 07", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  const hub = async () => { h = await rig.hub(); return h; };
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => { await rig?.close(); });
  afterEach(async () => {
    await h?.close();
    h = null;
    await rig?.sweep();
  });

  // Main review P1 (F1): lane.file answered a laneId the lane route and lane.act served only after the next
  // inventory and poll, so the Mac's New lane opened a 404.
  it("serves a lane it filed at once: its page and its Stop answer 200 straight after lane.file", async () => {
    const hr = await hub();
    const filed = await hr.act({ type: "lane.file", text: "Check the logs.", engine: "claude" }, appKey());
    const answeredAt = Date.now();
    const laneId = laneIdOf(filed.body) ?? "missing";
    const sentAfter = Date.now() - answeredAt;
    const [first, stop, second] = await Promise.all([
      hr.cockpit(`/api/cockpit/lanes/${laneId}`),
      hr.act({ type: "lane.act", laneId, act: "stop" }, appKey()),
      hr.cockpit(`/api/cockpit/lanes/${laneId}`),
    ]);
    const made = rig.tap.opsOf("session.create").map(op => (isRecord(op.answer) && isRecord(op.answer.result) ? op.answer.result.sessionId : null))[0];
    const session = isRecord(first.body) && isRecord(first.body.session) ? first.body.session : null;
    expect({
      filed: filed.status, sentWithin50ms: sentAfter < 50, reads: [first.status, second.status], stop: stop.status,
      session: session ? { sessionId: session.sessionId, engine: session.engine, host: session.host } : null,
    }, "the filed lane's page and its Stop answer 200 at once, never 404").toEqual({
      filed: 200, sentWithin50ms: true, reads: [200, 200], stop: 200, session: { sessionId: made, engine: "claude", host: NODE },
    });
  });

  // Both reviews P1, N4 (F2): the board offered one-tap Allow from the title and the model's description only.
  it("shows a Bash permission's command on the board, with the agent's description as a second line", async () => {
    const lane = await rig.session("bash", { prompt: "SCENARIO bash" });
    const action = await rig.action(lane.sessionId);
    const command = isRecord(action.input) ? String(action.input.command) : "";
    const hr = await hub();
    const item = await boardItem(hr, lane);
    const shown = shownOf(item);
    expect({
      command: command !== "" && shown.includes(command),
      description: shown.includes("Write notes.md"),
      order: shown.indexOf(command) < shown.indexOf("Write notes.md"),
      allow: labelsOf(item).includes("Allow"),
    }, "the ask shows the command that will run, then the description, and offers Allow").toEqual({ command: true, description: true, order: true, allow: true });
  });

  it("shows a Write permission's path and content on the board", async () => {
    const lane = await rig.session("write", { prompt: "SCENARIO permission" });
    const action = await rig.action(lane.sessionId);
    const input = isRecord(action.input) ? action.input : {};
    const hr = await hub();
    const item = await boardItem(hr, lane);
    const shown = shownOf(item);
    expect({
      path: typeof input.file_path === "string" && shown.includes(input.file_path),
      content: typeof input.content === "string" && shown.split("\n").includes(input.content.trimEnd()),
    }, "the ask shows the whole path and the content it will write").toEqual({ path: true, content: true });
  });

  it("offers no Allow for a permission whose input is over the board's limit, shows it cut, and names the lane", async () => {
    const lane = await rig.session("big", { prompt: "SCENARIO bigpermission" });
    await rig.action(lane.sessionId);
    const hr = await hub();
    const item = await boardItem(hr, lane);
    const context = item && typeof item.context === "string" ? item.context : "";
    expect({
      labels: labelsOf(item),
      // The scripted input is one 3 MB line: what is left out is counted in characters, at least (the session cut it).
      cut: /\d[\d,]* more (?:lines?|characters?) not shown\b/.test(context),
      short: context.length < 8000,
      laneId: item?.laneId ?? null,
    }, "an input past the limit is cut, offers Deny and the lane, never a one-tap Allow").toEqual({
      labels: ["Deny"], cut: true, short: true, laneId: cockpitLaneId(lane.laneId),
    });
  });

  // Main review P3 (F7): session.get answered the node's inventory row, not the protocol's {session: SessionInfo}.
  it("answers session.get on the relay in the protocol's shape", async () => {
    const lane = await rig.session("got", { prompt: "remember the note" });
    const hr = await hub();
    const relay = await hr.relay();
    await relay.initialize();
    await hr.live(relay, lane.sessionId);
    const got = await relay.call("session.get", { sessionId: lane.sessionId });
    const result = isRecord(got?.result) ? got.result : {};
    const session = isRecord(result.session) ? result.session : {};
    expect({
      errors: sessionSchemaErrors("SessionResult", got?.result ?? null),
      sessionId: session.sessionId ?? null,
      lastSeq: typeof session.lastSeq,
    }, "session.get answers {session: SessionInfo}").toEqual({ errors: [], sessionId: lane.sessionId, lastSeq: "number" });
  });
});

describe("the hub's session lanes on two nodes, round 07", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  const seconds: SecondNode[] = [];
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => {
    for (const node of seconds) await node.close();
    await rig?.close();
  });
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  // Security P2 (F5): a delivery by name took the first registry row, so a name in conflict reached the session lane.
  // On one node a name two lanes claim has no worker id at the fleet; on two nodes the first claim keeps its worker id.
  it("refuses a delivery to a name that a session lane and another node's window both claim", async () => {
    const lane = await rig.session("dup", { prompt: "remember the note" });
    const second = await startSecondNode(rig, "pc3");
    seconds.push(second);
    try {
      second.window(lane.title);
      await rig.until(`${lane.title} in conflict at the fleet`, async () => (await rig.direct.lanes()).some(l => l.name === lane.title && l.conflict), 20_000);
      h = await rig.hub();
      const answered = await fleetDeliveries(h.client).deliver({ id: `hub:dup-${randomUUID()}`, lane: lane.title, text: "Ship it." });
      await delay(500);
      expect({
        answered,
        sends: rig.tap.opsOf("session.send").length,
        reached: (await rig.history(lane.sessionId)).some(item => item.kind === "user" && item.text === "Ship it."),
      }, "a name in conflict is refused lane_conflict and reaches no session").toEqual({
        answered: { ok: false, refused: "lane_conflict" }, sends: 0, reached: false,
      });
    } finally {
      // Its node leaves, so the next test's hosts are this rig's node and its own.
      await second.close();
      await rig.until(`${second.name} offline at the fleet`, async () => (await rig.direct.nodes()).some(n => n.name === second.name && n.status !== "online"), 60_000);
      await rig.sweep();
    }
  });

  // Main review P2, R4 (F4): a node that went offline kept counting through its last health. The hub knows this rig's
  // node first, then a second one joins; then the first goes offline, and later the second one's daemon goes down.
  it("files and initializes only on a node that is connected now and whose daemon answers", async () => {
    h = await rig.hub();
    const second = await startSecondNode(rig, "pc4");
    seconds.push(second);
    await delay(500);
    await rig.agent.stop();
    await rig.until(`${NODE} offline at the fleet`, async () => (await rig.direct.nodes()).some(n => n.name === NODE && n.status !== "online"), 60_000);
    await delay(300);
    const filed = await h.act({ type: "lane.file", text: "Check the queue.", engine: "claude" }, appKey());
    const creates = rig.tap.opsOf("session.create").map(op => ({ node: op.node, ok: isRecord(op.answer) && op.answer.ok === true }));
    const up = await h.relay();
    const ready = await up.initialize();
    up.stop();
    await second.fake.close();
    await rig.until(`${second.name}'s daemon no longer up`, async () => (await second.sessiond()) !== "up", 20_000);
    await delay(300);
    const down = await h.relay();
    const refused = await down.initialize();
    down.stop();
    expect({
      filed: filed.status, creates,
      initialize: { whileUp: ready?.error ?? "ok", whileDown: refused?.error?.code ?? "ok" },
    }, "lane.file goes to the node that is up, and initialize says no host once none is").toEqual({
      filed: 200, creates: [{ node: second.name, ok: true }],
      initialize: { whileUp: "ok", whileDown: -32051 },
    });
  });
});
