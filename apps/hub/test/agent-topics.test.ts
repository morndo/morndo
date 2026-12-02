import { afterEach, beforeEach, expect, it } from "vitest";
import type { SidebarView } from "@morndo/cockpit-api";
import { expectContract, openFeed, readCockpit, signedCookie, waitUntil } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let hub: InProcessHub;
let manager: string;
beforeEach(async () => {
  hub = await startInProcessHub();
  manager = hub.agents.issue("sample-manager", "manager").secret;
});
afterEach(async () => { await hub.close(); });

const create = (name = "Web app", module = "dev", secret = manager) =>
  hub.post("/api/agent/topics", { name, module }, { authorization: `Bearer ${secret}`, "x-morndo-lane": "sample-worker" });

async function sidebar(cookie: string) {
  const view = await readCockpit(hub, "/api/cockpit/sidebar", cookie);
  return expectContract<SidebarView>("SidebarView", view.status, view.body);
}

it("the Manager opens a project with its token and the owner's sidebar groups it", async () => {
  const cookie = await signedCookie(hub);
  const feed = await openFeed(hub, "/api/cockpit/feed", cookie);
  try {
    const made = await create();
    expect(made.status).toBe(201);
    expect(await made.json()).toEqual({ id: "web-app" });
    expect((await sidebar(cookie)).groups).toEqual([
      { id: "web-app", name: "Web app", kind: "project", icon: "file", open: false, lanes: [], stateWord: "Idle", mark: null },
    ]);
    await waitUntil(() => feed.messages.some(text => {
      const event = JSON.parse(text);
      return event.type === "topic.changed" && event.topicId === "web-app";
    }), 2000);
    expect(feed.invalid).toEqual([]);
  } finally { feed.ws.terminate(); }
});

it("a worker token and no token are refused", async () => {
  const worker = hub.agents.issue("sample-worker", "worker").secret;
  expect.soft((await create("Web app", "dev", worker)).status).toBe(403);
  expect.soft((await hub.post("/api/agent/topics", { name: "Web app", module: "dev" })).status).toBe(401);
  expect.soft((await create("")).status).toBe(400);
  expect.soft((await create("x".repeat(201))).status).toBe(400);
});

it("a second topic of the same name takes the next free slug", async () => {
  expect((await create()).status).toBe(201);
  const second = await create();
  expect(second.status).toBe(201);
  expect(await second.json()).toEqual({ id: "web-app-2" });
});

it("the Manager renames a topic and sets its icon and intro; the intro is sealed at rest", async () => {
  expect((await create()).status).toBe(201);
  const intro = "The sample introduction.";
  const renamed = await hub.post("/api/agent/topics/web-app", { name: "Web console", icon: "mobile", intro }, { authorization: `Bearer ${manager}` });
  expect(renamed.status).toBe(200);
  const cookie = await signedCookie(hub);
  const got = await readCockpit(hub, "/api/cockpit/topics/web-app", cookie);
  expect(got.body).toMatchObject({ name: "Web console", icon: "mobile", intro });
  const row = hub.store.db.prepare("SELECT intro FROM topics WHERE id = 'web-app'").get();
  expect(row).toEqual({ intro: expect.any(String) });
  expect(JSON.stringify(row)).not.toContain(intro);
});

it("a topic the Manager opens with an intro keeps it sealed at rest", async () => {
  const intro = "The introduction a topic is opened with.";
  const made = await hub.post("/api/agent/topics", { name: "Web app", module: "dev", intro }, { authorization: `Bearer ${manager}` });
  expect(made.status).toBe(201);
  const cookie = await signedCookie(hub);
  const got = await readCockpit(hub, "/api/cockpit/topics/web-app", cookie);
  expect(got.body).toMatchObject({ intro });
  const row = hub.store.db.prepare("SELECT intro FROM topics WHERE id = 'web-app'").get();
  expect(row).toEqual({ intro: expect.stringMatching(/^s1\./) });
  expect(JSON.stringify(row)).not.toContain(intro);
});

it("a gtm topic is kind topic and stays out of the dev sidebar", async () => {
  expect((await create("Sample launch", "gtm")).status).toBe(201);
  const cookie = await signedCookie(hub);
  expect((await sidebar(cookie)).groups).toEqual([]);
  const got = await readCockpit(hub, "/api/cockpit/topics/sample-launch", cookie);
  expect(got.status).toBe(200);
  expect(got.body).toMatchObject({ id: "sample-launch", kind: "topic", crumb: "Topic" });
});
