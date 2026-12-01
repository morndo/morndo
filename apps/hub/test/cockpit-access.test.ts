// Topic access from the cockpit (S9, H14, H15, H20, H21): the owner invites a person to a topic (a link and a code, shown once)
// and sets what each person may do there; the invitee accepts; the owner withdraws a pending invitation or ends an accepted
// person's access. Every answer and frame is checked against the contract. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { AccessView, CommandResult, MembersView, TopicView } from "@morndo/cockpit-api";
import { read } from "./helpers/app-auth.ts";
import { expectApiError, expectContract, waitUntil, delay, type OpenFeed } from "./helpers/cockpit.ts";
import { pair } from "./helpers/people.ts";
import { startRights, T1, T2, type Rig } from "./helpers/rights.ts";

const WEEK = 7 * 24 * 60 * 60_000;
const START = Date.parse("2026-12-01T09:00:00Z");
let rig: Rig | null = null;
let clock = START;
const feeds: OpenFeed[] = [];
afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.ws.terminate();
  await rig?.close();
  rig = null;
});

async function start(o: { people?: boolean } = {}) {
  clock = START;
  rig = await startRights({ now: () => clock, lanes: false, ...(o.people === undefined ? { people: false } : { people: o.people }) });
  return rig;
}

const invitationOf = (answer: { status: number; body: unknown }) => {
  const result = expectContract<CommandResult>("CommandResult", answer.status, answer.body);
  if (!result.invitation) throw new Error(`no invitation in ${JSON.stringify(answer.body)}`);
  const fragment = new URLSearchParams(new URL(result.invitation.url).hash.slice(1));
  return { result, link: result.invitation, token: fragment.get("t") ?? "", code: result.invitation.code };
};

const contract = <T>(def: string, answer: { status: number; body: unknown }) => expectContract<T>(def, answer.status, answer.body);
const frames = (feed: OpenFeed) => feed.messages.map(raw => JSON.parse(raw) as { type: string; topicId?: string; personId?: string });

it("access.invite by the owner with a fresh passkey: the person is invited with view, the link and the code come once", async () => {
  const r = await start();
  const answer = await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-rin");
  const { result, link, token } = invitationOf(answer);
  expect(result.ok).toBe(true);
  expect(link.url).toMatch(/^https:\/\/hub\.example\.test\/pair#t=[\w-]+&f=[\w-]+&i=1$/);
  expect(link.code).toMatch(/^\d{6}$/);
  expect(link.expiresAt).toBe(new Date(START + WEEK).toISOString());
  expect(token.length).toBeGreaterThan(20);
  expect(result.events.map(event => event.type).sort()).toEqual(["access.changed", "members.changed", "topic.changed"]);

  const members = r.hub.store.people();
  expect(members).toHaveLength(1);
  const rin = members[0]!;
  expect(rin).toMatchObject({ name: "Rin Alder", state: "invited", email: null });
  expect(r.hub.store.db.prepare("SELECT topic, person, access, granted_by FROM topic_grants").all())
    .toEqual([{ topic: T1, person: rin.id, access: "view", granted_by: "owner" }]);

  const view = await r.get("owner", "/members");
  const list = expectContract<MembersView>("MembersView", view.status, view.body);
  expect(list.items.map(item => [item.person.name, item.person.membershipState ?? null, item.access])).toEqual([
    ["North Annex", null, []], ["Rin Alder", "invited", [{ topicId: T1, access: "view" }]],
  ]);
  expect(list.invitations).toEqual([expect.objectContaining({ id: link.invitationId, personId: rin.id, topicId: T1, state: "pending", acceptedAt: null, nameOrEmail: "Rin Alder" })]);

  const access = await r.get("owner", `/topics/${T1}/access`);
  const shared = expectContract<AccessView>("AccessView", access.status, access.body);
  expect(shared.invitations).toEqual([expect.objectContaining({ id: link.invitationId, personId: rin.id, state: "pending", topicId: T1 })]);
  expect(shared.people.find(person => person.person.id === rin.id)).toMatchObject({ owner: false, access: { kind: "view", stages: [] }, person: { membershipState: "invited" } });

  // an email is the person's address, and the name is what comes before it
  const byEmail = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Tavi.Flint@Example.test" }, "invite-tavi"));
  expect(r.hub.store.people().find(person => person.email === "tavi.flint@example.test")).toMatchObject({ name: "Tavi.Flint", state: "invited" });
  expect(byEmail.link.invitationId).not.toBe(link.invitationId);
  // the link is never kept: the stored rows hold hashes only
  const kept = JSON.stringify([r.hub.store.db.prepare("SELECT * FROM invitations").all(), r.hub.store.db.prepare("SELECT * FROM pairing_tokens").all(), r.hub.store.db.prepare("SELECT answer FROM cockpit_commands").all()]);
  for (const secret of [token, link.code]) expect(kept).not.toContain(secret);
});

it("access.invite without a passkey from the last 5 minutes is 403 step_up_required", async () => {
  const r = await start();
  clock += 4 * 60_000;
  expect((await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-early")).status, "four minutes in").toBe(200);
  clock += 2 * 60_000;
  // Six minutes since the passkey: another command passes (the step-up window is 10 minutes), the invitation does not (AC10).
  expect((await r.post("owner", { type: "topic.seen", topicId: T1 })).status).toBe(200);
  const refused = await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Tavi Flint" }, "invite-late");
  expect(refused.status).toBe(403);
  expectApiError(403, refused.body);
  expect(refused.body).toMatchObject({ code: "step_up_required" });
  expect(r.hub.store.people().map(person => person.name)).toEqual(["Rin Alder"]);
  expect(r.hub.store.db.prepare("SELECT count(*) AS n FROM invitations").get()).toEqual({ n: 1 });
  // A device whose passkey was just checked may.
  const fresh = await r.hub.cookie();
  r.cookies.owner = fresh;
  expect((await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Tavi Flint" }, "invite-late")).status).toBe(200);
});

it("the same key answers without the link; inviting the pending person again renews it and the old link no longer pairs", async () => {
  const r = await start();
  const first = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-rin"));
  const again = await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-rin");
  const replay = expectContract<CommandResult>("CommandResult", again.status, again.body);
  expect(replay.ok).toBe(true);
  expect(replay.invitation, "a repeat answers without the link").toBeUndefined();
  expect(JSON.stringify(again.body)).not.toContain(first.token);
  expect(JSON.stringify(again.body)).not.toContain(first.code);
  expect(replay.events).toEqual(first.result.events);
  expect(r.hub.store.db.prepare("SELECT count(*) AS n FROM invitations").get(), "a repeat renewed nothing").toEqual({ n: 1 });

  // Another key for the same pending person renews: a new token, the same person, the old token dead.
  const renewed = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "rin alder" }, "invite-rin-2"));
  expect(renewed.token).not.toBe(first.token);
  expect(renewed.link.invitationId).not.toBe(first.link.invitationId);
  expect(r.hub.store.people()).toHaveLength(1);
  const old = await read(await r.hub.post("/api/pair/options", { token: first.token, code: first.code, name: "Field phone" }));
  expect(old.status, old.text).toBeGreaterThanOrEqual(400);
  const members = await r.get("owner", "/members");
  expect(expectContract<MembersView>("MembersView", members.status, members.body).invitations.map(item => item.id), "one pending invitation: the new one").toEqual([renewed.link.invitationId]);
  expect(await pair(r.hub, renewed.token, renewed.code)).toMatch(/^[\w-]+$/);
});

it("inviting a known active member answers no link and grants nothing new", async () => {
  const r = await start({ people: true });
  const grants = () => r.hub.store.db.prepare("SELECT topic, person, access FROM topic_grants ORDER BY topic, person").all();
  const before = { grants: grants(), invitations: r.hub.store.db.prepare("SELECT count(*) AS n FROM invitations").get(), tokens: r.hub.store.db.prepare("SELECT count(*) AS n FROM pairing_tokens").get() };
  for (const [key, who] of [["known-name", "Ben Marsh"], ["known-email", "BEN@example.test"]] as const) {
    const got = await r.post("owner", { type: "access.invite", topicId: T2, nameOrEmail: who }, key);
    const result = expectContract<CommandResult>("CommandResult", got.status, got.body);
    expect(result.ok).toBe(true);
    expect(result.invitation, who).toBeUndefined();
  }
  expect(grants(), "no grant came of it").toEqual(before.grants);
  expect(r.hub.store.db.prepare("SELECT count(*) AS n FROM invitations").get()).toEqual(before.invitations);
  expect(r.hub.store.db.prepare("SELECT count(*) AS n FROM pairing_tokens").get()).toEqual(before.tokens);
  // Ben still cannot read the second topic.
  expect((await r.get("ben", `/topics/${T2}`)).status).toBe(404);
});

it("access.accept makes the invitee active and tells them and the owner; another person's invitation is 403", async () => {
  const r = await start();
  const rin = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-rin"));
  const tavi = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Tavi Flint" }, "invite-tavi"));
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  const rinId = r.hub.store.people().find(person => person.name === "Rin Alder")!.id;
  const me = contract<{ me: { membershipState?: string } }>("WorkspaceView", await r.get("dev", "/workspace")).me;
  expect(me.membershipState).toBe("invited");
  // an invited person changes nothing until they accept
  expect((await r.post("dev", { type: "prefs.set", chatMode: "sidebar" })).status).toBe(403);

  const ownerFeed = await r.feed("owner", "?after=999999");
  const rinFeed = await r.feed("dev", "?after=999999");
  feeds.push(ownerFeed, rinFeed);
  await delay(50);

  // another person's invitation, and one that does not exist
  const foreign = await r.post("dev", { type: "access.accept", invitationId: tavi.link.invitationId });
  expect(foreign.status).toBe(403);
  expectApiError(403, foreign.body);
  expect((await r.post("dev", { type: "access.accept", invitationId: "no-such-invitation" })).status).toBe(404);
  expect(r.hub.store.person(rinId)?.state, "nothing changed yet").toBe("invited");

  const accepted = await r.post("dev", { type: "access.accept", invitationId: rin.link.invitationId });
  const result = expectContract<CommandResult>("CommandResult", accepted.status, accepted.body);
  expect(result.events.map(event => event.type).sort(), "what the invitee may hear of it").toEqual(["access.changed", "topic.changed"]);
  expect(result.events).toContainEqual(expect.objectContaining({ type: "access.changed", topicId: T1, personId: rinId }));
  expect(r.hub.store.person(rinId)).toMatchObject({ state: "active", joinedAt: START });
  expect(contract<{ me: { membershipState?: string } }>("WorkspaceView", await r.get("dev", "/workspace")).me.membershipState).toBe("active");

  await waitUntil(() => frames(ownerFeed).some(frame => frame.type === "members.changed" && frame.personId === rinId), 3000);
  await waitUntil(() => frames(rinFeed).some(frame => frame.type === "access.changed" && frame.personId === rinId), 3000);
  expect(frames(rinFeed).map(frame => frame.type).filter(type => type !== "feed.reset").sort(), "the invitee hears no members.changed").toEqual(["access.changed", "topic.changed"]);
  expect(frames(ownerFeed).map(frame => frame.type)).toEqual(expect.arrayContaining(["members.changed", "access.changed", "topic.changed"]));
  expect(ownerFeed.invalid).toEqual([]);
  expect(rinFeed.invalid).toEqual([]);

  // accepting again changes nothing, and the preferences are theirs now
  const twice = await r.post("dev", { type: "access.accept", invitationId: rin.link.invitationId });
  expect(expectContract<CommandResult>("CommandResult", twice.status, twice.body).events).toEqual([]);
  expect((await r.post("dev", { type: "prefs.set", chatMode: "sidebar" })).status).toBe(200);
  // the owner has no invitation to accept
  expect((await r.post("owner", { type: "access.accept", invitationId: rin.link.invitationId })).status).toBe(403);
  const members = await r.get("owner", "/members");
  expect(expectContract<MembersView>("MembersView", members.status, members.body).invitations.map(item => item.id), "only Tavi's is pending").toEqual([tavi.link.invitationId]);
});

it("access.set all, view and none change what the person reads; stages is 400; the owner's own access is 409", async () => {
  const r = await start({ people: true });
  const cleo = "p-cccccccccccc";
  const set = (kind: string, extra: Record<string, unknown> = {}) =>
    r.post("owner", { type: "access.set", topicId: T1, personId: cleo, access: { kind, ...extra } });
  const topic = async () => (await r.get("cleo", `/topics/${T1}`));
  expect((await topic()).status, "no grant: not found").toBe(404);

  const view = contract<CommandResult>("CommandResult", await set("view"));
  expect(view.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "access.changed", topicId: T1, personId: cleo }), expect.objectContaining({ type: "topic.changed", topicId: T1 }),
    expect.objectContaining({ type: "members.changed", personId: cleo }),
  ]));
  let read = await topic();
  let seen = expectContract<TopicView>("TopicView", read.status, read.body);
  expect(seen.viewer.role).toBe("view");
  expect(seen.lanes).toEqual([]);

  contract<CommandResult>("CommandResult", await set("all"));
  read = await topic();
  seen = expectContract<TopicView>("TopicView", read.status, read.body);
  expect(seen.viewer.role).toBe("all");
  expect(seen.lanes.map(lane => lane.id)).toEqual([r.lanes.build]);
  expect((await r.get("cleo", `/topics/${T1}/history`)).status).toBe(200);

  contract<CommandResult>("CommandResult", await set("none"));
  expect((await topic()).status).toBe(404);
  expect((await r.get("cleo", `/topics/${T1}/history`)).status).toBe(404);
  expect(r.hub.store.db.prepare("SELECT access FROM topic_grants WHERE person = ? AND topic = ?").get(cleo, T1)).toEqual({ access: "none" });

  // what the owner sees of it, in the topic's own record
  const history = await r.get("owner", `/topics/${T1}/history`);
  const lines = (history.body as { days: { entries: { kind: string; text?: string }[] }[] }).days.flatMap(day => day.entries).filter(entry => entry.kind === "event");
  expect(lines.filter(line => line.text?.includes("Cleo Vance"))).toHaveLength(3);

  const stages = await set("stages", { stages: ["build"] });
  expect(stages.status).toBe(400);
  expectApiError(400, stages.body);
  const own = await r.post("owner", { type: "access.set", topicId: T1, personId: "owner", access: { kind: "view" } });
  expect(own.status).toBe(409);
  expectApiError(409, own.body);
  expect((await r.post("owner", { type: "access.set", topicId: T1, personId: "p-ffffffffffff", access: { kind: "view" } })).status, "an unknown person").toBe(404);
  expect((await r.post("owner", { type: "access.set", topicId: "no-such-topic", personId: cleo, access: { kind: "view" } })).status, "an unknown topic").toBe(404);
  expect((await r.post("ada", { type: "access.set", topicId: T1, personId: cleo, access: { kind: "all" } })).status, "a member with all may not share").toBe(403);
});

it("access.revoke withdraws a pending invitation with its person, or ends an accepted person's topic access", async () => {
  const r = await start();
  const rin = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Alder" }, "invite-rin"));
  const tavi = invitationOf(await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Tavi Flint" }, "invite-tavi"));
  const idOf = (name: string) => r.hub.store.people().find(person => person.name === name)!.id;

  // pending: the person goes with it
  const withdrawn = await r.post("owner", { type: "access.revoke", invitationId: rin.link.invitationId });
  const result = expectContract<CommandResult>("CommandResult", withdrawn.status, withdrawn.body);
  expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "access.changed", topicId: T1, personId: idOf("Rin Alder") }), expect.objectContaining({ type: "members.changed" })]));
  expect(r.hub.store.person(idOf("Rin Alder"))?.state).toBe("removed");
  const old = await read(await r.hub.post("/api/pair/options", { token: rin.token, code: rin.code, name: "Field phone" }));
  expect(old.status, "the link no longer pairs").toBeGreaterThanOrEqual(400);
  const members = await r.get("owner", "/members");
  const list = expectContract<MembersView>("MembersView", members.status, members.body);
  expect(list.items.map(item => item.person.name)).toEqual(["North Annex", "Tavi Flint"]);
  expect(list.invitations.map(item => item.id)).toEqual([tavi.link.invitationId]);
  const shared = await r.get("owner", `/topics/${T1}/access`);
  expect(expectContract<AccessView>("AccessView", shared.status, shared.body).people.map(person => person.person.name)).toEqual(["North Annex", "Tavi Flint"]);
  expect((await r.post("owner", { type: "access.revoke", invitationId: rin.link.invitationId })).status, "revoking it again").toBe(404);

  // accepted: the person stays, the topic goes
  r.cookies.dev = await pair(r.hub, tavi.token, tavi.code);
  expect((await r.post("dev", { type: "access.accept", invitationId: tavi.link.invitationId })).status).toBe(200);
  expect((await r.get("dev", `/topics/${T1}`)).status, "tavi reads the topic").toBe(200);
  const ended = await r.post("owner", { type: "access.revoke", invitationId: tavi.link.invitationId });
  expectContract<CommandResult>("CommandResult", ended.status, ended.body);
  expect(r.hub.store.person(idOf("Tavi Flint"))?.state, "still a member of the workspace").toBe("active");
  expect((await r.get("dev", `/topics/${T1}`)).status, "no longer reads the topic").toBe(404);
  const after = await r.get("owner", "/members");
  const kept = expectContract<MembersView>("MembersView", after.status, after.body);
  expect(kept.items.map(item => item.person.name)).toEqual(["North Annex", "Tavi Flint"]);
  expect(kept.items[1]?.access.filter(grant => grant.access !== "none")).toEqual([]);
  expect(kept.invitations).toEqual([]);
});

it("`/topics/{id}/access` is the owner's and valid", async () => {
  const r = await start({ people: true });
  const got = await r.get("owner", `/topics/${T1}/access`);
  const view = expectContract<AccessView>("AccessView", got.status, got.body);
  expect(view.topicId).toBe(T1);
  expect(view.topicName).toBe("Sample project");
  expect(view.statusLink).toBeNull();
  expect(view.people.map(person => [person.person.name, person.owner, person.access.kind])).toEqual([
    ["North Annex", true, "all"], ["Ada Quill", false, "all"], ["Ben Marsh", false, "view"], ["Cleo Vance", false, "none"], ["Dev Rowan", false, "view"], ["Edda Frost", false, "none"],
  ]);
  expect(view.people.find(person => person.person.name === "Ada Quill")?.otherTopics).toEqual([{ topicId: "sample-notes", access: "all" }]);
  expect(view.people.find(person => person.person.name === "Ben Marsh")?.email).toBe("ben@example.test");
  for (const name of ["ada", "ben", "cleo", "dev", "edda"] as const) {
    const refused = await r.get(name, `/topics/${T1}/access`);
    expect(refused.status, name).toBe(403);
    expectApiError(403, refused.body);
  }
  expect((await r.get("owner", "/topics/no-such-topic/access")).status).toBe(404);
  const write = await r.hub.post(`/api/cockpit/topics/${T1}/access`, {}, { cookie: `__Host-morndo=${r.cookies.owner}` });
  expect(write.status).toBe(405);
});
