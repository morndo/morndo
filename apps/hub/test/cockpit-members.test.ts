import type { MembersView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { expectApiError, expectContract, readCockpit } from "./helpers/cockpit.ts";
import { inviteAsync, makeFixtureMember, OFFICE, PERSON } from "./helpers/people.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

it("/members lists the owner and every person with state, email, role and dates", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE });
  try {
    const owner = await hub.cookie();
    const member = await makeFixtureMember(hub, "active");
    const first = await readCockpit(hub, "/api/cockpit/members", owner);
    expect(first.status, "the owner can read MembersView").toBe(200);
    const pending = await inviteAsync(hub, "Tavi Flint", "--email", "tavi@example.test");
    const result = await readCockpit(hub, "/api/cockpit/members", owner);
    const view = expectContract<MembersView>("MembersView", result.status, result.body);
    expect(view.items).toMatchObject([
      { owner: true, person: { id: "owner", name: OFFICE }, email: null, role: null, invitedAt: null, joinedAt: null, access: [] },
      { owner: false, person: { id: PERSON.id, name: PERSON.name, shortName: "Rin", membershipState: "active" },
        email: PERSON.email, role: PERSON.role, invitedAt: expect.any(String), joinedAt: expect.any(String), access: [] },
      { owner: false, person: { id: pending.id, name: "Tavi Flint", shortName: "Tavi", membershipState: "invited" },
        email: "tavi@example.test", role: null, invitedAt: expect.any(String), joinedAt: null, access: [] },
    ]);
    expect(view.invitations).toMatchObject([{
      personId: pending.id, nameOrEmail: "tavi@example.test", state: "pending", topicId: null,
      invitedBy: { id: "owner" }, invitedAt: expect.any(String), acceptedAt: null,
    }]);
    const refused = await readCockpit(hub, "/api/cockpit/members", member.cookie);
    expect(refused.status).toBe(403);
    expectApiError(refused.status, refused.body);
  } finally { await hub.close(); }
});
