// A record keyring (ADR-0047) in a temporary folder of its own, made as the hub's first start makes it. A test that starts
// the hub or a console command as a child process names it in MORNDO_RECORD_KEYS, so no test run opens or makes the real
// ~/.config/morndo/record-keys.json (the keyring refuses that path under a test runner). One per test file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { openKeyring } from "../../src/adapters/record-keys.ts";

let folder: string | undefined;
let file: string | undefined;
// Removed after the file's last test. A test worker can end without its process's exit event, so a folder left to that
// event outlives the run, and the run's scratch check (test/run-scratch.ts) names it.
afterAll(() => {
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
  file = undefined;
});

export function testKeyring(): string {
  if (file === undefined) {
    folder = mkdtempSync(join(tmpdir(), "morndo-test-keys-"));
    file = join(folder, "record-keys.json");
    openKeyring({ path: file });
  }
  return file;
}
