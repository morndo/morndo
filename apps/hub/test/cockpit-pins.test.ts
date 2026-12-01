// Pins (S7, H41): the pages and topics a reader can pin, in the order they chose, per person and module. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, SidebarView } from "@morndo/cockpit-api";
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

const sidebar = async (s: Owner) => { const got = await get(s, "/sidebar"); return expectContract<SidebarView>("SidebarView", got.status, got.body); };
const pinned = async (s: Owner) => (await sidebar(s)).pins.map(pin => pin.id);
const OWNER = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;

describe("pins", () => {
  it("pinnable lists the module's pages and its topics; pinLimit 12; a new person starts with the page pins", async () => {
    const s = who = await startOwner();
    await openTopic(s, "Web app", "dev");
    await openTopic(s, "Launch plan", "gtm");
    const dev = await sidebar(s);
    expect(dev.pinLimit).toBe(12);
    expect(dev.pins.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-pulls", "t-skills"]);
    expect(dev.pinnable.map(pin => [pin.id, pin.pinned])).toEqual([
      ["t-brief", true], ["t-decide", true], ["t-pulls", true], ["t-skills", true], ["p-web-app", false],
    ]);
    expect(dev.pinnable.find(pin => pin.id === "p-web-app")).toMatchObject({ kind: "project", label: "Web app", target: { kind: "topic", id: "web-app" } });
    expect(dev.pinnable.find(pin => pin.id === "t-brief")).toMatchObject({ kind: "page", label: "Brief", target: { kind: "brief", id: null } });
    // Decide carries the open decision count; the hub has none open.
    expect(dev.pinnable.find(pin => pin.id === "t-decide")).toMatchObject({ badge: false, badgeCount: 0 });
    expect((await send(s, { type: "module.switch", moduleId: "gtm" })).status).toBe(200);
    const gtm = await sidebar(s);
    expect(gtm.kindWord).toBe("Topic");
    expect(gtm.pins.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-drafts", "t-skills"]);
    expect(gtm.pinnable.map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-drafts", "t-skills", "a-launch-plan"]);
    expect(gtm.pinnable.find(pin => pin.id === "a-launch-plan")).toMatchObject({ kind: "topic", label: "Launch plan" });
  });

  it("pin.add, remove and move change the caller's pins; pins.changed reaches only the caller", async () => {
    const s = who = await startOwner();
    const feed = await openFeed(s.hub, "/api/cockpit/feed?after=0", s.cookie);
    await openTopic(s, "Web app", "dev");
    try {
      const added = await send(s, { type: "pin.add", pinId: "p-web-app" });
      const result = expectContract<CommandResult>("CommandResult", added.status, added.body);
      expect(result.events).toEqual([expect.objectContaining({ type: "pins.changed", pinId: "p-web-app" })]);
      expect(await pinned(s)).toEqual(["t-brief", "t-decide", "t-pulls", "t-skills", "p-web-app"]);
      expect((await send(s, { type: "pin.move", pinId: "p-web-app", to: 0 })).status).toBe(200);
      expect(await pinned(s)).toEqual(["p-web-app", "t-brief", "t-decide", "t-pulls", "t-skills"]);
      expect((await send(s, { type: "pin.move", pinId: "t-brief", to: 4 })).status).toBe(200);
      expect(await pinned(s)).toEqual(["p-web-app", "t-decide", "t-pulls", "t-skills", "t-brief"]);
      expect((await send(s, { type: "pin.remove", pinId: "t-decide" })).status).toBe(200);
      expect(await pinned(s)).toEqual(["p-web-app", "t-pulls", "t-skills", "t-brief"]);
      expect((await sidebar(s)).pinnable.find(pin => pin.id === "t-decide")?.pinned).toBe(false);
      // Adding what is pinned, and removing what is not, change nothing and say nothing.
      for (const body of [{ type: "pin.add", pinId: "p-web-app" }, { type: "pin.remove", pinId: "t-decide" }]) {
        const got = await send(s, body);
        expect(expectContract<CommandResult>("CommandResult", got.status, got.body).events).toEqual([]);
      }
      const sent = await heard(feed, 4, ["pins.changed"]);
      expect(sent.map(frame => frame.type)).toEqual(["pins.changed", "pins.changed", "pins.changed", "pins.changed"]);
      expect(sent.map(frame => "pinId" in frame && frame.pinId)).toEqual(["p-web-app", "p-web-app", "t-brief", "t-decide"]);
      expect(feed.invalid).toEqual([]);
    } finally { feed.ws.close(); }
  });

  it("pins.changed reaches only the caller, and another person's pins are their own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-pins-"));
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
    expect((await commands.run(OWNER, { type: "pin.remove", pinId: "t-skills" }, null)).status).toBe(200);
    expect(heardBy).toEqual({ owner: ["pins.changed"], "p-ben": [] });
    expect(commands.prefs.pins("owner").map(pin => pin.id)).toEqual(["t-brief", "t-decide", "t-pulls"]);
    expect(commands.prefs.pins("p-ben").map(pin => pin.id), "a new person starts with the page pins").toEqual(["t-brief", "t-decide", "t-pulls", "t-skills"]);
  });

  it("the thirteenth pin is 409 limitReached; a move outside the list is 400; an unknown pin is 404", async () => {
    const s = who = await startOwner();
    for (let n = 1; n <= 9; n++) await openTopic(s, `Sample ${n}`, "dev");
    for (let n = 1; n <= 8; n++) expect((await send(s, { type: "pin.add", pinId: `p-sample-${n}` })).status).toBe(200);
    expect(await pinned(s)).toHaveLength(12);
    const over = await send(s, { type: "pin.add", pinId: "p-sample-9" });
    expect(over.status).toBe(409);
    expectApiError(409, over.body);
    expect(over.body).toMatchObject({ code: "limitReached" });
    expect(await pinned(s)).toHaveLength(12);
    expect((await send(s, { type: "pin.remove", pinId: "p-sample-1" })).status).toBe(200);
    expect((await send(s, { type: "pin.add", pinId: "p-sample-9" })).status, "room again").toBe(200);

    const before = await pinned(s);
    for (const to of [12, 13, 255]) {
      const got = await send(s, { type: "pin.move", pinId: "t-brief", to });
      expect({ to, status: got.status }).toEqual({ to, status: 400 });
      expectApiError(400, got.body);
    }
    const unpinned = await send(s, { type: "pin.move", pinId: "p-sample-1", to: 0 });
    expect(unpinned.status, "a pin that is not pinned has no place to move from").toBe(400);
    expect(await pinned(s)).toEqual(before);
    for (const body of [{ type: "pin.add", pinId: "p-nope" }, { type: "pin.remove", pinId: "p-nope" }, { type: "pin.move", pinId: "p-nope", to: 0 }, { type: "pin.add", pinId: "a-sample-1" }]) {
      const got = await send(s, body);
      expect(got.status, JSON.stringify(body)).toBe(404);
      expectApiError(404, got.body);
    }
  });

  it("pins are per module and survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-pins-restart-"));
    dirs.push(dir);
    const boot = () => {
      const store = new Store(dir);
      stores.push(store);
      return { store, commands: new CockpitCommands({
        store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null, feed: new CockpitFeed(() => 0),
        held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
      }) };
    };
    const first = boot();
    const ids = (c: CockpitCommands) => c.prefs.pins("owner").map(pin => pin.id);
    for (const body of [{ type: "pin.remove", pinId: "t-brief" }, { type: "pin.move", pinId: "t-skills", to: 0 }, { type: "module.switch", moduleId: "gtm" }, { type: "pin.remove", pinId: "t-drafts" }])
      expect((await first.commands.run(OWNER, body, null)).status).toBe(200);
    expect(ids(first.commands)).toEqual(["t-brief", "t-decide", "t-skills"]);
    first.store.close();
    const second = boot();
    expect(ids(second.commands), "gtm after the restart").toEqual(["t-brief", "t-decide", "t-skills"]);
    expect((await second.commands.run(OWNER, { type: "module.switch", moduleId: "dev" }, null)).status).toBe(200);
    expect(ids(second.commands), "dev keeps its own order").toEqual(["t-skills", "t-decide", "t-pulls"]);
    // Emptying a list is a choice: it does not start again from the page pins.
    for (const pinId of ["t-skills", "t-decide", "t-pulls"]) await second.commands.run(OWNER, { type: "pin.remove", pinId }, null);
    expect(ids(second.commands)).toEqual([]);
    second.store.close();
    expect(ids(boot().commands)).toEqual([]);
  });
});
