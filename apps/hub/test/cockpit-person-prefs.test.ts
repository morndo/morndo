// The caller's own person for the preferences (S5 with S7): a member's workspace shows the defaults and their own `me`,
// never the owner's stored theme, layout or module. The rights table (S9) takes the place of the fail-closed gate (H48): the
// member's own views are open to them, and what they send changes nothing of the owner's.
// Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { WorkspaceView } from "@morndo/cockpit-api";
import { expectContract, readCockpit } from "./helpers/cockpit.ts";
import { browserHeaders, makeFixtureMember, OFFICE, PERSON } from "./helpers/people.ts";
import { get, send, type Owner } from "./helpers/prefs.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { signedCookie } from "./helpers/cockpit.ts";

let open: InProcessHub | null = null;
afterEach(async () => { await open?.close(); open = null; });

it("a member's workspace shows the defaults and their own person, not the owner's stored view state", async () => {
  const hub = open = await startInProcessHub({ officeName: OFFICE });
  const owner: Owner = { hub, cookie: await signedCookie(hub) };
  const token = hub.agents.issue("sample-manager", "manager").secret;
  expect((await hub.post("/api/agent/topics", { name: "Launch plan", module: "gtm" }, { authorization: `Bearer ${token}` })).status).toBe(201);
  expect((await send(owner, { type: "prefs.set", theme: { id: "ember", strength: 70, glass: 40 }, chatMode: "sidebar", layout: { sidebarWidth: 300, chatWidth: 500 } })).status).toBe(200);
  expect((await send(owner, { type: "module.switch", moduleId: "gtm" })).status).toBe(200);
  const mine = await get(owner, "/workspace");
  const ownersView = expectContract<WorkspaceView>("WorkspaceView", mine.status, mine.body);
  expect(ownersView).toMatchObject({ module: { id: "gtm" }, chatMode: "sidebar", layout: { sidebarWidth: 300, chatWidth: 500 }, workspace: { theme: { id: "ember" } } });

  const member = await makeFixtureMember(hub);
  const got = await readCockpit(hub, "/api/cockpit/workspace", member.cookie);
  const view = expectContract<WorkspaceView>("WorkspaceView", got.status, got.body);
  expect(view.me).toMatchObject({ id: PERSON.id, name: PERSON.name });
  expect(view.module.id).toBe("dev");
  expect(view.workspace.theme).toMatchObject({ id: "ink", strength: 0 });
  expect(view.layout).toEqual({ sidebarWidth: 280, chatWidth: 400 });
  expect(view.chatMode).not.toBe("sidebar");

  // A member reads their own settings, sidebar and recent pages (S9), and what an invited person sends changes nothing of the owner's.
  for (const path of ["/settings", "/sidebar", "/recent"]) {
    const read = await readCockpit(hub, `/api/cockpit${path}`, member.cookie);
    expect(read.status, path).toBe(200);
  }
  const mineSettings = await readCockpit(hub, "/api/cockpit/settings", member.cookie);
  expect(mineSettings.body).toMatchObject({ theme: { id: "ink" }, layout: { sidebarWidth: 280, chatWidth: 400 } });
  const write = await readCockpit(hub, "/api/cockpit/actions", member.cookie, {
    method: "POST", headers: { ...browserHeaders(member.cookie), "content-type": "application/json" },
    body: JSON.stringify({ type: "prefs.set", theme: { id: "moss" } }),
  });
  expect(write.status).toBe(403);
  const after = await get(owner, "/workspace");
  expect(expectContract<WorkspaceView>("WorkspaceView", after.status, after.body).workspace.theme).toMatchObject({ id: "ember" });
});
