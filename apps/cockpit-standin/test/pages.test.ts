import { validate, type BriefView, type MembersView, type PageView } from "@morndo/cockpit-api";
import { afterEach, beforeEach, expect, it } from "vitest";
import { start } from "../src/main.ts";
import { DEMO_AT } from "../src/world.ts";

let server: Awaited<ReturnType<typeof start>>;
let base: string;
beforeEach(async () => {
  server = await start("dev", 0, () => DEMO_AT);
  base = `http://127.0.0.1:${server.port}/api/cockpit`;
});
afterEach(async () => { await server.close(); });

it("lists two page fixtures and links to them from the written brief", async () => {
  const pages = await fetch(base + "/pages");
  expect(pages.status).toBe(200);
  expect(pages.headers.get("cache-control")).toContain("no-store");
  const list = await pages.json();
  expect(validate("PagesView", list).ok).toBe(true);
  expect(list).toEqual({ items: [
    { slug: "sample-inventory", title: "Juniper shed inventory", by: "Sample Workshop", updatedAt: expect.any(String) },
    { slug: "hostile-sample", title: "Hostile sample page", by: "Sample Workshop", updatedAt: expect.any(String) },
  ] });
  const brief = await (await fetch(base + "/brief")).json() as BriefView;
  expect(JSON.stringify(brief.written)).toContain("morndo://page/sample-inventory");
  expect(JSON.stringify(brief.written)).toContain("morndo://page/hostile-sample");
});

it("only returns the fixture HTML in JSON, including the hostile sample", async () => {
  const stock = await fetch(base + "/pages/sample-inventory");
  expect(stock.status).toBe(200);
  expect(stock.headers.get("content-type")).toMatch(/^application\/json/);
  const inventory = await stock.json() as PageView;
  expect(validate("PageView", inventory).ok).toBe(true);
  expect(inventory.html).not.toMatch(/<h1\b/i);
  expect(inventory.html).toMatch(/data-copy/);
  expect(inventory.html).toMatch(/data:image\//);
  const hostile = await fetch(base + "/pages/hostile-sample");
  expect(hostile.status).toBe(200);
  expect(hostile.headers.get("cache-control")).toContain("no-store");
  const page = await hostile.json() as PageView;
  expect(validate("PageView", page).ok).toBe(true);
  expect(page.html).not.toMatch(/<h1\b/i);
  expect(page.html).toContain("<h2>Isolation sample</h2>");
  for (const text of [/<script/i, /https:\/\/[^/]+\.example\.test/, /<iframe/i, /<a href=/i]) {
    expect(page.html).toMatch(text);
  }
});

it("gives a member the owner-view refusal even if the page does not exist", async () => {
  const invited = await fetch(base + "/actions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "access.invite", topicId: "web", nameOrEmail: "quill@example.test" }),
  });
  expect(invited.status).toBe(200);
  const members = await (await fetch(base + "/members")).json() as MembersView;
  const id = members.invitations.find(invite => invite.nameOrEmail === "quill@example.test")?.personId;
  expect(id).toBeTruthy();
  for (const path of ["/pages", "/pages/sample-inventory", "/pages/missing-page"]) {
    const res = await fetch(`${base}${path}?as=${id}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden" });
  }
});
