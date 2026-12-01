// A topic page whose placed lane has a board task: TopicView.tasks is checked against the contract's TaskRow, and the
// task belongs to the lane its assignee names (exactly), placed in this topic.
import { afterAll, beforeAll, expect, it } from "vitest";
import type { TopicView } from "@morndo/cockpit-api";
import { expectContract, readCockpit, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";

const MANAGER = { kind: "manager", name: "manager", token: "tok-m" } as const;
const BUILDER = { kind: "worker", name: "builder", token: "tok-w" } as const;

let opened: RosterHub;
beforeAll(async () => { opened = await startRosterHub("North Annex"); });
afterAll(async () => { await opened.close(); });

it("a topic page lists the board task of its placed lane as a TaskRow, and no one else's", async () => {
  const { hub } = opened;
  const cookie = await signedCookie(hub);
  const headers = { authorization: `Bearer ${hub.agents.issue("sample-manager", "manager").secret}` };
  expect((await hub.post("/api/agent/topics", { name: "Sample project", module: "dev" }, headers)).status).toBe(201);
  expect((await hub.post("/api/agent/lanes/builder/topic", { topicId: "sample-project" }, headers)).status).toBe(200);
  const mine = hub.board.create({ title: "Ship it", assignee: "builder" }, MANAGER);
  if (!mine.ok) throw new Error(mine.problem);
  expect(hub.board.act(mine.task.key, { action: "move", to: "doing" }, BUILDER).ok).toBe(true);
  // A task of a lane that is not in the topic is not listed.
  const other = hub.board.create({ title: "Not here", assignee: "keeper" }, MANAGER);
  if (!other.ok) throw new Error(other.problem);
  expect(hub.board.act(other.task.key, { action: "move", to: "doing" }, { kind: "worker", name: "keeper", token: "tok-k" }).ok).toBe(true);
  // A task of a placed lane that is in review is listed too.
  expect((await hub.post("/api/agent/lanes/north-star/topic", { topicId: "sample-project" }, headers)).status).toBe(200);
  const review = hub.board.create({ title: "Check it", assignee: "north-star" }, MANAGER);
  if (!review.ok) throw new Error(review.problem);
  const worker = { kind: "worker", name: "north-star", token: "tok-s" } as const;
  expect(hub.board.act(review.task.key, { action: "move", to: "doing" }, worker).ok).toBe(true);
  const moved = hub.board.act(review.task.key, { action: "move", to: "review" }, worker);
  expect(moved.ok, JSON.stringify(moved)).toBe(true);
  const got = await readCockpit(hub, "/api/cockpit/topics/sample-project", cookie);
  const topic = expectContract<TopicView>("TopicView", got.status, got.body);
  expect(topic.lanes.map(lane => lane.title).sort()).toEqual(["builder", "north-star"]);
  const star = topic.lanes.find(lane => lane.title === "north-star")!;
  const builder = topic.lanes.find(lane => lane.title === "builder")!;
  const row = (lane: typeof builder, task: string) => ({
    laneId: lane.id, lane: lane.title, task, state: lane.state, stateWord: lane.stateWord, next: lane.next, nextAt: lane.nextAt, reason: null,
  });
  expect(topic.tasks).toHaveLength(2);
  expect(topic.tasks).toEqual(expect.arrayContaining([row(builder, "Ship it"), row(star, "Check it")]));
});
