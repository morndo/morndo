import { describe, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { leadForEngine } from "../src/application/cockpit-views/actors.ts";
import { LaneRecords } from "../src/application/lane-records.ts";
import type { OpOutcome } from "../src/application/session-lanes.ts";
import { KEY, lanesWith, OWNER, pipelineRig, SID } from "./helpers/pipeline-boot.ts";

const node = "sample-host";
const session = `${node}.session.${SID}`;
const disabled = (op: string) => `this node's policy does not allow ${op}`;
const denied = (message: string) => ({ ok: false, code: "denied", executed: "no", message, rpcCode: null } as const);

describe("stop refusals", () => {
  const rig = pipelineRig();

  function setup(id: string, answer: OpOutcome) {
    const laneId = cockpitLaneId(id);
    const title = "Sample queue";
    const { lanes, calls } = lanesWith({ answer: () => answer });
    Object.assign(lanes, {
      protectedTitle: () => "Sample manager",
      stateOf: () => "running",
      byCockpitId: () => ({ node, sessionId: SID, laneId: id, title }),
      stopWindow: async () => {
        calls.push({ node, op: "lane.stop", args: {}, key: undefined });
        return answer;
      },
    });
    const { commands, store } = rig.boot(lanes, { options: {
      lane: () => ({ identity: { id, name: title }, node, placeable: true, lead: leadForEngine("pty", "Sample Owner") }),
    } });
    const run = (act: string) => commands.run(OWNER, { type: "lane.act", act, laneId }, KEY);
    return { run, calls, store, laneId };
  }

  it.each([
    { act: "close", id: "%7", op: "lane.stop", status: 409, code: "conflict" },
    { act: "close", id: session, op: "session.stop", status: 409, code: "conflict" },
    { act: "stop", id: session, op: "session.stop", status: 403, code: "forbidden" },
  ])("$act refused by $op leaves the lane open and retries the same key", async ({ act, id, op, status, code }) => {
    const { run, calls, store, laneId } = setup(id, denied(disabled(op)));
    const first = await run(act);
    expect(new LaneRecords(store).closed(laneId)).toBeUndefined();
    expect(store.db.prepare("SELECT stop_requested_at FROM lane_state_marks WHERE cockpit_id = ?").get(laneId)).toBeUndefined();
    expect(await run(act)).toEqual(first);
    expect(calls.map(call => call.op)).toEqual([op, op]);
    expect(first).toMatchObject({ status, body: { code, detail: "Stopping is switched off here for now." } });
  });

  const protectedLane = "This lane can't be closed from here.";
  const protectedSession = "This node's policy protects that lane.";
  it.each([
    { out: denied("this node's policy protects that lane from lane.stop"), close: protectedLane, stop: protectedSession },
    { out: denied(disabled("lane.stop")), close: protectedLane, stop: protectedSession },
    { out: denied(disabled("session.stop") + "."), close: protectedLane, stop: protectedSession },
    { out: { ...denied(disabled("session.stop")), code: "not_allowed" }, close: protectedLane, stop: disabled("session.stop") },
    { out: { ...denied(disabled("session.stop")), code: "node_offline" }, close: "sample-host is offline, so the lane can't be closed now.", stop: "No session host is connected." },
    { out: { ...denied(disabled("session.stop")), executed: "maybe" as const }, close: protectedLane, stop: "The session host may have stopped the session. Look at the lane before you try again." },
  ])("keeps the existing words for $out.code / $out.executed / $out.message", async ({ out, close, stop }) => {
    const { run } = setup(session, out);
    expect(await run("close")).toMatchObject({ body: { detail: close } });
    expect(await run("stop")).toMatchObject({ body: { detail: stop } });
  });

  it("checks the operation when closing a window or restarting a session", async () => {
    const { run } = setup("%7", denied(disabled("session.stop")));
    expect(await run("close")).toMatchObject({ body: { detail: protectedLane } });
    expect(await run("restart")).toMatchObject({ body: { detail: protectedSession } });
  });
});
