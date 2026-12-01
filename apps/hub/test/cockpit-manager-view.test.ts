import { expect, it } from "vitest";
import type { ManagerView } from "@morndo/cockpit-api";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

it("/manager serves the lanes in motion with their topic names and empty asks, since, schedules and shared resources", async () => {
  const lanes = ["builder", "idle", "manager"].map((name, i) => ({ id: `%${i + 1}`, name, location: "sample", node: "sample-node", offline: false }));
  let screen = "$ ";
  const observation = new ObservationService({
    listWorkers: async () => lanes,
    captureMany: async ids => new Map(ids.map(id => [id, id === "%1" ? screen : "$ "])),
  }, 60_000);
  const hub = await startInProcessHub({ observation });
  try {
    await observation.poll();
    screen = "$ sample work in progress";
    await observation.poll();
    expect(observation.snapshot().workers.find(lane => lane.name === "builder")?.state).toBe("active");
    const token = hub.agents.issue("sample-manager", "manager").secret;
    const headers = { authorization: `Bearer ${token}` };
    expect.soft((await hub.post("/api/agent/topics", { name: "Web app", module: "dev" }, headers)).status).toBe(201);
    expect.soft((await hub.post("/api/agent/lanes/builder/topic", { topicId: "web-app" }, headers)).status).toBe(200);
    const got = await readCockpit(hub, "/api/cockpit/manager", await signedCookie(hub));
    expect(expectContract<ManagerView>("ManagerView", got.status, got.body)).toMatchObject({
      lanes: [{ title: "builder", topicId: "web-app", topicName: "Web app", stateWord: "working" }],
      asks: [], since: [], schedules: [], sharedResources: [],
    });
  } finally { await hub.close(); }
});
