// The rights table, end to end (S9, H20 to H22, H24): five readers (the owner; a member with all of the first topic; one with
// view; one with no grant; one invited with view) read every view and run every command of phase 1, and each answer is what the
// plan's table says. The last test reads everything every member can reach and finds no id or name outside their access.
// Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { HistoryPage, LaneView, SidebarView, TopicView } from "@morndo/cockpit-api";
import { COMMAND_BODIES } from "./helpers/commands.ts";
import { expectApiError, expectContract, delay, type OpenFeed } from "./helpers/cockpit.ts";
import { PEOPLE, READERS, startRights, strings, T1, T2, T3, type Reader, type Rig } from "./helpers/rights.ts";

let rig: Rig | null = null;
const feeds: OpenFeed[] = [];
afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.ws.terminate();
  await rig?.close();
  rig = null;
});

type Statuses = readonly [number, number, number, number, number];
const ALL = [200, 200, 200, 200, 200] as const;
const OWNERS = [200, 403, 403, 403, 403] as const;
const MISSING = [404, 403, 403, 403, 403] as const;
const ids = (view: SidebarView) => view.groups.map(group => group.id);
const pageIds = (view: SidebarView) => view.pinnable.map(pin => pin.id);

it("each reader gets exactly the views the table allows, cut as it says", async () => {
  const r = rig = await startRights();
  const { build, bare } = r.lanes;
  const views: [string, string | null, Statuses][] = [
    ["/workspace", "WorkspaceView", ALL], ["/settings", "SettingsView", ALL], ["/recent", "RecentView", ALL], ["/sidebar", "SidebarView", ALL],
    [`/topics/${T1}`, "TopicView", [200, 200, 200, 404, 200]],
    [`/topics/${T1}/history`, "HistoryPage", [200, 200, 403, 404, 403]],
    [`/topics/${T1}/access`, "AccessView", OWNERS],
    ["/members", "MembersView", OWNERS], ["/manager", "ManagerView", OWNERS], ["/skills", "SkillsView", OWNERS],
    ["/usage", "UsageView", OWNERS], ["/pulls", "PullsView", ALL], ["/comments/some-thread", null, MISSING],
    ["/accounts", "AccountsView", OWNERS],
    [`/lanes/${build}`, "LaneView", [200, 200, 403, 404, 403]],
    [`/lanes/${bare}`, "LaneView", [200, 404, 404, 404, 404]],
    ["/brief", "BriefView", ALL], ["/decisions", "DecisionQueueView", ALL], ["/drafts", "DraftsView", ALL], ["/models", "ModelsView", ALL],
    ["/decisions/decision-1", null, [404, 404, 404, 404, 404]], ["/threads/thread-1", null, [404, 404, 404, 404, 404]],
  ];
  const wrong: string[] = [];
  for (const [path, def, statuses] of views) {
    for (const [i, reader] of READERS.entries()) {
      const got = await r.get(reader, path);
      if (got.status !== statuses[i]) { wrong.push(`${reader} ${path}: ${got.status}, the table says ${statuses[i]}`); continue; }
      if (got.status === 200 && def) expectContract(def, got.status, got.body);
      else expectApiError(got.status, got.body);
    }
  }
  expect(wrong).toEqual([]);

  // /sidebar: the module's topics, the Manager's lanes for the owner; readable topics, lanes of the topics they hold all of, no
  // Manager lanes for a member; and what a member may pin is the pages they can open and the topics they can read.
  const sidebar = async (who: Reader) => { const got = await r.get(who, "/sidebar"); return expectContract<SidebarView>("SidebarView", got.status, got.body); };
  const owner = await sidebar("owner");
  expect([...ids(owner)].sort()).toEqual([T1, T3, T2].sort());
  expect(owner.managerLanes.map(lane => lane.id)).toEqual([bare]);
  expect(pageIds(owner).slice(0, 4)).toEqual(["t-brief", "t-decide", "t-pulls", "t-skills"]);
  expect(pageIds(owner).slice(4).sort()).toEqual([`p-${T1}`, `p-${T2}`, `p-${T3}`].sort());
  const ada = await sidebar("ada");
  expect([...ids(ada)].sort()).toEqual([T1, T3].sort());
  expect(ada.groups.find(group => group.id === T1)?.lanes.map(lane => lane.id)).toEqual([build]);
  expect(ada.groups.find(group => group.id === T3)?.lanes).toEqual([]);
  expect(owner.groups.find(group => group.id === T1)?.lanes[0]?.changedAt).toBeDefined();
  const shared = ada.groups.flatMap(group => group.lanes);
  expect(shared.some(lane => "doing" in lane || "changedAt" in lane)).toBe(false);
  expect(ada.managerLanes).toEqual([]);
  expect(ada.manager).toBeUndefined();
  expect(pageIds(ada).slice(0, 2)).toEqual(["t-brief", "t-decide"]);
  expect(pageIds(ada).slice(2).sort()).toEqual([`p-${T1}`, `p-${T3}`].sort());
  expect(ada.pins.map(pin => pin.id), "a new person starts with the pages they can open").toEqual(["t-brief", "t-decide"]);
  for (const who of ["ben", "dev"] as const) {
    const view = await sidebar(who);
    expect([who, ids(view), view.groups[0]?.lanes, view.managerLanes]).toEqual([who, [T1], [], []]);
    expect(pageIds(view)).toEqual(["t-brief", "t-decide", `p-${T1}`]);
  }
  const cleo = await sidebar("cleo");
  expect([ids(cleo), cleo.managerLanes, pageIds(cleo)]).toEqual([[], [], ["t-brief", "t-decide"]]);

  // /topics/{id}: full for the owner and all; for view, the name, kind, icon, health, viewer and seenBy and nothing else
  const topic = async (who: Reader) => { const got = await r.get(who, `/topics/${T1}`); return expectContract<TopicView>("TopicView", got.status, got.body); };
  const full = await topic("ada");
  expect(full.viewer).toMatchObject({ role: "all", sharedBy: expect.objectContaining({ id: "owner" }) });
  expect(full.lanes.map(lane => lane.id)).toEqual([build]);
  expect(full.history).not.toBeNull();
  expect((await topic("owner")).viewer.role).toBe("owner");
  for (const who of ["ben", "dev"] as const) {
    const cut = await topic(who);
    expect([who, cut.viewer.role, cut.lanes, cut.tasks, cut.history, cut.name, cut.kind, cut.icon]).toEqual([who, "view", [], [], null, "Sample project", "project", "file"]);
    expect(cut.health).toBeTruthy();
    expect(cut.seenBy.map(face => [face.id, face.access, face.pending]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [PEOPLE.ada.id, "work", false], [PEOPLE.ben.id, "view", false], [PEOPLE.dev.id, "view", true],
    ]);
  }
  // a lane the reader holds all of reads as the owner's does; the unplaced one is the owner's alone
  const lane = await r.get("ada", `/lanes/${build}`);
  expect(expectContract<LaneView>("LaneView", lane.status, lane.body).topicId).toBe(T1);
  const history = await r.get("ada", `/topics/${T1}/history`);
  expectContract<HistoryPage>("HistoryPage", history.status, history.body);
});

it("each reader may run exactly the commands the table allows", async () => {
  const r = rig = await startRights();
  const { build, bare } = r.lanes;
  const inv = (who: string) => `invite-${who}`;
  const now = Date.now();
  for (const who of ["ada", "ben", "cleo", "dev"] as const) {
    r.hub.store.db.prepare("INSERT INTO invitations (id, person_id, token_id, code_hash, topic_id, invited_at) VALUES (?, ?, ?, 'digest', ?, ?)")
      .run(inv(who), PEOPLE[who].id, `token-${who}`, T1, now);
  }
  const invite = await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Zed Hollow" }, "rig-zed");
  const zed = (invite.body as { invitation?: { invitationId: string } }).invitation?.invitationId ?? "";
  expect(zed, JSON.stringify(invite.body)).not.toBe("");
  // a lane of the first topic for each reader to undo (the undo removes it)
  const undoable: Record<string, string> = {};
  for (const who of [...READERS]) undoable[who] = ((await r.post("owner", { type: "lane.file", text: `Tidy the ${who} notes.`, topicId: T1 })).body as { laneId: string }).laneId;

  const rows: [string, (who: Reader) => unknown, Statuses][] = [
    ["lane.file into the topic", () => ({ type: "lane.file", text: "Look at the logs.", topicId: T1 }), [200, 200, 403, 404, 403]],
    ["lane.file without a topic", () => ({ type: "lane.file", text: "Look at the other logs." }), [200, 403, 403, 403, 403]],
    ["lane.file to the Manager", () => ({ type: "lane.file", text: "Ask the manager.", toManager: true }), [200, 403, 403, 403, 403]],
    ["lane.move in its own topic", () => ({ type: "lane.move", laneId: build, topicId: T1 }), [200, 200, 403, 404, 403]],
    ["lane.act", () => ({ type: "lane.act", laneId: build, act: "stop" }), [200, 200, 403, 404, 403]],
    ["lane.act on an unplaced lane", () => ({ type: "lane.act", laneId: bare, act: "restart" }), [200, 404, 404, 404, 404]],
    ["lane.move of an unplaced lane", () => ({ type: "lane.move", laneId: bare, topicId: T1 }), [200, 404, 404, 404, 404]],
    ["lane.undoFile", (who: Reader) => ({ type: "lane.undoFile", laneId: undoable[who] }), [200, 200, 403, 404, 403]],
    ["topic.seen", () => ({ type: "topic.seen", topicId: T1 }), [200, 200, 200, 404, 403]],
    ["prefs.set", () => ({ type: "prefs.set", chatMode: "sidebar" }), [200, 200, 200, 200, 403]],
    ["pin.add", () => ({ type: "pin.add", pinId: "t-brief" }), [200, 200, 200, 200, 403]],
    ["recent.visit", () => ({ type: "recent.visit", target: { kind: "brief", id: null } }), [200, 200, 200, 200, 403]],
    ["module.switch", () => ({ type: "module.switch", moduleId: "dev" }), [200, 200, 200, 200, 403]],
    ["access.set", () => ({ type: "access.set", topicId: T1, personId: PEOPLE.ben.id, access: { kind: "view" } }), [200, 403, 403, 403, 403]],
    ["access.invite", (who: Reader) => ({ type: "access.invite", topicId: T1, nameOrEmail: `${who}-friend@example.test` }), [200, 403, 403, 403, 403]],
    ["comment.create", () => COMMAND_BODIES["comment.create"], [200, 403, 403, 403, 403]],
    ["access.accept of their own invitation", (who: Reader) => ({ type: "access.accept", invitationId: inv(who === "owner" ? "ada" : who) }), [403, 200, 200, 200, 200]],
    ["access.revoke", () => ({ type: "access.revoke", invitationId: zed }), [200, 403, 403, 403, 403]],
  ];
  const wrong: string[] = [];
  // The owner goes last: a revoke or a move is theirs to make, and what it changes is nobody else's to see.
  for (const [name, body, statuses] of rows) {
    for (const [i, who] of [...READERS.entries()].reverse()) {
      const got = await r.post(who, body(who));
      if (got.status !== statuses[i]) { wrong.push(`${who} ${name}: ${got.status} ${JSON.stringify(got.body).slice(0, 160)}, the table says ${statuses[i]}`); continue; }
      if (got.status === 200) expectContract("CommandResult", got.status, got.body);
      else expectApiError(got.status, got.body);
    }
  }
  expect(wrong).toEqual([]);

  // ada works lanes as herself: the fleet is asked as her person id, and the topic's record names her
  expect(r.fleet.creates().filter(call => call.person === PEOPLE.ada.id)).toHaveLength(1);
  expect(r.fleet.creates().filter(call => call.person === "owner").length).toBeGreaterThan(1);
  const history = await r.get("owner", `/topics/${T1}/history`);
  const lines = (history.body as HistoryPage).days.flatMap(day => day.entries.flatMap(entry => (entry.kind === "event" ? [entry] : [])));
  expect(lines.filter(line => line.actor.id === PEOPLE.ada.id).map(line => line.text)).toEqual(expect.arrayContaining([expect.stringContaining("Filed")]));

  // `lane.move` needs the lane's topic and the new one both: ada has all of the third topic and none of the second
  expect((await r.post("ada", { type: "lane.move", laneId: build, topicId: T2 })).status).toBe(404);
  expect((await r.post("ada", { type: "lane.move", laneId: build, topicId: T3 })).status).toBe(200);
  expect((await r.post("ada", { type: "lane.move", laneId: build, topicId: T1 })).status).toBe(200);
  // the owner's lane in the second topic is outside ada's reach, and a lead must be someone who may work the topic
  expect((await r.post("ada", { type: "lane.act", laneId: r.lanes.other, act: "stop" })).status).toBe(404);
  expect((await r.post("ada", { type: "lane.file", text: "Lead it.", topicId: T1, leadId: PEOPLE.ben.id })).status).toBe(403);
  expect((await r.post("ada", { type: "lane.file", text: "Lead it myself.", topicId: T1, leadId: PEOPLE.ada.id })).status).toBe(200);
});

it("no answer to a member names a topic, lane or person outside their access", async () => {
  const r = rig = await startRights();
  const members = ["ada", "ben", "cleo", "dev"] as const;
  const heard = new Map<string, OpenFeed>();
  for (const who of members) { const feed = await r.feed(who, "?after=999999"); feeds.push(feed); heard.set(who, feed); }
  await delay(50);
  // The owner works across everything: the second topic, its lane, the third topic, and the people in them.
  const work: unknown[] = [
    { type: "access.set", topicId: T2, personId: PEOPLE.edda.id, access: { kind: "all" } },
    { type: "lane.move", laneId: r.lanes.other, topicId: T2 },
    { type: "lane.move", laneId: r.lanes.build, topicId: T3 },
    { type: "lane.move", laneId: r.lanes.build, topicId: T1 },
    { type: "lane.act", laneId: r.lanes.other, act: "restart" },
    { type: "lane.file", text: "Plan the reports.", topicId: T2 },
    { type: "topic.seen", topicId: T2 },
  ];
  for (const body of work) expect((await r.post("owner", body)).status, JSON.stringify(body)).toBe(200);
  await r.observation.poll();
  await delay(100);

  const everything = new Map<string, string[]>(members.map(who => [who, []]));
  const record = (who: string, value: unknown) => everything.get(who)!.push(...strings(value));
  const paths = [
    "/workspace", "/settings", "/recent", "/sidebar", "/brief", "/decisions", "/drafts", "/models", "/members", "/manager", "/skills",
    `/topics/${T1}`, `/topics/${T2}`, `/topics/${T3}`, `/topics/${T1}/history`, `/topics/${T2}/history`, `/topics/${T3}/history?limit=5`,
    `/topics/${T1}/access`, `/topics/${T2}/access`, `/lanes/${r.lanes.build}`, `/lanes/${r.lanes.bare}`, `/lanes/${r.lanes.other}`,
  ];
  for (const who of members) {
    for (const path of paths) record(who, (await r.get(who, path)).body);
    const commands: unknown[] = [
      { type: "topic.seen", topicId: T1 }, { type: "topic.seen", topicId: T2 }, { type: "lane.move", laneId: r.lanes.other, topicId: T1 },
      { type: "lane.move", laneId: r.lanes.build, topicId: T2 }, { type: "lane.act", laneId: r.lanes.other, act: "stop" },
      { type: "lane.file", text: "Hello.", topicId: T2 }, { type: "recent.visit", target: { kind: "topic", id: T2 } },
      { type: "recent.visit", target: { kind: "lane", id: r.lanes.other } }, { type: "pin.add", pinId: `p-${T2}` }, { type: "prefs.set", chatMode: "sidebar" },
      { type: "access.set", topicId: T2, personId: PEOPLE.edda.id, access: { kind: "none" } },
    ];
    for (const body of commands) record(who, (await r.post(who, body)).body);
    // Their own commands may reach the second topic's owner in no way; replaying a key must not either.
    record(who, (await r.post(who, { type: "topic.seen", topicId: T1 }, "same-key")).body);
    record(who, (await r.post(who, { type: "topic.seen", topicId: T1 }, "same-key")).body);
    record(who, heard.get(who)!.messages.map(raw => JSON.parse(raw) as unknown));
    expect(heard.get(who)!.invalid, who).toEqual([]);
  }

  const inT2 = [T2, "Sample reports", r.lanes.other, "Draft the reports.", "Plan the reports.", PEOPLE.edda.id, PEOPLE.edda.name, PEOPLE.edda.email];
  const inT1 = [T1, "Sample project", r.lanes.build, "Check the build.", "Tidy"];
  const people = ["ada", "ben", "dev"].flatMap(name => [PEOPLE[name as "ada"].id, PEOPLE[name as "ada"].name, PEOPLE[name as "ada"].email]);
  const outside: Record<(typeof members)[number], string[]> = {
    ada: inT2,
    ben: [...inT2, T3, "Sample notes", r.lanes.build, "Check the build."],
    dev: [...inT2, T3, "Sample notes", r.lanes.build, "Check the build."],
    cleo: [...inT2, ...inT1, T3, "Sample notes", ...people, r.lanes.bare, "Sort the inbox."],
  };
  for (const who of members) {
    const text = everything.get(who)!;
    const leaked = outside[who].filter(needle => text.some(line => line.includes(needle)));
    expect(leaked, `what ${who} was told of what is not theirs`).toEqual([]);
  }
  // the control: the same reads do carry these names to the owner, so a search that finds nothing is not a search that is blind
  const owned = strings([(await r.get("owner", "/sidebar")).body, (await r.get("owner", `/topics/${T2}`)).body]);
  expect(owned.some(line => line.includes(r.lanes.other))).toBe(true);
  expect(owned.some(line => line.includes("Sample reports"))).toBe(true);
});
