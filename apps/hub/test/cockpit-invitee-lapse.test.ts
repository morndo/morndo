// S9b review round 02: an invitee's own list tells the truth over time and names the inviter as another person reads them.
// Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { CommandResult, WorkspaceView } from "@morndo/cockpit-api";
import { expectContract } from "./helpers/cockpit.ts";
import { pair } from "./helpers/people.ts";
import { startRights, T1, type Rig } from "./helpers/rights.ts";
import { pruneOnce } from "../src/application/retention.ts";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2026-12-01T09:00:00Z");
let rig: Rig | null = null;
let clock = START;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function start(officeName?: string | null) {
  clock = START;
  rig = await startRights({ now: () => clock, lanes: false, people: false, ...(officeName === undefined ? {} : { officeName }) });
  return rig;
}

const invite = async (r: Rig, name: string, topicId: string, key: string) => {
  const answer = await r.post("owner", { type: "access.invite", topicId, nameOrEmail: name }, key);
  const result = expectContract<CommandResult>("CommandResult", answer.status, answer.body);
  const fragment = new URLSearchParams(new URL(result.invitation!.url).hash.slice(1));
  return { id: result.invitation!.invitationId, token: fragment.get("t") ?? "", code: result.invitation!.code };
};
// The person signs in again with their passkey: their session starts now.
const signInAgain = (r: Rig) => r.hub.store.db.prepare("UPDATE sessions SET started_at = ?, last_seen_at = ?").run(clock, clock);
const workspace = async (r: Rig) => {
  const answer = await r.get("dev", "/workspace");
  return expectContract<WorkspaceView>("WorkspaceView", answer.status, answer.body);
};

it("a paired invitee who has not accepted keeps the invitation after the retention job deletes the used token", async () => {
  const r = await start();
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  clock = START + 2 * DAY;
  const tokens = () => (r.hub.store.db.prepare("SELECT COUNT(*) AS n FROM pairing_tokens WHERE person_id IS NOT NULL").get() as { n: number }).n;
  expect(tokens(), "the invitation's token is there").toBe(1);
  pruneOnce(r.hub.store, START + 32 * DAY);
  expect(tokens(), "the used token is gone after its 30 days").toBe(0);
  signInAgain(r);
  expect((await workspace(r)).me.pendingInvitations?.map(item => item.id), "still listed").toEqual([rin.id]);
  expect((await r.post("dev", { type: "access.accept", invitationId: rin.id })).status, "and still accepted").toBe(200);
});

it("expiresAt is the link's expiry while the link is unused, and absent once a device has paired with it", async () => {
  const r = await start();
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  clock = START + 9 * DAY;
  signInAgain(r);
  const view = await workspace(r);
  expect(view.me.pendingInvitations, "paired on day 1, read on day 9: no expiry is claimed").toHaveLength(1);
  expect(view.me.pendingInvitations![0]!.expiresAt).toBeUndefined();
  expect((await r.post("dev", { type: "access.accept", invitationId: rin.id })).status, "it still works").toBe(200);
});

it("the invitee reads the inviter as another person, never as You, when no office name is set", async () => {
  const r = await start(null);
  const rin = await invite(r, "Rin Alder", T1, "invite-rin");
  r.cookies.dev = await pair(r.hub, rin.token, rin.code);
  const view = await workspace(r);
  expect(view.me.pendingInvitations![0]!.invitedByName).not.toBe("You");
  expect(view.me.pendingInvitations![0]!.invitedByName).toBe(view.workspace.name);
});
