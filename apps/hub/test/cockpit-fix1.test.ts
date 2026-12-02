// Full-branch review findings (hub, round fix1): the owner is never "You" to a member, an owner's Members page and a paired
// invitee's list agree after retention, a second invitation leaves the first, and a comment on a lane's ask keeps no plain
// digest of the sealed ask. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { CommandResult, LaneView, MembersView, WorkspaceView } from "@morndo/cockpit-api";
import { expectContract } from "./helpers/cockpit.ts";
import { pair } from "./helpers/people.ts";
import { PEOPLE, startRights, strings, T1, T2, type Name, type Rig } from "./helpers/rights.ts";
import { pruneOnce } from "../src/application/retention.ts";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2026-12-01T09:00:00Z");
let rig: Rig | null = null;
let clock = START;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

const invite = async (r: Rig, name: string, topicId: string, key: string) => {
  const answer = await r.post("owner", { type: "access.invite", topicId, nameOrEmail: name }, key);
  const result = expectContract<CommandResult>("CommandResult", answer.status, answer.body);
  const fragment = new URLSearchParams(new URL(result.invitation!.url).hash.slice(1));
  return { id: result.invitation!.invitationId, token: fragment.get("t") ?? "", code: result.invitation!.code };
};
const signInAgain = (r: Rig) => r.hub.store.db.prepare("UPDATE sessions SET started_at = ?, last_seen_at = ?").run(clock, clock);
const members = async (r: Rig) => {
  const answer = await r.get("owner", "/members");
  return expectContract<MembersView>("MembersView", answer.status, answer.body);
};
const workspace = async (r: Rig, who: Name) => {
  const answer = await r.get(who, "/workspace");
  return expectContract<WorkspaceView>("WorkspaceView", answer.status, answer.body);
};

it("with no office name a member never reads the owner as You: lead, waits for, shared by, history actor", async () => {
  clock = START;
  const r = rig = await startRights({ now: () => clock, officeName: null });
  const ownerLane = ((await r.post("owner", { type: "lane.file", text: "Read the owner logs.", topicId: T1, engine: "pty", leadId: "owner" })).body as CommandResult).laneId!;
  expect((await r.post("owner", { type: "lane.move", laneId: r.lanes.build, topicId: T2 })).status).toBe(200);
  expect((await r.post("owner", { type: "lane.move", laneId: r.lanes.build, topicId: T1 })).status).toBe(200);
  await r.observation.poll();
  await expect.poll(() => r.fleet.streams.length).toBeGreaterThan(0);
  for (const stream of r.fleet.streams) stream.onSnapshot({ session: { sessionId: "00000000-0000-4000-8000-000000000001", lastSeq: 1, state: "waiting" }, items: [], pendingActions: [] });
  await r.observation.poll();
  const seen: unknown[] = [];
  for (const path of ["/sidebar", `/topics/${T1}`, `/topics/${T1}/history`, `/lanes/${ownerLane}`, `/lanes/${r.lanes.build}`, "/work", "/pipeline"]) {
    const got = await r.get("ada", path);
    if (got.status === 200) seen.push([path, got.body]);
  }
  const lane = (await r.get("ada", `/lanes/${ownerLane}`)).body as LaneView;
  expect(lane.lead, "the owner leads this lane").toMatchObject({ id: "owner" });
  expect(lane.lead!.shortName).not.toBe("You");
  expect(lane.lead!.name).not.toBe("You");
  expect(lane.waitsFor?.shortName).not.toBe("You");
  expect(strings(seen).filter(text => text === "You" || text.startsWith("You ")), "no string of what ada reads is You").toEqual([]);
  expect(strings((await r.get("ada", `/topics/${T1}`)).body)).not.toContain("You");
  void PEOPLE;
});

it("the owner's Members page keeps a paired invitee's invitation after retention deletes the used token", async () => {
  clock = START;
  const r = rig = await startRights({ now: () => clock, lanes: false, people: false });
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  expect((await members(r)).invitations.map(item => item.id), "listed at first").toEqual([rin.id]);
  clock = START + 2 * DAY;
  pruneOnce(r.hub.store, START + 32 * DAY);
  clock = START + 32 * DAY;
  signInAgain(r);
  expect((await workspace(r, "dev")).me.pendingInvitations?.map(item => item.id), "the invitee still has it").toEqual([rin.id]);
  expect((await members(r)).invitations.map(item => item.id), "so the owner lists it").toEqual([rin.id]);
});

it("re-inviting a paired invitee: the new invitation does not lapse after its seven days, so there is no gap", async () => {
  clock = START;
  const r = rig = await startRights({ now: () => clock, lanes: false, people: false });
  const a = await invite(r, "Rin Alder", T1, "invite-a");
  r.cookies.dev = await pair(r.hub, a.token, a.code);
  const b = await invite(r, "Rin Alder", T2, "invite-b");
  const ids = async () => (await workspace(r, "dev")).me.pendingInvitations?.map(item => item.id);
  expect(await ids(), "the renewed invitation is the one listed").toEqual([b.id]);
  clock = START + 9 * DAY;
  signInAgain(r);
  expect(await ids(), "after the new link's seven days").toEqual([b.id]);
  expect((await workspace(r, "dev")).me.pendingInvitations![0]!.expiresAt, "no expiry is claimed for a paired person").toBeUndefined();
  expect((await members(r)).invitations.map(item => item.id), "and on the owner's page").toEqual([b.id]);
  expect((await r.post("dev", { type: "access.accept", invitationId: b.id })).status).toBe(200);
});

it("a words comment on a lane's ask stores no plain digest of the sealed ask", async () => {
  clock = START;
  const r = rig = await startRights({ now: () => clock, people: false });
  const laneId = r.lanes.build;
  const view = expectContract<LaneView>("LaneView", 200, (await r.get("owner", `/lanes/${laneId}`)).body);
  const asked = view.asked!;
  expect(asked.length).toBeGreaterThan(5);
  const quote = asked.slice(0, 5);
  const made = await r.post("owner", {
    type: "comment.create", page: { kind: "lane", id: laneId }, text: "Mind this.",
    target: { kind: "words", item: { kind: "lane", id: laneId, label: view.title }, words: { field: "asked", start: 0, end: 5, quote } },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const { createHash } = await import("node:crypto");
  const plain = createHash("sha256").update(asked).digest("hex");
  const rows = r.hub.store.db.prepare("SELECT source_hash FROM cockpit_comments").all() as { source_hash: string | null }[];
  expect(rows.length).toBe(1);
  expect(rows.map(row => row.source_hash)).not.toContain(plain);
  expect(rows[0]!.source_hash, "a digest is kept, keyed").not.toBeNull();
});

it("a member's brief says Nothing waits for you. (the plan's words), the owner's keeps its longer line", async () => {
  clock = START;
  const r = rig = await startRights({ now: () => clock, lanes: false });
  const read = async (who: Name) => (await r.get(who, "/brief")).body as { lede: string };
  expect((await read("ada")).lede).toBe("Nothing waits for you.");
  expect((await read("owner")).lede).toBe("Nothing waits for you in Morndo on the web.");
});
