import { afterEach, beforeEach, expect, it } from "vitest";
import type { DraftsView, TopicView, WorkspaceView } from "@morndo/cockpit-api";
import { expectApiError, expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let hub: InProcessHub;
let cookie: string;
beforeEach(async () => {
  hub = await startInProcessHub();
  cookie = await signedCookie(hub);
});
afterEach(async () => { await hub.close(); });
const read = (path: string) => readCockpit(hub, `/api/cockpit${path}`, cookie);

it("/topics/{id} serves a valid TopicView", async () => {
  const token = hub.agents.issue("sample-manager", "manager").secret;
  const made = await hub.post("/api/agent/topics", { name: "Web app", module: "dev" }, { authorization: `Bearer ${token}` });
  expect.soft(made.status).toBe(201);
  const got = await read("/topics/web-app");
  const topic = expectContract<TopicView>("TopicView", got.status, got.body);
  expect(topic).toMatchObject({
    id: "web-app", kind: "project", crumb: "Project", viewer: { role: "owner" },
    lanes: [], goal: null, health: { state: "idle", word: "Idle" },
  });
  expect(topic.history?.days.flatMap(day => day.entries)).toEqual([
    expect.objectContaining({ kind: "event", text: "Opened Web app.", actor: expect.objectContaining({ id: "manager", kind: "agent", name: "Manager" }) }),
  ]);
});

it("an unknown topic is 404", async () => {
  const got = await read("/topics/no-such-topic");
  expect(got.status).toBe(404);
  expectApiError(got.status, got.body);
  expect(got.body).toMatchObject({ detail: "No topic with that id." });
});

it("the workspace lists both modules, dev here, and the dev kind word", async () => {
  const got = await read("/workspace");
  const workspace = expectContract<WorkspaceView>("WorkspaceView", got.status, got.body);
  expect(workspace.module).toMatchObject({ id: "dev", kindWord: "Project" });
  expect(workspace.modules.map(({ id, here }) => ({ id, here }))).toEqual([
    { id: "gtm", here: false }, { id: "dev", here: true },
  ]);
});

it("/drafts serves an empty DraftsView", async () => {
  const got = await read("/drafts");
  expect(expectContract<DraftsView>("DraftsView", got.status, got.body).items).toEqual([]);
});
