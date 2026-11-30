// The contract text for laneId matches what the hub sends: a session ask carries its lane, open, settled or closed.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const SAYS = /open, settled or closed/;

it("describes laneId as the lane a session ask carries, open, settled or closed", () => {
  const feed = readFileSync(new URL("../../../packages/protocol/src/feed.ts", import.meta.url), "utf8");
  const hub = readFileSync(new URL("../src/application/escalation-service.ts", import.meta.url), "utf8");
  expect(feed.slice(feed.indexOf("laneId") - 400, feed.indexOf("laneId:") + 80)).toMatch(SAYS);
  expect(hub.slice(hub.indexOf("`laneId`"), hub.indexOf("`laneId`") + 400)).toMatch(SAYS);
});
