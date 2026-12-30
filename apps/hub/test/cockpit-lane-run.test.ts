import { workerId } from "@morndo/domain";
import type { PaneRun } from "@morndo/protocol";
import { expect, it } from "vitest";
import { laneView } from "../src/application/cockpit-views/lane.ts";

const lane = {
  id: workerId("sample-node.0123abcd.1"), name: "sample-lane", location: "sample-repo", node: "sample-node",
  state: "quiet" as const, offline: false, needsYou: false, waitingOn: null, changedAt: 0, title: null, lastMessageAt: null,
};
const at = "2026-02-04T12:05:00.000Z";
const run: PaneRun = { slug: "sample-run", updatedAt: at, size: "small", steps: [], checks: [], review: null, finished: null, waiting: 0 };

it("shows only clear leading check outcomes", () => {
  const cases: { kind: "ok" | "todo" | null; results: string[] }[] = [
    { kind: "ok", results: [
      "pass", "PASSED", "Ok", "green", "clean", "all pass locally", "all green in CI",
      "0 failed", "pass, 2 warnings", "passed, 0 failed", "all checks passed", "  green.",
      "pass, no failures", "ok, 0 broken", "all green, fail=0", "PASS; failed: 0",
      "clean, 0 tests failed", "passed without failures", "  [green]", '  "Passed" ',
      "PASS; way back only tried on a made-up cluster", "ok, 24 tests", "passed: later orders after 14 min",
    ] },
    { kind: "todo", results: [
      "fail", "fails", "FAILED", "failing", "broken", "not ok", "not green",
      "not passed", "not passing", "does not pass", "did not pass", "  [failed]",
      '  "Broken" on the sample', "  (‘not passing’)", "failed, 0 failed in the other suite",
      "FAIL (test bug)", "FAIL, median 43.9 s", "failed: it sticks at the top", "fail, cause unknown",
      "NOT passed (register-side)", "fail: refusals", "FAIL: expected 3, got 4", "failed: expected true",
    ] },
    { kind: null, results: [
      "red as planned", "red for the right reasons", "red on the old commit, green on the new one",
      "fixed with a test that was red before", "passed locally, red in CI",
      "PASS; the run without the line FAILED as expected", "five suites green, fail=0",
      "ready", "round 2", "ok but 1 failed", "clean then failing", "pass, 10 failed",
      "pass, failed: 2", "pass, fail=0.5", "fail=0", "failed: 0", "no failures", "0 broken",
      "sent", "no findings", "",
      "FAIL as expected", "fails as expected", "fails for the stated reasons", "fails for the right reason",
      "fail -> pass", "FAIL → PASS", "fails on base, passes on head", "fails on the base as expected",
      "failed before the fix, green now", "failed as planned", "fail-closed check passes",
      "pass except size", "pass, except the 4 checks that wait", "green but type check pending",
      "PASS, 2 still pending", "pass apart from the docs",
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

function viewWithRun(fields: Partial<PaneRun>) {
  return laneView(lane, "Sample Owner", null, { topicId: null, manager: false, run: { ...run, ...fields } });
}

it("counts completed steps in the headline when no step is running", () => {
  const states = ["done", "todo", "failed", "done", "todo"] as const;
  const steps = states.map((state, index) => ({ state, name: `Sample step ${index + 1}`, note: "" }));
  expect.soft(viewWithRun({ steps }).standing.headline).toBe("2 of 5 steps done");
  expect(viewWithRun({ steps: [] }).standing.headline).toBe("");
});

it("ends a running note with a full stop when the open-question sentence follows", () => {
  for (const ending of ["", ".", "!", "?", "…"]) {
    const note = `The sample was moved${ending}`;
    const steps = [{ state: "running" as const, name: "Sample step", note }];
    expect.soft(viewWithRun({ steps, waiting: 1 }).standing.detail).toBe(`The sample was moved${ending || "."} 1 question open.`);
    expect.soft(viewWithRun({ steps }).standing.detail).toBe(note);
  }
});

it("ends the finish text with a full stop when the review sentence follows", () => {
  const head = "abcdef1234567890abcdef1234567890abcdef12";
  const review = { head, at, p0: 0, p1: 0, p2: 0, p3: 0, rounds: 1 };
  for (const ending of ["", ".", "!", "?", "…"]) {
    const finished = { head, at, text: `The sample is on and dry${ending}` };
    expect.soft(viewWithRun({ finished, review }).doneNote).toBe(`Done. The sample is on and dry${ending || "."} Reviewed at abcdef1.`);
    expect.soft(viewWithRun({ finished }).doneNote).toBe(`Done. ${finished.text}`);
  }
});
