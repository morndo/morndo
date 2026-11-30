// The sidebar names the Manager's cockpit lane and whether it is a window or a session (contract 1.5.0), from the
// roster, so the Mac's chat follows the Manager without guessing from a title.
import { afterEach, describe, expect, it } from "vitest";
import { workerId, type RosterEntry } from "@morndo/domain";
import { cockpitLaneId, sidebarView } from "../src/application/cockpit.ts";
import type { SessionLaneListing } from "../src/application/ports.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

function lane(id: string, name: string): RosterEntry {
  return {
    id: workerId(id), name, location: name, node: "local",
    title: null, lastMessageAt: null, needsYou: false, waitingOn: null, state: "quiet", changedAt: 1, offline: false,
  };
}

const SESSION: SessionLaneListing = { engine: "claude", host: "local", sessionId: "s-1", state: "running", pending: 0, asks: [] };

describe("the sidebar's manager", () => {
  it("is a window while the Manager is a tmux pane", () => {
    const view = sidebarView([lane("local.manager", "manager"), lane("local.scribe", "scribe")], "manager");
    expect(view.manager).toEqual({ laneId: cockpitLaneId("local.manager"), kind: "window" });
  });

  it("is a session while the Manager is a session lane", () => {
    const id = "local.session.3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
    const view = sidebarView([lane(id, "manager"), lane("local.scribe", "scribe")], "manager", found => (found === id ? SESSION : null));
    expect(view.manager).toEqual({ laneId: cockpitLaneId(id), kind: "session" });
  });

  it("is absent while the Manager has no lane, and while two lanes claim the name", () => {
    expect(sidebarView([lane("local.scribe", "scribe")], "manager").manager).toBeUndefined();
    expect(sidebarView([lane("a.manager", "manager"), lane("b.manager", "manager")], "manager").manager).toBeUndefined();
  });

  it("is served by the hub and valid against the contract", async () => {
    const tmux = {
      listWorkers: async () => [
        { id: "local.manager", name: "manager", location: "manager", node: "local", offline: false },
        { id: "local.scribe", name: "scribe", location: "scribe", node: "local", offline: false },
      ],
      captureMany: async (ids: string[]) => new Map(ids.map(id => [id, "$ "])),
    };
    const observation = new ObservationService(tmux, 60_000);
    await observation.poll();
    const started = await startInProcessHub({ observation, officeName: "North Annex" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/sidebar", cookie);
    const view = expectContract<{ manager?: { laneId: string; kind: string } }>("SidebarView", got.status, got.body);
    expect(view.manager).toEqual({ laneId: cockpitLaneId("local.manager"), kind: "window" });
  });
});
