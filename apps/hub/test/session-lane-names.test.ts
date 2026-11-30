// A Claude Code lane is led by Claude; a PTY lane and a tmux lane stay the owner's (web slice W7). A lane that
// was just filed is named the same way, and a lane that waits still waits for the owner. Made-up roster only.
import { afterEach, describe, expect, it } from "vitest";
import { validate, type LaneView, type SidebarView } from "@morndo/cockpit-api";
import { workerId, type RosterEntry } from "@morndo/domain";
import { laneView } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import type { SessionLaneListing } from "../src/application/ports.ts";
import { COCKPIT_ID, expectContract, expectOwner, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const CLAUDE = "11111111-1111-4111-8111-111111111111";
const PTY = "22222222-2222-4222-8222-222222222222";
const FILED = "44444444-4444-4444-8444-444444444444";
const claudeId = `pc.session.${CLAUDE}`;
const ptyId = `pc.session.${PTY}`;

const session = (sessionId: string, engine: "claude" | "pty", state: SessionLaneListing["state"], pending: number): SessionLaneListing =>
  ({ engine, host: "pc", sessionId, state, pending, asks: [] });

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

describe("who leads a lane", () => {
  it("names Claude on a Claude Code lane, keeps the owner on a PTY lane and a tmux lane, and waits for the owner", async () => {
    const workers = [
      { id: claudeId, name: "notes", location: "session", node: "pc", offline: false, session: session(CLAUDE, "claude", "waiting", 1) },
      { id: ptyId, name: "shell", location: "session", node: "pc", offline: false, session: session(PTY, "pty", "idle", 0) },
      { id: "%9", name: "mail", location: "mail", node: "pc", offline: false },
      { id: `pc.session.${FILED}`, name: "draft", location: "session", node: "pc", offline: false, session: session(FILED, "claude", "starting", 0) },
    ];
    const observation = new ObservationService({
      listWorkers: async () => workers,
      captureMany: async ids => new Map(ids.map(id => [id, "$ "])),
    }, 60_000);
    await observation.poll();
    hub = await startInProcessHub({ observation, officeName: "North Annex" });
    const cookie = await signedCookie(hub);
    const sidebar = expectContract<SidebarView>("SidebarView", (await readCockpit(hub, "/api/cockpit/sidebar", cookie)).status, (await readCockpit(hub, "/api/cockpit/sidebar", cookie)).body);
    const lead = new Map(sidebar.managerLanes.map(lane => [lane.title, lane.leadName]));
    expect(Object.fromEntries(lead)).toEqual({ notes: "Claude", shell: "You", mail: "You", draft: "Claude" });

    const lane = async (title: string) => {
      const row = sidebar.managerLanes.find(item => item.title === title);
      if (!row) throw new Error(`${title} is not on the sidebar`);
      const got = await readCockpit(hub!, `/api/cockpit/lanes/${encodeURIComponent(row.id)}`, cookie);
      return expectContract<LaneView>("LaneView", got.status, got.body);
    };
    const notes = await lane("notes");
    const shell = await lane("shell");
    const mail = await lane("mail");
    const draft = await lane("draft");
    expect(notes.lead).toMatchObject({ id: "claude", kind: "agent", name: "Claude", shortName: "Claude", engine: "Claude Code" });
    expect(notes.lead.id).toMatch(COCKPIT_ID);
    expect(notes.leadName).toBe("Claude");
    expect(notes.waitsFor).toEqual(shell.lead);
    expectOwner(shell.lead, "North Annex");
    expect(shell.leadName).toBe("You");
    expect(shell.session?.engine).toBe("pty");
    expect(mail.session).toBeNull();
    expectOwner(mail.lead, "North Annex");
    expect(mail.leadName).toBe("You");
    expect(mail.waitsFor).toBeNull();
    expect(draft.leadName).toBe("Claude");
    expect(draft.lead.kind).toBe("agent");
    expect(draft.session?.state).toBe("starting");
    expect(draft.waitsFor).toBeNull();
  });

  it("names Claude on a lane filed before the roster lists it, and still waits for the owner", () => {
    const entry: RosterEntry = {
      id: workerId(`pc.session.${FILED}`), name: "fresh", location: "session", node: "pc", offline: false,
      state: "quiet", changedAt: 0, title: null, lastMessageAt: null, needsYou: true, waitingOn: null,
    };
    const view = laneView(entry, "North Annex", session(FILED, "claude", "starting", 1));
    const parsed = validate("LaneView", view);
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("; ")).toBe(true);
    expect(view.lead).toMatchObject({ id: "claude", kind: "agent", name: "Claude", shortName: "Claude", engine: "Claude Code" });
    expect(view.leadName).toBe("Claude");
    expect(view.waitsFor).toMatchObject({ id: "owner", kind: "person", shortName: "You", name: "North Annex" });
    expect(view.session).toMatchObject({ engine: "claude", state: "starting" });
  });
});
