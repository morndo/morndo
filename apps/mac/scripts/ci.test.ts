// The Mac app's checks are in CI (A24): the generators' checks and a `mac` job on macos-26.
// Run: node --test apps/mac/scripts/ci.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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

void test("CI has a mac job that builds the core and the app and runs the unit tests and the UI suite", () => {
  const start = ci.indexOf("\n  mac:");
  assert.ok(start > 0, "a job named mac");
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z0-9-]+:\n/);
  const job = next < 0 ? rest : rest.slice(0, next + 1);
  assert.match(job, /runs-on: macos-26/);
  for (const part of ["build-core.sh", "xcodegen", "xcodebuild build", "-only-testing:MorndoTests", "ui-test.sh", "automationmodetool"]) {
    assert.ok(job.includes(part), `the mac job runs ${part}`);
  }
});
