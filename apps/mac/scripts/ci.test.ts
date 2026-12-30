// The Mac app's checks are in CI (A24): the generators' checks and the macOS build and test jobs.
// Run: node --test apps/mac/scripts/ci.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { checkParts, parts } from "./ui-parts.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

void test("CI checks the Swift generators", () => {
  for (const command of [
    "packages/cockpit-api/scripts/generate-swift.ts --check",
    "packages/session-api/scripts/generate-swift.ts --check",
    "node --test apps/mac/scripts/session-generator.test.ts",
    "apps/mac/scripts/tokens.ts --check",
    "apps/mac/scripts/icons.ts --check",
    "node --test apps/mac/scripts/generators.test.ts",
  ]) assert.ok(ci.includes(command), `ci.yml runs ${command}`);
});

const { jobs } = parse(ci);

void test("every Mac UI test class is in exactly one of three parts", () => {
  checkParts(parts);
  const [first, second, third] = parts;
  assert.throws(() => checkParts([first.slice(1), second, third]), /Assign UI test classes/);
  assert.throws(() => checkParts([first, [...second, first[0]], third]), /Duplicate/);
  assert.throws(() => checkParts([first, second, [...third, "MissingExampleTests"]]), /unknown/);
  assert.ok(jobs.ci.steps.some((step) => step.run === "node --test apps/mac/scripts/ci.test.ts"));
});

void test("CI builds once and runs the unit tests before the three UI parts", () => {
  const build = jobs["mac-build"];
  const ui = jobs["mac-ui"];
  assert.equal(build["runs-on"], "macos-26");
  assert.equal(ui["runs-on"], "macos-26");
  assert.equal(ui.needs, "mac-build");
  assert.deepEqual(ui.strategy.matrix, { part: [1, 2, 3] });
  assert.equal(ui.strategy["fail-fast"], false);
  for (const command of ["build-core.sh", "xcodegen", "xcodebuild build-for-testing", "-only-testing:MorndoTests"]) {
    assert.ok(build.steps.some((step) => step.run?.includes(command)), command);
  }
  for (const command of ["automationmodetool", "ui-test.sh", "${{ matrix.part }}"]) {
    assert.ok(ui.steps.some((step) => step.run?.includes(command)), command);
  }
});

void test("mac runs even after skipped or cancelled jobs and requires both successes", () => {
  const gate = jobs.mac;
  assert.deepEqual(gate.needs, ["mac-build", "mac-ui"]);
  assert.equal(gate.if, "${{ always() }}");
  assert.equal(gate.steps.length, 1);
  assert.equal(gate.steps[0].run.trim(),
    '[[ "${{ needs.mac-build.result }}" == success && "${{ needs.mac-ui.result }}" == success ]]');
});
