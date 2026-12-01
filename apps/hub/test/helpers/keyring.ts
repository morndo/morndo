// A record keyring (ADR-0047) in a temporary folder of its own, made as the hub's first start makes it. A test that starts
// the hub or a console command as a child process names it in MORNDO_RECORD_KEYS, so no test run opens or makes the real
// ~/.config/morndo/record-keys.json (the keyring refuses that path under a test runner). One per test process.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKeyring } from "../../src/adapters/record-keys.ts";

let file: string | undefined;
export function testKeyring(): string {
  if (file === undefined) {
    const folder = mkdtempSync(join(tmpdir(), "morndo-test-keys-"));
    file = join(folder, "record-keys.json");
    openKeyring({ path: file });
    process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
  }
  return file;
}
