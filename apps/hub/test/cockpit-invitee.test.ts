// An invited person learns their own invitation id from their own workspace (S9b, the S9 review's spec gap): `me.pendingInvitations`
// names each pending invitation they hold, with the topic it lets them see and who invited them, so `access.accept` does not
// need the owner's answer. Nobody else's invitation appears, and an accepted, withdrawn or expired one is gone. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { CommandResult, WorkspaceView } from "@morndo/cockpit-api";
import { expectContract } from "./helpers/cockpit.ts";
import { pair } from "./helpers/people.ts";
import { startRights, T1, T2, type Rig } from "./helpers/rights.ts";

const WEEK = 7 * 24 * 60 * 60_000;
const START = Date.parse("2026-12-01T09:00:00Z");
let rig: Rig | null = null;
let clock = START;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function start(o: { people?: boolean } = {}) {
  clock = START;
  rig = await startRights({ now: () => clock, lanes: false, people: o.people ?? false });
  return rig;
}

const invite = async (r: Rig, name: string, topicId: string, key: string) => {
  const answer = await r.post("owner", { type: "access.invite", topicId, nameOrEmail: name }, key);
  const result = expectContract<CommandResult>("CommandResult", answer.status, answer.body);
  const link = result.invitation!;
  const fragment = new URLSearchParams(new URL(link.url).hash.slice(1));
  return { id: link.invitationId, token: fragment.get("t") ?? "", code: link.code };
};

type Mine = NonNullable<WorkspaceView["me"]["pendingInvitations"]>;
const workspace = async (r: Rig, name: "owner" | "dev" | "edda") => {
  const answer = await r.get(name, "/workspace");
  return expectContract<WorkspaceView>("WorkspaceView", answer.status, answer.body);
};
const pending = async (r: Rig, name: "owner" | "dev" | "edda"): Promise<Mine> => (await workspace(r, name)).me.pendingInvitations ?? [];

it("an invited person's workspace names their own pending invitation, and access.accept with that id makes them active", async () => {
  const r = await start();
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);

  const view = await workspace(r, "dev");
  expect(view.me.membershipState).toBe("invited");
  expect(view.me.pendingInvitations).toEqual([{
    id: rin.id, topicId: T1, topicName: "Sample project", invitedByName: "North Annex",
    invitedAt: new Date(START).toISOString(), expiresAt: new Date(START + WEEK).toISOString(),
  }]);

  // the id the invitee read is the one that accepts; nobody gave it to them but their own workspace
  const id = view.me.pendingInvitations![0]!.id;
  const accepted = await r.post("dev", { type: "access.accept", invitationId: id });
  expectContract<CommandResult>("CommandResult", accepted.status, accepted.body);
  const after = await workspace(r, "dev");
  expect(after.me.membershipState).toBe("active");
  expect(after.me.pendingInvitations ?? [], "accepted: gone from the list").toEqual([]);
  expect(r.hub.store.people().find(person => person.name === "Rin Alder")).toMatchObject({ state: "active" });
});

it("no one's workspace names another person's invitation, and an active member's list is empty", async () => {
  const r = await start();
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  const tavi = await invite(r, "Tavi Flint", T2, "invite-tavi");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  r.cookies.edda = await pair(r.hub, tavi.token, tavi.code);

  expect((await pending(r, "dev")).map(item => item.id)).toEqual([rin.id]);
  expect((await pending(r, "edda")).map(item => item.id)).toEqual([tavi.id]);
  expect(JSON.stringify((await r.get("dev", "/workspace")).body), "Rin's answer holds nothing of Tavi's").not.toContain(tavi.id);
  expect(JSON.stringify((await r.get("edda", "/workspace")).body)).not.toContain(rin.id);
  expect(await pending(r, "owner"), "the owner holds no invitation").toEqual([]);
  expect(JSON.stringify((await r.get("owner", "/workspace")).body), "the owner's workspace does not list others'").not.toMatch(new RegExp(`${rin.id}|${tavi.id}`));

  // Tavi accepts: an active member's list is empty, and Rin's is untouched
  expect((await r.post("edda", { type: "access.accept", invitationId: tavi.id })).status).toBe(200);
  expect(await pending(r, "edda")).toEqual([]);
  expect((await pending(r, "dev")).map(item => item.id)).toEqual([rin.id]);
});

it("a withdrawn or expired invitation leaves the list", async () => {
  const r = await start({ people: true });

  // renewed: the owner invites the pending person again, which withdraws the first invitation
  const first = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.edda = await pair(r.hub, first.token, first.code);
  expect((await pending(r, "edda")).map(item => item.id)).toEqual([first.id]);
  const second = await invite(r, "Rin Alder", T2, "invite-rin-2");
  expect(second.id).not.toBe(first.id);
  const renewed = await pending(r, "edda");
  expect(renewed.map(item => item.id), "only the renewed invitation is listed").toEqual([second.id]);
  expect(renewed[0]).toMatchObject({ topicId: T2, topicName: "Sample reports" });

  // withdrawn: the owner withdraws it; the person and their devices are gone, so there is nothing left to read
  const rinId = r.hub.store.people().find(person => person.name === "Rin Alder")!.id;
  expect((await r.post("owner", { type: "access.revoke", invitationId: second.id })).status).toBe(200);
  expect((await r.get("edda", "/workspace")).status).toBe(401);
  expect(r.hub.store.person(rinId)?.state).toBe("removed");

  // expired: an invitation whose link was never used and whose week ran out is not offered, though the person is still invited
  const dev = await invite(r, "dev@example.test", T1, "invite-dev");
  expect((await pending(r, "dev")).map(item => item.id)).toEqual([dev.id]);
  r.hub.store.db.prepare("UPDATE pairing_tokens SET expires_at = ? WHERE secret_hash IS NOT NULL AND redeemed_at IS NULL AND person_id = ?").run(START + 1000, "p-dddddddddddd");
  clock = START + 2000;
  const view = await workspace(r, "dev");
  expect(view.me.membershipState, "still invited").toBe("invited");
  expect(view.me.pendingInvitations ?? [], "an expired invitation is not listed").toEqual([]);
});
