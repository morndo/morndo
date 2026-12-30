import { workerId } from "@morndo/domain";
import { expect, it } from "vitest";
import { laneView } from "../src/application/cockpit-views/lane.ts";

const lane = {
  id: workerId("sample-node.0123abcd.1"), name: "sample-lane", location: "sample-repo", node: "sample-node",
  state: "quiet" as const, offline: false, needsYou: false, waitingOn: null, changedAt: 0, title: null, lastMessageAt: null,
};
const at = "2026-02-04T12:05:00.000Z";
const run = { slug: "sample-run", updatedAt: at, size: "small", steps: [], checks: [], review: null, finished: null, waiting: 0 };

it("gives a check a tick and time only for a clear pass", () => {
  const cases: { kind: "ok" | "todo" | null; results: string[] }[] = [
    { kind: "ok", results: ["pass", "PASSED", "Ok", "green", "clean", "all pass locally", "all green in CI",
      "0 failed", "pass, 2 warnings", "passed, 0 failed", "all checks passed", "  green."] },
    { kind: "todo", results: ["fail", "FAILED", "failing", "red", "broken", "not ok", "not green", "does not pass",
      "passed locally, red in CI", "ok but 1 failed", "clean then failing", "pass, 10 failed"] },
    { kind: null, results: ["round 2", "sent", "ready", "no findings", "", "sample pending", "queued", "awaiting review",
      "running", "skipped"] },
  ];
  for (const { kind, results } of cases) for (const result of results) {
    const check = { kind: "check" as const, text: "Sample check", result, at };
    const view = laneView(lane, "Sample Owner", null, { topicId: null, manager: false, run: { ...run, checks: [check] } });
    const steps = kind === null ? [] : [{
      kind, who: result, doneAt: kind === "ok" ? at : null,
      text: kind === "ok" ? "Checked: Sample check" : "Check failed: Sample check",
    }];
    expect.soft(view.steps, JSON.stringify(result)).toEqual(steps);
  }
});

it("keeps a real lane wait and adds question counts even without a running step", () => {
  const asking = { ...lane, needsYou: true };
  const existing = laneView(asking, "Sample Owner");
  const view = laneView(asking, "Sample Owner", null, { topicId: null, manager: false, run: { ...run, waiting: 1 } });
  expect(view).toMatchObject({
    state: existing.state, stateWord: existing.stateWord, waitsFor: existing.waitsFor,
    standing: { headline: "", detail: "1 question open." },
  });
});
