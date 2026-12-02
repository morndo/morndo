// module.switch (S7, H39): the reader's active module, and what follows it. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, RecentView, SettingsView, SidebarView, WorkspaceView } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { CockpitCommands, type Caller } from "../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { expectApiError, expectContract, openFeed } from "./helpers/cockpit.ts";
import { get, heard, openTopic, send, startOwner, type Owner } from "./helpers/prefs.ts";

let who: Owner | null = null;
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  await who?.hub.close();
  who = null;
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed by the test */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const view = async <T>(s: Owner, def: string, path: string) => { const got = await get(s, path); return expectContract<T>(def, got.status, got.body); };

describe("module.switch", () => {
  it("module.switch sets the caller's module", async () => {
    const s = who = await startOwner();
    const feed = await openFeed(s.hub, "/api/cockpit/feed?after=0", s.cookie);
    await openTopic(s, "Web app", "dev");
    await openTopic(s, "Launch plan", "gtm");
    try {
      expect((await view<WorkspaceView>(s, "WorkspaceView", "/workspace")).module.id).toBe("dev");
      const got = await send(s, { type: "module.switch", moduleId: "gtm" });
      const result = expectContract<CommandResult>("CommandResult", got.status, got.body);
      expect(result.events).toEqual([expect.objectContaining({ type: "module.changed", moduleId: "gtm" })]);
      const workspace = await view<WorkspaceView>(s, "WorkspaceView", "/workspace");
      expect(workspace.module).toMatchObject({ id: "gtm", name: "Go to market", kindWord: "Topic" });
      expect(workspace.modules.map(({ id, here }) => ({ id, here }))).toEqual([{ id: "gtm", here: true }, { id: "dev", here: false }]);
      const sidebar = await view<SidebarView>(s, "SidebarView", "/sidebar");
      expect(sidebar.kindWord).toBe("Topic");
      expect(sidebar.groups.map(group => group.id)).toEqual(["launch-plan"]);
      const settings = await view<SettingsView>(s, "SettingsView", "/settings");
      expect(settings.modules.map(({ id, here }) => ({ id, here }))).toEqual([{ id: "gtm", here: true }, { id: "dev", here: false }]);
      expect(await heard(feed, 1, ["module.changed"])).toEqual(result.events);
      expect(feed.invalid).toEqual([]);
      expect((await send(s, { type: "module.switch", moduleId: "dev" })).status).toBe(200);
      expect((await view<SidebarView>(s, "SidebarView", "/sidebar")).groups.map(group => group.id)).toEqual(["web-app"]);
    } finally { feed.ws.close(); }
  });

  it("module.changed reaches only the caller, and the module is each person's own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-module-"));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    const feed = new CockpitFeed(() => Date.parse("2026-11-30T12:00:00Z"), "epoch-north");
    const commands = new CockpitCommands({
      store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null, feed,
      held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
    });
    const heardBy: Record<string, string[]> = { owner: [], "p-ben": [] };
    for (const person of Object.keys(heardBy)) feed.listen(person, frame => { heardBy[person]!.push(frame.type); });
    const owner = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;
    const answer = await commands.run(owner, { type: "module.switch", moduleId: "gtm" }, null);
    expect(answer.status).toBe(200);
    expect(heardBy).toEqual({ owner: ["module.changed"], "p-ben": [] });
    expect(commands.prefs.moduleOf("owner")).toBe("gtm");
    expect(commands.prefs.moduleOf("p-ben")).toBe("dev");
  });

  it("each module keeps its own pins and recent pages; an unknown module is 400", async () => {
    const s = who = await startOwner();
    expect((await send(s, { type: "pin.remove", pinId: "t-pulls" })).status).toBe(200);
    expect((await send(s, { type: "recent.visit", target: { kind: "skills", id: null } })).status).toBe(200);
    expect((await send(s, { type: "module.switch", moduleId: "gtm" })).status).toBe(200);
    expect((await view<SidebarView>(s, "SidebarView", "/sidebar")).pins.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-drafts", "t-skills"]);
    expect((await view<RecentView>(s, "RecentView", "/recent")).items).toEqual([]);
    expect((await send(s, { type: "pin.remove", pinId: "t-drafts" })).status).toBe(200);
    expect((await send(s, { type: "module.switch", moduleId: "dev" })).status).toBe(200);
    expect((await view<SidebarView>(s, "SidebarView", "/sidebar")).pins.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-skills"]);
    expect((await view<RecentView>(s, "RecentView", "/recent")).items.map(item => item.title)).toEqual(["Skills"]);
    // A pin of the other module is not this module's.
    const wrong = await send(s, { type: "pin.add", pinId: "t-drafts" });
    expect(wrong.status).toBe(404);
    for (const moduleId of ["ops", "", "DEV"]) {
      const got = await send(s, { type: "module.switch", moduleId });
      expect({ moduleId, status: got.status }).toEqual({ moduleId, status: 400 });
      expectApiError(400, got.body);
      expect(got.body).toMatchObject({ errors: [expect.objectContaining({ path: "/moduleId" })] });
    }
    expect((await view<WorkspaceView>(s, "WorkspaceView", "/workspace")).module.id).toBe("dev");
  });
});
