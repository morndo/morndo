// A date-only due is the end of that day in one zone: the hub's zone.
// Lint and filing use that same rule. The CLI sends the date unchanged.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import type { Watch } from "../src/application/escalation-service.ts";
import { machineZone } from "./helpers/time-zone.ts";

const NOW = Date.parse("2026-10-01T12:00:00Z");
const TOKYO_END = Date.parse("2026-10-14T14:59:59.000Z");
const BERLIN_END = Date.parse("2026-10-14T21:59:59.000Z");
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const example = () => {
  const at = doc.indexOf("## An example");
  const open = doc.indexOf("```markdown\n", at);
  const close = doc.indexOf("\n```", open + 12);
  return doc.slice(open + "```markdown\n".length, close + 1);
};

let hub: InProcessHub;
const watch: Watch = { workers: () => [{ id: "%1", name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined };
afterEach(async () => { await hub?.close(); vi.restoreAllMocks(); });

async function file(zone?: string) {
  hub = await startInProcessHub({ now: () => NOW, watch });
  if (zone) hub.store.saveSetting("time_zone", zone);
  const token = hub.agents.issue("manager", "manager").secret;
  const res = await fetch(`${hub.base}/api/agent/decisions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/markdown" },
    body: example(),
  });
  expect(res.status).toBe(201);
  return hub.store.brief("d-1")?.brief.due;
}

describe("a date-only due", () => {
  it.each([
    [undefined, TOKYO_END],
    ["   ", TOKYO_END],
    ["Sample/Unknown", TOKYO_END],
    ["Europe/Berlin", BERLIN_END],
  ])("uses the hub zone for a setting of %s", async (zone, due) => {
    machineZone("Asia/Tokyo");
    expect(await file(zone)).toBe(due);
  });
});
