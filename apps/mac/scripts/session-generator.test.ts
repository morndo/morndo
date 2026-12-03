// Run: node --test apps/mac/scripts/session-generator.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../packages/session-api/scripts/generate-swift.ts", import.meta.url));
const committed = fileURLToPath(new URL("../Morndo/Generated/SessionAPI.swift", import.meta.url));

function run(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

void test("the committed session Swift types pass --check", () => {
  const result = run("--check");
  assert.equal(result.status, 0, result.stderr);
});

void test("the session Swift generator preserves newer engine readiness values", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-readiness-"));
  try {
    const output = join(dir, "Types.swift");
    const generation = run("--out", output);
    assert.equal(generation.status, 0, generation.stderr);
    const readiness = readFileSync(output, "utf8").match(/    enum EngineReadiness: [^\n]+\n([\s\S]*?)\n    }/)?.[1] ?? "";
    assert.match(readiness, /case unknown\(String\)/);
    assert.match(readiness, /case "ok": self = \.ok/);
    assert.match(readiness, /case "missing": self = \.missing/);
    assert.match(readiness, /default: self = \.unknown\(tag\)/);
    assert.match(readiness, /case \.unknown\(let tag\): try container\.encode\(tag\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the session Swift generator detects a stale file without overwriting it", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-swift-"));
  try {
    const output = join(dir, "Types.swift");
    const generation = run("--out", output);
    assert.equal(generation.status, 0, generation.stderr);
    const fresh = readFileSync(output, "utf8");
    assert.equal(fresh, readFileSync(committed, "utf8"));
    const check = run("--check", "--out", output);
    assert.equal(check.status, 0, check.stderr);

    const stale = fresh + "// hand edit\n";
    writeFileSync(output, stale);
    const result = run("--check", "--out", output);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /out of date/);
    assert.equal(readFileSync(output, "utf8"), stale);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
