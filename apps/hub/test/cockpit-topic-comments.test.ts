import { expect, it } from "vitest";
import type { CommandResult, TopicView } from "@morndo/cockpit-api";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

it("on a topic page, a comment on a selection of words and a comment on an item each reach the item's lane", async () => {
  const builder = "%5";
  const laneId = cockpitLaneId(builder);
  const lanes = [{ id: builder, name: "sample-builder" }, { id: "%6", name: "manager" }];
  const typed: { id: string; text: string }[] = [];
  const observation = new ObservationService({
    listWorkers: async () => lanes.map(lane => ({ ...lane, location: "sample", node: "sample-node", offline: false })),
    captureMany: async () => new Map(),
  }, 1000);
  const hub = await startInProcessHub({
    observation,
    steering: store => new SteeringService(store, { send: async (id, text) => {
      typed.push({ id, text }); return { problem: null, typedAt: Date.now() };
    } }),
  });
  try {
    await observation.poll();
    const cookie = await signedCookie(hub);
    const token = hub.agents.issue("sample-manager", "manager").secret;
    const headers = { authorization: `Bearer ${token}` };
    expect.soft((await hub.post("/api/agent/topics", { name: "Web app", module: "dev" }, headers)).status).toBe(201);
    expect.soft((await hub.post("/api/agent/lanes/sample-builder/topic", { topicId: "web-app" }, headers)).status).toBe(200);
    const page = { kind: "topic", id: "web-app" };
    const item = { kind: "lane", id: laneId, label: "sample-builder" };
    const act = (key: string, target: object) => readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ type: "comment.create", page, target, text: key }),
    });
    const words = await act("sample words", { kind: "words", item, words: { field: "title", start: 0, end: 6, quote: "sample" } });
    const whole = await act("sample item", { kind: "item", item });
    expect.soft(words.status).toBe(200);
    expect.soft(whole.body).toMatchObject({ comment: { recipient: { id: laneId } } });
    expect(expectContract<CommandResult>("CommandResult", words.status, words.body).comment?.recipient.id).toBe(laneId);
    expect(expectContract<CommandResult>("CommandResult", whole.status, whole.body).comment?.recipient.id).toBe(laneId);
    const got = await readCockpit(hub, "/api/cockpit/topics/web-app", cookie);
    expect(expectContract<TopicView>("TopicView", got.status, got.body).lanes).toMatchObject([{ id: laneId, title: "sample-builder" }]);
    await expect.poll(() => typed).toEqual([
      { id: builder, text: expect.stringContaining('words "sample"') },
      { id: builder, text: expect.stringContaining("sample item") },
    ]);
  } finally { await hub.close(); }
});
