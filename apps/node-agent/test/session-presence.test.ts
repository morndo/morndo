// The socket file that is there and refusing is a short retry. A missing socket is the long backoff.
// The /tmp fallback is dialed only when that directory is this user's and mode 0700.
import { chmodSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retryDelayMs, runtimeDirPrivate } from "../src/sessions/daemon.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "presence-"));
  dirs.push(dir);
  return dir;
}

describe("how soon the next dial is", () => {
  it("waits 200 ms only while the socket file is there", () => {
    expect(retryDelayMs(true, 4, 0).wait).toBe(200);
    expect(retryDelayMs(true, 4, 0).fails).toBe(4);
  });

  it("waits between 1 s and 30 s when the socket file is absent", () => {
    const first = retryDelayMs(false, 0, 0);
    expect(first.wait).toBe(1000);
    expect(first.fails).toBe(1);
    const later = retryDelayMs(false, 5, 0);
    expect(later.wait).toBeGreaterThanOrEqual(1000);
    const top = retryDelayMs(false, 8, 0.999);
    expect(top.wait).toBeGreaterThan(1000);
    expect(top.wait).toBeLessThanOrEqual(30_000);
  });
});

describe("the fallback socket directory", () => {
  it("is dialed only when it is this user's and mode 0700", () => {
    const dir = scratch();
    chmodSync(dir, 0o755);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(runtimeDirPrivate(dir)).toBe(false);
    chmodSync(dir, 0o700);
    expect(runtimeDirPrivate(dir)).toBe(true);
    const link = join(scratch(), "link");
    symlinkSync(dir, link);
    expect(runtimeDirPrivate(link)).toBe(false);
    expect(runtimeDirPrivate(join(dir, "missing"))).toBe(false);
  });
});
