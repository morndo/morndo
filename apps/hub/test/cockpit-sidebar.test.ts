// Sidebar and lane views (H4.3, H4.4). One lane per roster lane, a stable cockpit id, the roster's own state words.
// A tmux lane has no session. An id the roster does not have is 404.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LaneView, SidebarLane, SidebarView } from "@morndo/cockpit-api";
import { workerId, type RosterEntry } from "@morndo/domain";
import { redactKeyMaterial } from "@morndo/protocol";
import { sidebarView } from "../src/application/cockpit-views/sidebar.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import {
  COCKPIT_ID, assertRoster, expectApiError, expectContract, expectOwner, readCockpit, signedCookie, startRosterHub, type RosterHub,
} from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let opened: RosterHub | null = null;
let cookie = "";
let extra: InProcessHub | null = null;
beforeAll(async () => {
  opened = await startRosterHub("North Annex");
  cookie = await signedCookie(opened.hub);
});
afterAll(async () => { await opened?.close(); opened = null; });
afterEach(async () => { await extra?.close(); extra = null; });

function live(): RosterHub {
  if (!opened) throw new Error("roster hub did not start");
  return opened;
}

async function sidebar(): Promise<SidebarView> {
  const got = await readCockpit(live().hub, "/api/cockpit/sidebar", cookie);
  return expectContract<SidebarView>("SidebarView", got.status, got.body);
}

function byTitle(lanes: readonly SidebarLane[]): Map<string, SidebarLane> {
  const map = new Map<string, SidebarLane>();
  for (const lane of lanes) {
    if (map.has(lane.title)) throw new Error(`two lanes titled ${lane.title}`);
    map.set(lane.title, lane);
  }
  return map;
}

describe("cockpit sidebar", () => {
  it("lists one sidebar lane per roster lane, with no groups, the page pins by default, and a pin limit of 12", async () => {
    const words = assertRoster(live().observation);
    const view = await sidebar();
    expect(view.groups).toEqual([]);
    expect(view.pinLimit).toBe(12);
    expect(view.pins.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-pulls", "t-skills"]);
    expect(view.pinnable.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-pulls", "t-skills"]);
    expect(view.managerLanes.map(lane => lane.title).sort()).toEqual([...words.keys()].sort());
  });

  it("groups a placed lane under its project", async () => {
    const hub = extra = await startInProcessHub({ observation: live().observation });
    const ownerCookie = await signedCookie(hub);
    const token = hub.agents.issue("sample-manager", "manager").secret;
    const headers = { authorization: `Bearer ${token}` };
    expect((await hub.post("/api/agent/topics", { name: "Sample project", module: "dev" }, headers)).status).toBe(201);
    expect((await hub.post("/api/agent/lanes/builder/topic", { topicId: "sample-project" }, headers)).status).toBe(200);
    const got = await readCockpit(hub, "/api/cockpit/sidebar", ownerCookie);
    const view = expectContract<SidebarView>("SidebarView", got.status, got.body);
    expect(view.groups).toMatchObject([{ id: "sample-project", lanes: [{ title: "builder" }], stateWord: "Working" }]);
    expect(view.managerLanes.map(lane => lane.title)).not.toContain("builder");
  });

  it("refuses to place a lane into a topic of another module, and says why", async () => {
    const hub = extra = await startInProcessHub({ observation: live().observation });
    const ownerCookie = await signedCookie(hub);
    const token = hub.agents.issue("sample-manager", "manager").secret;
    const headers = { authorization: `Bearer ${token}` };
    expect((await hub.post("/api/agent/topics", { name: "Sample launch", module: "gtm" }, headers)).status).toBe(201);
    const refused = await hub.post("/api/agent/lanes/builder/topic", { topicId: "sample-launch" }, headers);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "builder belongs to Development, and sample-launch to Go to market." });
    const got = await readCockpit(hub, "/api/cockpit/sidebar", ownerCookie);
    const view = expectContract<SidebarView>("SidebarView", got.status, got.body);
    expect(view.managerLanes.map(lane => lane.title)).toContain("builder");
    const topic = await readCockpit(hub, "/api/cockpit/topics/sample-launch", ownerCookie);
    expect(topic.body).toMatchObject({ lanes: [] });
  });

  it("gives each lane a cockpit id inside the id pattern", async () => {
    const workers = live().observation.snapshot().workers;
    expect(workers.every(worker => worker.id.includes("."))).toBe(true);
    const view = await sidebar();
    for (const lane of view.managerLanes) expect(lane.id).toMatch(COCKPIT_ID);
    expect(new Set(view.managerLanes.map(lane => lane.id)).size).toBe(view.managerLanes.length);
  });

  it("keeps the same id on every read", async () => {
    const first = await sidebar();
    const second = await sidebar();
    expect(second.managerLanes.map(lane => [lane.title, lane.id])).toEqual(first.managerLanes.map(lane => [lane.title, lane.id]));
  });

  it("gives different ids to lanes whose names differ only in case or punctuation", async () => {
    const lanes = byTitle((await sidebar()).managerLanes);
    const alpha = lanes.get("Alpha");
    const lower = lanes.get("alpha");
    const dotted = lanes.get("north.star");
    const dashed = lanes.get("north-star");
    if (!alpha || !lower || !dotted || !dashed) throw new Error("name pairs missing from the sidebar");
    expect(alpha.id).not.toBe(lower.id);
    expect(dotted.id).not.toBe(dashed.id);
  });

  it("gives a pattern id to a worker id with dots, capitals and underscores", async () => {
    // The fleet's worker id cannot carry a capital or an underscore, so this roster is listed directly.
    // PC.Box_1 and pc.box-1 slug to the same letters; the hash is what keeps the cockpit ids apart.
    const workers = [
      { id: "PC.Box_1", name: "Keeper", location: "keeper", node: "local", offline: false },
      { id: "pc.box-1", name: "keeper", location: "kept", node: "local", offline: false },
    ];
    const observation = new ObservationService({
      listWorkers: async () => workers,
      captureMany: async ids => new Map(ids.map(id => [id, "$ "])),
    }, 60_000);
    await observation.poll();
    expect(observation.snapshot().workers.map(worker => worker.id).sort()).toEqual(["PC.Box_1", "pc.box-1"]);
    expect(slug("PC.Box_1")).toBe(slug("pc.box-1"));
    extra = await startInProcessHub({ observation, officeName: "North Annex" });
    const cookie = await signedCookie(extra);
    const got = await readCockpit(extra, "/api/cockpit/sidebar", cookie);
    const view = expectContract<SidebarView>("SidebarView", got.status, got.body);
    const lanes = byTitle(view.managerLanes);
    const keeper = lanes.get("Keeper");
    const lower = lanes.get("keeper");
    if (!keeper || !lower) throw new Error("charset lanes missing from the sidebar");
    expect(keeper.id).toMatch(COCKPIT_ID);
    expect(lower.id).toMatch(COCKPIT_ID);
    expect(keeper.id).not.toBe(lower.id);
  });

  it("uses only the roster's state words and names the principal as the lead", async () => {
    const words = assertRoster(live().observation);
    const view = await sidebar();
    expect([...new Set(view.managerLanes.map(lane => lane.stateWord))].sort()).toEqual(["idle", "needs you", "offline", "working"]);
    for (const lane of view.managerLanes) {
      expect(lane.stateWord).toBe(words.get(lane.title));
      expect(lane.leadName).toBe("You");
    }
  });

  it("serves each roster lane with session null", async () => {
    const words = assertRoster(live().observation);
    const lanes = byTitle((await sidebar()).managerLanes);
    expect([...lanes.keys()].sort()).toEqual([...words.keys()].sort());
    for (const [title, lane] of lanes) {
      const got = await readCockpit(live().hub, `/api/cockpit/lanes/${encodeURIComponent(lane.id)}`, cookie);
      const view = expectContract<LaneView>("LaneView", got.status, got.body);
      expect(view.session).toBeNull();
      expect(view.id).toBe(lane.id);
      expect(view.title).toBe(title);
      expect(view.stateWord).toBe(words.get(title));
      expect(view.leadName).toBe("You");
      expectOwner(view.lead, "North Annex");
      expect(view).toMatchObject({
        topicId: null, decisionId: null, model: null, groupId: null, scheduleId: null, attachment: null,
        tries: null, waitsFor: null, handover: null, reminder: null, after: null, afterNext: null, afterNextAt: null,
        next: null, nextAt: null, closedAt: null, approveLabel: null, ask: null, delay: null, recommendation: null,
        short: null, shortAfter: null, yours: null, waitsOnResource: null,
        acts: [], steps: [], checks: [], crew: [], made: [], thumbs: [],
        asked: "", doneNote: "", status: "", chain: false, fresh: false,
        standing: { headline: "", detail: "" }, askedMeta: { source: "", note: null },
      });
    }
  });

  it("answers 404 for a lane id not in the roster", async () => {
    const got = await readCockpit(live().hub, "/api/cockpit/lanes/not-a-lane", cookie);
    expect(got.status).toBe(404);
    expectApiError(404, got.body);
  });
});

function slug(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

describe("owner sidebar activity", () => {
  function row(overrides: Partial<RosterEntry>, question?: () => string) {
    const lane: RosterEntry = {
      id: workerId("desk.1"), node: "desk", name: "paper", location: "desk", offline: false,
      state: "active", changedAt: 1234, title: "Sort notes", lastMessageAt: null, needsYou: false, waitingOn: null,
      ...overrides,
    };
    return sidebarView([lane], "manager", undefined, undefined, question).managerLanes[0];
  }

  it("resolves the owner's live question through the sidebar route and workViews", async () => {
    const { observation } = live();
    const snapshot = observation.snapshot();
    const worker = snapshot.workers.find(entry => entry.name === "builder");
    if (!worker) throw new Error("Missing sample worker");
    const roster = vi.spyOn(observation, "snapshot").mockReturnValue({
      ...snapshot, workers: [{ ...worker, needsYou: true, waitingOn: "q:proof" }],
    });
    const questions = vi.spyOn(observation, "openQuestions").mockReturnValue([{
      id: "ask", at: 1234, author: { kind: "agent", name: "builder" },
      kind: "question", text: "Send the draft?", questionId: "proof",
    }]);
    try {
      expect((await sidebar()).managerLanes[0]).toMatchObject({ title: "builder", doing: "Send the draft?" });
      expect(questions).toHaveBeenCalledWith(worker.id);
    } finally {
      questions.mockRestore();
      roster.mockRestore();
    }
  });

  it.each(["menu: rework the header", "q: open points"])("keeps a working title %s", title => {
    expect(row({ title })?.doing).toBe(title);
  });

  it.each([
    [{ needsYou: true, waitingOn: "Check the proof" }, "Check the proof"],
    [{ state: "active" }, "Sort notes"],
    [{ state: "quiet" }, "Sort notes"],
    [{ title: null }, undefined],
  ] as const)("projects the roster for %j", (input, words) => {
    const lane = row(input);
    expect(lane?.changedAt).toBe("1970-01-01T00:00:01.234Z");
    expect(lane?.doing).toBe(words);
  });

  it("folds a line break and caps the displayed line at 120 characters", () => {
    expect(row({ title: "Read\n  " + "x".repeat(300) })?.doing).toBe("Read " + "x".repeat(115));
  });

  it("keeps menu and question identities out of owner text", () => {
    expect(row({ needsYou: true, waitingOn: "menu:sample" })?.doing).toBeUndefined();
    const waiting = { needsYou: true, waitingOn: "q:proof" };
    expect(row(waiting)?.doing).toBeUndefined();
    expect(row(waiting, () => "Send the draft?")?.doing).toBe("Send the draft?");
  });

  it("redacts agent words before clipping", () => {
    const line = "Check sk-" + "x".repeat(300);
    expect(redactKeyMaterial(line)).not.toContain("xxxx");
    expect(row({ title: line })?.doing).toBe(redactKeyMaterial(line));
  });
});
