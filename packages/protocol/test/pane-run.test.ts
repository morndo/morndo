import { expect, it, vi } from "vitest";
import { classifyCheckResult, projectPaneRun, parsePaneRun } from "../src/pane-run.ts";
import { redactKeyMaterial } from "../src/redact.ts";

vi.mock("../src/redact.ts", { spy: true });

const at = "2026-02-04T12:05:00Z";
const base = {
  v: 1, repo: "sample-repo", slug: "sample-run", updatedAt: at, size: "small", lane: null, qa: false, report: null,
  steps: [], checks: [], review: null, finished: null, waiting: 0,
};
const step = { state: "running", name: "Sample build", note: "" };
const check = { kind: "check", text: "Sample check", result: "passed", at };

it("projects and decodes a run with every nullable field null", () => {
  const run = projectPaneRun({ ...base, size: null });
  expect.soft(run).toEqual({ slug: base.slug, updatedAt: at, size: null, steps: [], checks: [], review: null, finished: null, waiting: 0 });
  expect(parsePaneRun({ slug: base.slug, updatedAt: at, size: null, steps: [], checks: [], review: null, finished: null, waiting: 0 })).toEqual(run);
});

it("chooses the latest four checks after removing probes and unclear results", () => {
  const checks = [
    { ...check, text: "Earlier check" },
    { ...check, text: "Sample lint" },
    { ...check, text: "Sample build", result: "green" },
    { ...check, text: "Sample export", result: "failed", kind: "qa" },
    { ...check, text: "Sample tests", result: "0 failed" },
    { ...check, text: "Sample review", result: "round 2" },
    { ...check, text: "Sample probe", kind: "probe" },
    { ...check, text: "Sample send", result: "sent" },
    { ...check, text: "Sample question", result: "" },
  ];
  expect(projectPaneRun({ ...base, checks })?.checks.map(c => c.text)).toEqual([
    "Sample lint", "Sample build", "Sample export", "Sample tests",
  ]);
});

it("bounds redaction work on a nearly 32 KiB summary and hides keys crossing the display cut", () => {
  const key = ["sk", "ant", "a".repeat(32)].join("-");
  const crossingWindow = [["sk", "ant", "b".repeat(618)].join("-"), key].join(" ");
  const planted = `${"x ".repeat(76)}${key} extra`;
  const encoded = JSON.stringify({ ...base, steps: [{ ...step, note: "a-".repeat(15_900) }, { ...step, note: planted }] });
  expect(Buffer.byteLength(encoded)).toBeGreaterThan(32_000);
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(32 * 1024);
  vi.mocked(redactKeyMaterial).mockClear();
  const start = performance.now();
  const projected = projectPaneRun(JSON.parse(encoded));
  const elapsed = performance.now() - start;

  expect.soft(projected?.steps[1]?.note).not.toContain("sk-ant");
  expect.soft(projectPaneRun({ ...base, steps: [{ ...step, note: crossingWindow }] })?.steps[0]?.note).not.toContain("sk-ant");
  expect.soft(elapsed).toBeLessThan(80);
  const largestInput = Math.max(...vi.mocked(redactKeyMaterial).mock.calls.map(([text]) => text.length));
  expect(largestInput).toBeLessThanOrEqual(640);
});

it("limits the number of source rows before validating their contents", () => {
  const steps = Array.from({ length: 400 }, () => step);
  const checks = Array.from({ length: 400 }, () => check);
  expect.soft(projectPaneRun({ ...base, steps })).toBeNull();
  expect(projectPaneRun({ ...base, checks })).toBeNull();
});

it("keeps check outcomes through the display cut and the pane byte limit", () => {
  const checks = [
    { ...check, text: "Sample packaging", result: `pass, ${"x".repeat(145)} failed: 0` },
    { ...check, text: "Sample export", result: `did${" ".repeat(170)}not pass` },
    { ...check, text: "Sample tests", result: `137${" ".repeat(170)}passed, 0 skipped` },
    { ...check, text: "Sample lint", result: `passed locally, ${"sample ".repeat(30)} red in CI` },
    { ...check, text: "Sample build", result: `FAIL, ${"sample ".repeat(30)} as expected` },
    { ...check, text: "Sample size", result: `PASS, ${"sample ".repeat(30)} except size` },
  ];
  const payloads = [[], Array.from({ length: 12 }, () => ({ ...step, note: "界".repeat(160) }))];
  for (const steps of payloads) {
    const run = projectPaneRun({ ...base, checks, steps });
    expect.soft(run?.checks.map(c => classifyCheckResult(c.result))).toEqual(["passed", "failed", "passed"]);
    expect.soft(run?.checks[1]?.result).toMatch(/^failed\b/i);
  }
});

it("handles an intention or qualifier at the end of 640 repeated-word characters in under 3 ms", () => {
  for (const [prefix, suffix] of [["FAIL, ", " as expected"], ["PASS, ", " apart from the docs"]] as const) {
    const middle = "sample ".repeat(100).slice(0, 640 - prefix.length - suffix.length);
    const result = prefix + middle + suffix;
    expect(result.length).toBe(640);
    const start = performance.now();
    const outcome = classifyCheckResult(result);
    const elapsed = performance.now() - start;
    expect.soft(outcome).toBeNull();
    expect.soft(elapsed).toBeLessThan(3);
  }
});

it("selects the newest row for a check before filtering by verdict", () => {
  const checks = [
    { ...check, text: "Tests", result: "pass" },
    { ...check, text: "Lint", result: "pass" },
    { ...check, text: "TESTS", result: "round 2" },
    { ...check, text: " lint ", result: "failed", kind: "qa" },
    { ...check, text: "  lint", result: "pass", kind: "probe" },
  ];
  expect(projectPaneRun({ ...base, checks })?.checks).toEqual([
    { ...check, text: "lint", result: "failed", kind: "qa" },
  ]);
});
