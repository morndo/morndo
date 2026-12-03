// A cockpit lane whose first line is the Manager's name does not take that title. The hub treats the
// protected name as taken, so the filed lane is the next number.
import { describe, expect, it } from "vitest";
import { SessionCommands } from "../src/application/session-commands.ts";
import { carryOut } from "./helpers/session-execute.ts";
import type { OpOutcome, SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

describe("a cockpit lane and the Manager's title", () => {
  it("files the lane under the next title when the first line is the protected name", async () => {
    const titles: string[] = [];
    const lanes = {
      nodeForCreate: () => "pc",
      claudeReadiness: () => "unknown",
      isHost: () => true,
      titles: () => [],
      registeredNames: async () => [],
      protectedTitle: () => "manager",
      laneNamed: async () => null,
      noteCreated: () => `pc.session.${SID}`,
      op: async (_node: string, _op: string, args: Record<string, unknown>) => {
        titles.push(String(args.title));
        const made: OpOutcome = { ok: true, result: { sessionId: SID, laneId: `pc.session.${SID}` } };
        return made;
      },
    };
    const commands = new SessionCommands(lanes as unknown as SessionLanes);
    const out = await carryOut(commands, { type: "lane.file", text: "manager\nLook at the harbour light.", engine: "claude" }, null);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(titles).toEqual(["manager 2"]);
  });
});
