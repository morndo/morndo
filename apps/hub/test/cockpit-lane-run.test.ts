import { workerId } from "@morndo/domain";
import { expect, it } from "vitest";
import { laneView } from "../src/application/cockpit-views/lane.ts";

const lane = {
  id: workerId("sample-node.0123abcd.1"), name: "sample-lane", location: "sample-repo", node: "sample-node",
  state: "quiet" as const, offline: false, needsYou: false, waitingOn: null, changedAt: 0, title: null, lastMessageAt: null,
};
const at = "2026-02-04T12:05:00.000Z";
const run = { slug: "sample-run", updatedAt: at, size: "small", steps: [], checks: [], review: null, finished: null, waiting: 0 };

it("shows only clear leading check outcomes", () => {
  const cases: { kind: "ok" | "todo" | null; results: string[] }[] = [
    { kind: "ok", results: [
      "pass", "PASSED", "Ok", "green", "clean", "all pass locally", "all green in CI",
      "0 failed", "pass, 2 warnings", "passed, 0 failed", "all checks passed", "  green.",
      "pass, no failures", "ok, 0 broken", "all green, fail=0", "PASS; failed: 0",
      "clean, 0 tests failed", "passed without failures", "  [green]", '  "Passed" ',
    ] },
    { kind: "todo", results: [
      "fail", "fails", "FAILED", "failing", "broken", "not ok", "not green",
      "not passed", "not passing", "does not pass", "did not pass", "  [failed]",
      '  "Broken" on the sample', "  (‘not passing’)", "failed, 0 failed in the other suite",
    ] },
    { kind: null, results: [
      "red as planned", "red for the right reasons", "red on the old commit, green on the new one",
      "fixed with a test that was red before", "passed locally, red in CI",
      "PASS; the run without the line FAILED as expected", "five suites green, fail=0",
      "ready", "round 2", "ok but 1 failed", "clean then failing", "pass, 10 failed",
      "pass, failed: 2", "pass, fail=0.5", "fail=0", "failed: 0", "no failures", "0 broken",
      "sent", "no findings", "",
    ] },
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
