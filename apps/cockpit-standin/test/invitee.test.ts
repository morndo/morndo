// The stand-in shows what the hub shows (contract 1.10.0): an invited person's own workspace names their pending invitations,
// with the topic they let them see and who invited them. Nobody else's appears, and an accepted or withdrawn one is gone.
import { describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import { World } from "../src/world.ts";

const query = new URLSearchParams();
const fresh = () => {
  const world = new World("gtm");
  const read = (definition: string, id = "", as?: string) => world.read(definition, id, query, as ? world.viewer(as) : world.owner) as any;
  const act = (command: Record<string, unknown>, as?: string) => world.act(command as never, as ? world.viewer(as) : world.owner) as any;
  const invited = (nameOrEmail: string, topicId = "seo") => {
    act({ type: "access.invite", topicId, nameOrEmail });
    return (read("MembersView").invitations as any[]).find(item => item.nameOrEmail === nameOrEmail);
  };
  return { world, read, act, invited };
};

describe("an invited person's own workspace", () => {
  it("names their pending invitation, and accepting with that id makes them active", () => {
    const { read, act, invited } = fresh();
    const mira = invited("mira@example.test");
    const view = read("WorkspaceView", "", mira.personId);
    expect(validate("WorkspaceView", view).ok).toBe(true);
    expect(view.me.membershipState).toBe("invited");
    expect(view.me.pendingInvitations).toEqual([{
      id: mira.id, topicId: "seo", topicName: read("TopicView", "seo").name, invitedByName: "Mara Lind",
      invitedAt: mira.invitedAt, expiresAt: new Date(Date.parse(mira.invitedAt) + 7 * 24 * 3_600_000).toISOString(),
    }]);
    act({ type: "access.accept", invitationId: view.me.pendingInvitations[0].id }, mira.personId);
    const after = read("WorkspaceView", "", mira.personId);
    expect(after.me.membershipState).toBe("active");
    expect(after.me.pendingInvitations ?? [], "accepted: gone from the list").toEqual([]);
  });

  it("names no one else's invitation, and the owner's and an active member's lists are empty", () => {
    const { read, invited } = fresh();
    const mira = invited("mira@example.test");
    const tavi = invited("tavi@example.test", "partnerships");
    expect((read("WorkspaceView", "", mira.personId).me.pendingInvitations as any[]).map(item => item.id)).toEqual([mira.id]);
    expect((read("WorkspaceView", "", tavi.personId).me.pendingInvitations as any[]).map(item => item.id)).toEqual([tavi.id]);
    expect(JSON.stringify(read("WorkspaceView", "", mira.personId))).not.toContain(tavi.id);
    expect(read("WorkspaceView").me.pendingInvitations ?? []).toEqual([]);
  });

  it("drops a withdrawn invitation", () => {
    const { world, read, act, invited } = fresh();
    const first = invited("mira@example.test");
    act({ type: "access.revoke", invitationId: first.id });
    expect(() => world.viewer(first.personId), "the person goes with it").toThrow();
    const second = invited("mira@example.test");
    expect(second.id).not.toBe(first.id);
    expect((read("WorkspaceView", "", second.personId).me.pendingInvitations as any[]).map(item => item.id)).toEqual([second.id]);
  });
});
