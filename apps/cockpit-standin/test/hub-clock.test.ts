// The stand-in's Date header carries the hub's clock (its demo clock), so a client judges undo windows and due times
// against the hub, not against its own device clock.
import { afterEach, describe, expect, it } from "vitest";
import { start } from "../src/main.ts";

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.close())); });

describe("the hub's clock", () => {
  it("is the Date header of every answer, success or problem", async () => {
    const at = "2026-11-16T09:12:34+01:00";
    const server = await start("gtm", 0, () => at);
    servers.push(server);
    const ok = await fetch(`http://127.0.0.1:${server.port}/api/cockpit/brief`);
    expect(ok.status).toBe(200);
    expect(Date.parse(ok.headers.get("date") ?? "")).toBe(Date.parse("2026-11-16T08:12:34Z"));
    const missing = await fetch(`http://127.0.0.1:${server.port}/api/cockpit/lanes/no-such-lane`);
    expect(missing.status).toBe(404);
    expect(Date.parse(missing.headers.get("date") ?? "")).toBe(Date.parse("2026-11-16T08:12:34Z"));
  });

  it("keeps an overnight row whose window has passed apart from one still open, by that clock", async () => {
    const server = await start("gtm", 0, () => "2026-11-16T08:45:00+01:00");
    servers.push(server);
    const response = await fetch(`http://127.0.0.1:${server.port}/api/cockpit/brief`);
    const hubNow = Date.parse(response.headers.get("date") ?? "");
    const brief = await response.json() as { overnight: Array<{ id: string; undoable: boolean; undoUntilAt: string | null }> };
    const open = brief.overnight.filter(row => row.undoable && row.undoUntilAt && Date.parse(row.undoUntilAt) > hubNow).map(row => row.id);
    expect(open).toEqual(["o2", "o4", "o5"]);
  });

  it.each(["dev", "gtm"] as const)("returns seeded Later in %s without answering", async module => {
    let now = "2026-11-16T08:45:00+01:00";
    const server = await start(module, 0, () => now);
    servers.push(server);
    const readQueue = async () => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/cockpit/decisions`);
      return await response.json() as { open: number; items: { id: string; need?: string; laterUntil?: string | null; state: string }[] };
    };
    const before = await readQueue();
    expect(before.items.some(row => row.need === "task" && !row.laterUntil)).toBe(true);
    const parked = before.items.find(row => row.laterUntil);
    expect(parked?.laterUntil).toBeTruthy();
    now = parked!.laterUntil!;
    const after = await readQueue();
    expect(after.open).toBe(before.open + 1);
    expect(after.items.find(row => row.id === parked!.id)).toMatchObject({ state: "open", laterUntil: null });
  });

});

it.each(["dev", "gtm"] as const)("shows the last due written slot with readable links in %s", async module => {
  let now = "2026-11-16T07:15:00+01:00";
  const server = await start(module, 0, () => now);
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}/api/cockpit`;
  const read = async () => (await fetch(base + "/brief")).json() as Promise<import("@morndo/cockpit-api").BriefView>;
  const before = await read();
  expect(before.at).toBe(now);
  expect(before.written).toMatchObject({ slot: "2026-11-15T18:00", state: "here" });
  const bullets = before.written!.blocks.flatMap(block => block.markdown.split("\n")).filter(line => line.startsWith("- "));
  expect(bullets).toHaveLength(4);
  const links = bullets.flatMap(line => [...line.matchAll(/\]\(morndo:\/\/(lane|decision|page)\/([a-z0-9-]+)\)/g)]);
  expect(links.map(link => link[1]!).sort((a, b) => a.localeCompare(b))).toEqual(["decision", "lane", "page", "page"]);
  for (const [, kind, id] of links) expect((await fetch(`${base}/${kind}s/${id}`)).status).toBe(200);
  const archive = (await (await fetch(base + "/briefs")).json()) as import("@morndo/cockpit-api").BriefArchive;
  expect(archive.items.some(item => item.slot === before.written!.slot)).toBe(false);
  now = "2026-11-16T08:00:00+01:00";
  expect((await read()).written).toMatchObject({ slot: "2026-11-16T08:00", state: "here" });
});
