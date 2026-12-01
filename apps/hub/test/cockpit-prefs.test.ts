// prefs.set (S7, H39 to H43): the reader's theme, chat mode, briefs per day and interrupt rule, the layout per device, the
// defaults, the refusals, and that none of it needs a fresh passkey. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, SettingsView, WorkspaceView } from "@morndo/cockpit-api";
import { STEP_UP_CHOICES } from "@morndo/domain";
import { Store } from "../src/adapters/store.ts";
import { CockpitCommands, type Caller } from "../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { expectApiError, expectContract, openFeed } from "./helpers/cockpit.ts";
import { get, heard, send, startOwner, type Owner } from "./helpers/prefs.ts";

let who: Owner | null = null;
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  await who?.hub.close();
  who = null;
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed by the test */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(o: { now?: () => number } = {}): Promise<Owner> {
  who = await startOwner(o);
  return who;
}
const workspace = async (s: Owner, query = "") => { const got = await get(s, `/workspace${query}`); return expectContract<WorkspaceView>("WorkspaceView", got.status, got.body); };
const settings = async (s: Owner, query = "") => { const got = await get(s, `/settings${query}`); return expectContract<SettingsView>("SettingsView", got.status, got.body); };

describe("prefs.set", () => {
  it("prefs.set stores the caller's theme, chat mode, briefs per day and interrupt rule", async () => {
    const s = await start();
    const feed = await openFeed(s.hub, "/api/cockpit/feed?after=0", s.cookie);
    try {
      const got = await send(s, {
        type: "prefs.set", theme: { id: "ember", strength: 70, glass: 40 }, chatMode: "sidebar", briefsPerDay: 2, interruptOnlyUrgent: false,
      });
      const result = expectContract<CommandResult>("CommandResult", got.status, got.body);
      expect(result).toMatchObject({ ok: true, receipt: null, laneId: null, message: null });
      expect(result.events.map(event => event.type)).toEqual(["prefs.changed", "brief.changed"]);
      const view = await workspace(s);
      expect(view.workspace.theme).toEqual({ id: "ember", name: "Ember", strength: 70, glass: 40, effectiveGlass: 40 });
      expect(view.chatMode).toBe("sidebar");
      const page = await settings(s);
      expect(page).toMatchObject({ briefsPerDay: 2, interruptOnlyUrgent: false, chatMode: "sidebar" });
      expect(page.theme).toEqual(view.workspace.theme);
      const sent = await heard(feed, 2);
      expect(sent).toEqual(result.events);
      expect(feed.invalid).toEqual([]);
      // Only what changed is brief.changed: no briefs per day, no brief frame.
      const quiet = await send(s, { type: "prefs.set", chatMode: "floating" });
      expect(expectContract<CommandResult>("CommandResult", quiet.status, quiet.body).events.map(event => event.type)).toEqual(["prefs.changed"]);
      expect((await settings(s)).briefsPerDay).toBe(2);
    } finally { feed.ws.close(); }
  });

  it("prefs.changed and brief.changed reach only the caller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-prefs-"));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    const feed = new CockpitFeed(() => Date.parse("2026-11-30T12:00:00Z"), "epoch-north");
    const commands = new CockpitCommands({
      store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null,
      feed, held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
    });
    const heardBy: Record<string, string[]> = { owner: [], "p-ben": [] };
    for (const person of Object.keys(heardBy)) feed.listen(person, frame => { heardBy[person]!.push(frame.type); });
    const owner = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;
    const answer = await commands.run(owner, { type: "prefs.set", briefsPerDay: 1, theme: { id: "moss" } }, null);
    expect(answer.status).toBe(200);
    expect(heardBy).toEqual({ owner: ["prefs.changed", "brief.changed"], "p-ben": [] });
    expect(feed.resume(0, "epoch-north", "p-ben")).toEqual([]);
    // What is stored is the owner's: another person's own preferences are still the defaults.
    expect(commands.prefs.preferences("owner").briefsPerDay).toBe(1);
    expect(commands.prefs.preferences("p-ben")).toMatchObject({ briefsPerDay: 3, theme: { id: "ink", strength: 0 } });
  });

  it("a layout with a deviceId is that device's; without one it is the person's default", async () => {
    const s = await start();
    expect((await send(s, { type: "prefs.set", layout: { sidebarWidth: 300 } })).status).toBe(200);
    expect((await send(s, { type: "prefs.set", deviceId: "device-phone", layout: { chatWidth: 500 } })).status).toBe(200);
    expect((await workspace(s)).layout).toEqual({ sidebarWidth: 300, chatWidth: 400 });
    expect((await workspace(s, "?deviceId=device-phone")).layout).toEqual({ sidebarWidth: 300, chatWidth: 500 });
    expect((await settings(s, "?deviceId=device-phone")).layout).toEqual({ sidebarWidth: 300, chatWidth: 500 });
    expect((await settings(s)).layout).toEqual({ sidebarWidth: 300, chatWidth: 400 });
    expect((await workspace(s, "?deviceId=device-tablet")).layout, "a device that set nothing has the default").toEqual({ sidebarWidth: 300, chatWidth: 400 });
    expect((await get(s, "/workspace?deviceId=")).status).toBe(400);
    expect((await get(s, `/settings?deviceId=${"d".repeat(201)}`)).status).toBe(400);
  });

  it("a theme id without a strength takes its default; effective glass follows glass", async () => {
    const s = await start();
    const theme = async () => (await workspace(s)).workspace.theme;
    expect(await theme()).toEqual({ id: "ink", name: "Ink", strength: 0, glass: null, effectiveGlass: 25 });
    await send(s, { type: "prefs.set", theme: { id: "moss" } });
    expect(await theme()).toEqual({ id: "moss", name: "Moss", strength: 55, glass: null, effectiveGlass: 50 });
    await send(s, { type: "prefs.set", theme: { glass: 10 } });
    expect(await theme()).toEqual({ id: "moss", name: "Moss", strength: 55, glass: 10, effectiveGlass: 10 });
    await send(s, { type: "prefs.set", theme: { strength: 80 } });
    expect(await theme()).toMatchObject({ id: "moss", strength: 80, glass: 10 });
    await send(s, { type: "prefs.set", theme: { id: "sky" } });
    expect(await theme(), "a new id takes its own default strength, and keeps the glass").toEqual({ id: "sky", name: "Sky", strength: 55, glass: 10, effectiveGlass: 10 });
    await send(s, { type: "prefs.set", theme: { glass: null } });
    expect(await theme()).toMatchObject({ glass: null, effectiveGlass: 50 });
    await send(s, { type: "prefs.set", theme: { id: "ink" } });
    expect(await theme()).toEqual({ id: "ink", name: "Ink", strength: 0, glass: null, effectiveGlass: 25 });
    await send(s, { type: "prefs.set", theme: { id: "ink", strength: 30 } });
    expect(await theme()).toMatchObject({ id: "ink", strength: 30 });
  });

  it("out-of-range values and unknown fields are 400 with their paths", async () => {
    const s = await start();
    const before = await settings(s);
    const cases: [unknown, string][] = [
      [{ type: "prefs.set", briefsPerDay: 4 }, "/briefsPerDay"],
      [{ type: "prefs.set", briefsPerDay: 0 }, "/briefsPerDay"],
      [{ type: "prefs.set", briefsPerDay: 1.5 }, "/briefsPerDay"],
      [{ type: "prefs.set", chatMode: "wide" }, "/chatMode"],
      [{ type: "prefs.set", interruptOnlyUrgent: "yes" }, "/interruptOnlyUrgent"],
      [{ type: "prefs.set", theme: { strength: 101 } }, "/theme/strength"],
      [{ type: "prefs.set", theme: { id: "neon" } }, "/theme/id"],
      [{ type: "prefs.set", theme: { glass: -1 } }, "/theme/glass"],
      [{ type: "prefs.set", layout: { sidebarWidth: 100 } }, "/layout/sidebarWidth"],
      [{ type: "prefs.set", layout: { chatWidth: 700 } }, "/layout/chatWidth"],
      [{ type: "prefs.set", deviceId: "", layout: { chatWidth: 400 } }, "/deviceId"],
      [{ type: "prefs.set", deviceId: "d".repeat(201), layout: { chatWidth: 400 } }, "/deviceId"],
      [{ type: "prefs.set", volume: 11 }, "/volume"],
    ];
    for (const [body, path] of cases) {
      const got = await send(s, body);
      expect(got.status, JSON.stringify(body)).toBe(400);
      expectApiError(400, got.body);
      expect(got.body, JSON.stringify(body)).toMatchObject({ errors: expect.arrayContaining([expect.objectContaining({ path })]) });
    }
    expect(await settings(s), "a refused command changes nothing").toEqual(before);
  });

  it("prefs.set needs no fresh passkey", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const s = await start({ now: () => now });
    now += STEP_UP_CHOICES["1h"];
    const lane = await send(s, { type: "lane.file", text: "Check the queue." });
    expect(lane.status, "a lane command does").toBe(403);
    const got = await send(s, { type: "prefs.set", chatMode: "sidebar", briefsPerDay: 1 });
    expect(got.status).toBe(200);
    expect((await settings(s)).chatMode).toBe("sidebar");
  });

  it("the same key and body answers what it answered, and another body under the key is refused", async () => {
    const s = await start();
    const first = await send(s, { type: "prefs.set", briefsPerDay: 2 }, "prefs-key-1");
    await send(s, { type: "prefs.set", briefsPerDay: 3 });
    const again = await send(s, { type: "prefs.set", briefsPerDay: 2 }, "prefs-key-1");
    expect(again).toEqual(first);
    expect((await settings(s)).briefsPerDay, "the repeat did not set it again").toBe(3);
    const other = await send(s, { type: "prefs.set", briefsPerDay: 1 }, "prefs-key-1");
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: "idempotencyKeyReused" });
  });

  it("prefs survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-prefs-restart-"));
    dirs.push(dir);
    const boot = () => {
      const store = new Store(dir);
      stores.push(store);
      const commands = new CockpitCommands({
        store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null, feed: new CockpitFeed(() => 0),
        held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
      });
      return { store, commands };
    };
    const owner = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;
    const first = boot();
    for (const body of [
      { type: "prefs.set", theme: { id: "tide", strength: 61, glass: 5 }, chatMode: "sidebar", briefsPerDay: 1, interruptOnlyUrgent: false },
      { type: "prefs.set", layout: { sidebarWidth: 250 } },
      { type: "prefs.set", deviceId: "device-phone", layout: { chatWidth: 333 } },
      { type: "module.switch", moduleId: "gtm" },
    ]) expect((await first.commands.run(owner, body, null)).status).toBe(200);
    first.store.close();
    const second = boot();
    expect(second.commands.prefs.preferences("owner")).toEqual({
      theme: { id: "tide", name: "Tide", strength: 61, glass: 5, effectiveGlass: 5 }, chatMode: "sidebar", briefsPerDay: 1, interruptOnlyUrgent: false,
      layout: { sidebarWidth: 250, chatWidth: 400 },
    });
    expect(second.commands.prefs.preferences("owner", "device-phone").layout).toEqual({ sidebarWidth: 250, chatWidth: 333 });
    expect(second.commands.prefs.moduleOf("owner")).toBe("gtm");
  });
});
