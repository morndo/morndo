// The sessions CI job names the binaries with a relative path. The link the agent treats as installed has to
// point at that binary, not at a path under the account home.
import { existsSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installSessiondLink } from "../../../test/node-sessions/daemon.ts";

const made: string[] = [];
const saved = process.env.MORNDO_SESSIONS_BIN;
afterEach(() => {
  if (saved === undefined) delete process.env.MORNDO_SESSIONS_BIN;
  else process.env.MORNDO_SESSIONS_BIN = saved;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the session daemon link", () => {
  it("points at the binaries even when the bin path is relative", () => {
    const bin = mkdtempSync(join(tmpdir(), "rv-bin-"));
    const home = mkdtempSync(join(tmpdir(), "rv-home-"));
    made.push(bin, home);
    writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "morndo-keeper"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.MORNDO_SESSIONS_BIN = relative(process.cwd(), bin);
    expect(isAbsolute(process.env.MORNDO_SESSIONS_BIN)).toBe(false);
    installSessiondLink(home);
    const target = readlinkSync(join(home, ".local", "bin", "morndo-sessiond"));
    expect(isAbsolute(target)).toBe(true);
    expect(existsSync(target)).toBe(true);
  });
});
