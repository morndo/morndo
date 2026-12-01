// The review of S7: a frame leaves only after the change it describes is committed, a deviceId the command takes can be
// read, a person keeps at most six device layouts, and the gaps the finder named. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, FeedEvent, RecentView, SettingsView, SidebarView, WorkspaceView } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { CockpitCommands, type Caller } from "../src/application/cockpit-commands.ts";
import { CommandStore } from "../src/application/command-store.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { CockpitPrefs } from "../src/application/cockpit-prefs.ts";
import { expectContract, readCockpit, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";
import { get, send, startOwner, type Owner } from "./helpers/prefs.ts";

let who: Owner | null = null;
let roster: RosterHub | null = null;
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await who?.hub.close();
  who = null;
  await roster?.close();
  roster = null;
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed by the test */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OWNER = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;
const workspace = async (s: Owner, query = "") => { const got = await get(s, `/workspace${query}`); return expectContract<WorkspaceView>("WorkspaceView", got.status, got.body); };

const replayed = (feed: CockpitFeed): number[] => {
  const frames = feed.resume(0, feed.epoch, "owner");
  if (frames === "reset") throw new Error("the feed asked for a reset");
  return frames.map(frame => frame.seq);
};

function commandsOn() {
  const dir = mkdtempSync(join(tmpdir(), "morndo-prefs-review-"));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  const feed = new CockpitFeed(() => 0);
  const commands = new CockpitCommands({
    store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null, feed,
    held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
  });
  return { store, feed, commands };
}

describe("a frame goes out after its change is committed (item 1)", () => {
  it("a command whose answer cannot be stored sends no frame, leaves none in the replay log, and changes nothing", async () => {
    const { feed, commands } = commandsOn();
    const heard: FeedEvent[] = [];
    feed.listen("owner", frame => { heard.push(frame); });
    vi.spyOn(CommandStore.prototype, "finish").mockImplementation(() => { throw new Error("the answer could not be stored"); });
    const before = commands.prefs.moduleOf("owner");
    await expect(commands.run(OWNER, { type: "module.switch", moduleId: "gtm" }, "key-1")).rejects.toThrow("could not be stored");
    expect(heard).toEqual([]);
    expect(replayed(feed)).toEqual([]);
    expect(commands.prefs.moduleOf("owner")).toBe(before);
    await expect(commands.run(OWNER, { type: "prefs.set", chatMode: "sidebar", briefsPerDay: 1 }, "key-2")).rejects.toThrow();
    expect(commands.prefs.preferences("owner")).toMatchObject({ briefsPerDay: 3, chatMode: "floating" });
    expect(heard).toEqual([]);
    expect(replayed(feed)).toEqual([]);
  });

  it("the frames reach a listener only once the transaction is committed, numbered as the answer lists them", async () => {
    const { store, feed, commands } = commandsOn();
    const seen: { type: string; open: boolean }[] = [];
    feed.listen("owner", frame => { seen.push({ type: frame.type, open: store.db.inTransaction }); });
    const got = await commands.run(OWNER, { type: "prefs.set", chatMode: "sidebar", briefsPerDay: 2 }, "key-3");
    expect(got.status).toBe(200);
    expect(seen).toEqual([{ type: "prefs.changed", open: false }, { type: "brief.changed", open: false }]);
    const answer = got.body as CommandResult;
    expect(answer.events.map(event => event.seq)).toEqual([1, 2]);
    expect(replayed(feed)).toEqual([1, 2]);
    // The same key again is the stored answer, and no new frame.
    const again = await commands.run(OWNER, { type: "prefs.set", chatMode: "sidebar", briefsPerDay: 2 }, "key-3");
    expect(again.body).toEqual(got.body);
    expect(replayed(feed)).toHaveLength(2);
  });

  it("a refused command and a failed one use no sequence numbers, so the next frame is number 1", async () => {
    const { feed, commands } = commandsOn();
    const spy = vi.spyOn(CommandStore.prototype, "finish").mockImplementation(() => { throw new Error("no"); });
    await expect(commands.run(OWNER, { type: "module.switch", moduleId: "gtm" }, "key-4")).rejects.toThrow();
    spy.mockRestore();
    const got = await commands.run(OWNER, { type: "module.switch", moduleId: "gtm" }, "key-5");
    expect((got.body as CommandResult).events.map(event => event.seq)).toEqual([1]);
    expect(replayed(feed)).toEqual([1]);
  });
});

describe("a deviceId is counted in characters on every path (item 2, item 4)", () => {
  it("101 emoji are stored and read back from /workspace and /settings; 201 characters are refused on both paths", async () => {
    const s = who = await startOwner();
    const id = "😀".repeat(101);
    expect(id.length).toBe(202);
    expect((await send(s, { type: "prefs.set", deviceId: id, layout: { chatWidth: 500 } })).status).toBe(200);
    const q = `?deviceId=${encodeURIComponent(id)}`;
    expect((await workspace(s, q)).layout.chatWidth).toBe(500);
    const page = await get(s, `/settings${q}`);
    expect(expectContract<SettingsView>("SettingsView", page.status, page.body).layout.chatWidth).toBe(500);
    const long = "😀".repeat(201);
    expect((await send(s, { type: "prefs.set", deviceId: long, layout: { chatWidth: 500 } })).status).toBe(400);
    expect((await get(s, `/workspace?deviceId=${encodeURIComponent(long)}`)).status).toBe(400);
    expect((await get(s, `/settings?deviceId=${encodeURIComponent(long)}`)).status).toBe(400);
    const edge = "é".repeat(200);
    expect((await send(s, { type: "prefs.set", deviceId: edge, layout: { chatWidth: 420 } })).status).toBe(200);
    expect((await workspace(s, `?deviceId=${encodeURIComponent(edge)}`)).layout.chatWidth).toBe(420);
    expect((await get(s, `/workspace?deviceId=${encodeURIComponent("é".repeat(201))}`)).status).toBe(400);
  });
});

describe("device layouts per person are bounded (item 3)", () => {
  it("a person keeps six devices; a seventh replaces the one written longest ago, and a rewrite counts as new", async () => {
    const s = who = await startOwner();
    const set = (device: string, chatWidth: number) => send(s, { type: "prefs.set", deviceId: device, layout: { chatWidth } });
    const width = async (device: string) => (await workspace(s, `?deviceId=${device}`)).layout.chatWidth;
    for (let n = 1; n <= 6; n++) expect((await set(`d${n}`, 400 + n)).status).toBe(200);
    expect((await set("d1", 451)).status).toBe(200);              // d1 is now the newest, d2 the oldest
    expect((await set("d7", 407)).status).toBe(200);
    expect(await width("d2"), "the oldest was replaced: it shows the default").toBe(400);
    for (const [device, w] of [["d1", 451], ["d3", 403], ["d4", 404], ["d5", 405], ["d6", 406], ["d7", 407]] as const) expect(await width(device)).toBe(w);
    const rows = s.hub.store.db.prepare("SELECT COUNT(DISTINCT scope) AS n FROM cockpit_prefs WHERE person = ? AND scope LIKE 'device:%'").get("owner") as { n: number };
    expect(rows.n).toBe(6);
    // A device that is already kept never pushes another out.
    expect((await set("d3", 433)).status).toBe(200);
    expect((await set("d4", 434)).status).toBe(200);
    for (const device of ["d1", "d3", "d4", "d5", "d6", "d7"]) expect(await width(device)).not.toBe(400);
  });

  it("another person's devices are not counted against this one", () => {
    const { commands } = commandsOn();
    for (let n = 1; n <= 6; n++) commands.prefs.apply("p-ben", { type: "prefs.set", deviceId: `b${n}`, layout: { chatWidth: 500 } });
    for (let n = 1; n <= 7; n++) commands.prefs.apply("owner", { type: "prefs.set", deviceId: `o${n}`, layout: { chatWidth: 450 } });
    for (let n = 1; n <= 6; n++) expect(commands.prefs.preferences("p-ben", `b${n}`).layout.chatWidth).toBe(500);
    expect(commands.prefs.preferences("owner", "o1").layout.chatWidth).toBe(400);
    expect(commands.prefs.preferences("owner", "o7").layout.chatWidth).toBe(450);
  });
});

describe("test gaps (item 4)", () => {
  it("recent.visit of a real roster lane is listed as a recent page", async () => {
    const r = roster = await startRosterHub("North Annex");
    const cookie = await signedCookie(r.hub);
    const sidebar = await readCockpit(r.hub, "/api/cockpit/sidebar", cookie);
    const lane = expectContract<SidebarView>("SidebarView", sidebar.status, sidebar.body).managerLanes[0];
    if (!lane) throw new Error("the roster has no lane");
    const visit = await readCockpit(r.hub, "/api/cockpit/actions", cookie, {
      method: "POST",
      headers: { origin: "https://hub.example.test", "content-type": "application/json" },
      body: JSON.stringify({ type: "recent.visit", target: { kind: "lane", id: lane.id } }),
    });
    expect(visit.status).toBe(200);
    const got = await readCockpit(r.hub, "/api/cockpit/recent", cookie);
    const items = expectContract<RecentView>("RecentView", got.status, got.body).items;
    expect(items.map(item => [item.target, item.title])).toEqual([[{ kind: "lane", id: lane.id }, lane.title]]);
  });

  it("the Decide pin's badge counts the open decisions when there are some", () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-prefs-review-"));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    const prefs = new CockpitPrefs({ store, now: () => 0, decisionsOpen: () => 3 });
    const decide = prefs.pinnable("owner").find(pin => pin.id === "t-decide");
    expect(decide).toMatchObject({ badge: true, badgeCount: 3 });
  });
});
