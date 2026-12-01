// Recent pages (S7, H42): the last six distinct pages per person and module, newest first; a page the reader cannot open is
// 404 on the visit and left out when read. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RecentView, Target } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { CockpitCommands } from "../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { expectApiError, expectContract } from "./helpers/cockpit.ts";
import { get, openTopic, send, startOwner, type Owner } from "./helpers/prefs.ts";

let who: Owner | null = null;
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  await who?.hub.close();
  who = null;
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed by the test */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const recent = async (s: Owner) => { const got = await get(s, "/recent"); return expectContract<RecentView>("RecentView", got.status, got.body).items; };
const visit = (s: Owner, target: Target) => send(s, { type: "recent.visit", target });
const topic = (id: string): Target => ({ kind: "topic", id });

describe("recent pages", () => {
  it("recent.visit keeps six distinct pages, newest first, per person and module", async () => {
    const s = who = await startOwner();
    for (const name of ["Alpha one", "Beta two", "Gamma three", "Delta four"]) await openTopic(s, name, "dev");
    await openTopic(s, "Launch plan", "gtm");
    expect(await recent(s)).toEqual([]);
    const pages: Target[] = [
      { kind: "brief", id: null }, topic("alpha-one"), topic("beta-two"), { kind: "skills", id: null }, topic("gamma-three"), { kind: "settings", id: null },
      topic("delta-four"),
    ];
    for (const page of pages) expect((await visit(s, page)).status).toBe(200);
    let items = await recent(s);
    expect(items.map(item => item.target)).toEqual([...pages.slice(1)].reverse());
    expect(items).toHaveLength(6);
    expect(items.map(item => item.title)).toEqual(["Delta four", "Settings", "Gamma three", "Skills", "Beta two", "Alpha one"]);
    expect(items.every(item => !Number.isNaN(Date.parse(item.at)))).toBe(true);
    // A page opened again is moved to the front, not listed twice.
    expect((await visit(s, topic("beta-two"))).status).toBe(200);
    items = await recent(s);
    expect(items.map(item => item.title)).toEqual(["Beta two", "Delta four", "Settings", "Gamma three", "Skills", "Alpha one"]);
    // Another module has its own list.
    expect((await send(s, { type: "module.switch", moduleId: "gtm" })).status).toBe(200);
    expect(await recent(s)).toEqual([]);
    expect((await visit(s, topic("launch-plan"))).status).toBe(200);
    expect((await recent(s)).map(item => item.title)).toEqual(["Launch plan"]);
    expect((await send(s, { type: "module.switch", moduleId: "dev" })).status).toBe(200);
    expect((await recent(s)).map(item => item.title)).toEqual(["Beta two", "Delta four", "Settings", "Gamma three", "Skills", "Alpha one"]);
  });

  it("another person's recent pages are their own", () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-recent-"));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    const commands = new CockpitCommands({
      store, now: () => Date.parse("2026-11-30T12:00:00Z"), sessions: null, comments: null, feed: new CockpitFeed(() => 0),
      held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
    });
    expect(commands.prefs.apply("owner", { type: "recent.visit", target: { kind: "brief", id: null } })).toMatchObject({ ok: true });
    expect(commands.prefs.recent("owner").items).toHaveLength(1);
    expect(commands.prefs.recent("p-ben").items).toEqual([]);
    expect(commands.prefs.apply("p-ben", { type: "recent.visit", target: { kind: "skills", id: null } })).toMatchObject({ ok: true });
    expect(commands.prefs.recent("owner").items.map(item => item.title)).toEqual(["Brief"]);
    expect(commands.prefs.recent("p-ben").items.map(item => item.title)).toEqual(["Skills"]);
  });

  it("a page the caller cannot open is 404 and never listed", async () => {
    const s = who = await startOwner();
    await openTopic(s, "Alpha one", "dev");
    expect((await visit(s, topic("alpha-one"))).status).toBe(200);
    for (const target of [topic("no-such-topic"), { kind: "lane", id: "no-such-lane" }, { kind: "decision", id: "d1" }, { kind: "thread", id: "t1" }, { kind: "topic", id: null }] as Target[]) {
      const got = await visit(s, target);
      expect({ target, status: got.status }).toEqual({ target, status: 404 });
      expectApiError(404, got.body);
    }
    expect((await recent(s)).map(item => item.title)).toEqual(["Alpha one"]);
    // A page that was open and no longer is, is dropped when the list is read.
    s.hub.store.db.prepare("DELETE FROM topics WHERE id = ?").run("alpha-one");
    expect(await recent(s)).toEqual([]);
  });

  it("recent is read with GET only", async () => {
    const s = who = await startOwner();
    const got = await send(s, { type: "recent.visit", target: { kind: "brief", id: null } });
    expect(got.status).toBe(200);
    const wrong = await fetch(`${s.hub.base}/api/cockpit/recent`, { method: "POST", headers: { cookie: `__Host-morndo=${s.cookie}`, origin: "https://hub.example.test" } });
    expect(wrong.status).toBe(405);
  });
});
