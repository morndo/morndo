// A daemon that accepted the connection and then stopped answering, and an inventory that names how many
// live sessions did not fit. Both have to parse or the frame is dropped.
import { describe, expect, it } from "vitest";
import { AgentFrames, decodeValue } from "../src/index.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const health = {
  memTotal: 1, memAvailable: 1, psiSome10: null, psiFull10: null, diskFreeHome: 1, load1: 0,
  tmuxOk: true, wallClock: 1, spoolDepth: 0, drops: 0,
};

describe("session daemon health", () => {
  it("accepts stuck, and an inventory that says how many sessions it left out", () => {
    const decoded = decodeValue(AgentFrames, {
      v: 1, t: "ev.health", health: { ...health, sessiond: { state: "stuck", reason: "the session daemon accepted the connection and stopped answering" } },
    });
    expect(decoded.kind).toBe("ok");
    if (decoded.kind === "ok" && decoded.frame.t === "ev.health") {
      expect(decoded.frame.health.sessiond).toEqual({ state: "stuck", reason: "the session daemon accepted the connection and stopped answering" });
    }
    const inventory = decodeValue(AgentFrames, {
      v: 1, t: "ev.inventory", invVersion: 4, panes: [],
      sessions: [{
        sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", cwd: "/work/notes",
        state: "idle", pendingActions: 0, createdAt: "2026-11-28T12:00:00.000Z",
      }],
      sessionsOmitted: 12,
    });
    expect(inventory.kind).toBe("ok");
    if (inventory.kind === "ok" && inventory.frame.t === "ev.inventory") {
      expect(inventory.frame.sessionsOmitted).toBe(12);
    }
  });
});
