import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./version.sh", import.meta.url));

void test("the Mac build number rises across a double-digit minor version", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "mac-version-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifest = join(directory, "package.json");

  function settings(version: string) {
    writeFileSync(manifest, JSON.stringify({ version }));
    return execFileSync("sh", [script, manifest], { encoding: "utf8" });
  }

  assert.equal(settings("0.9.9"), "MARKETING_VERSION = 0.9.9\nCURRENT_PROJECT_VERSION = 9009\n");
  assert.equal(settings("0.10.0"), "MARKETING_VERSION = 0.10.0\nCURRENT_PROJECT_VERSION = 10000\n");
  assert.equal(settings("2.8.4"), "MARKETING_VERSION = 2.8.4\nCURRENT_PROJECT_VERSION = 2008004\n");
});
