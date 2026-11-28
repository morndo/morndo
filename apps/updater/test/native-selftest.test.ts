// S13: the updater's self-test runs every native executable in a staged Version's bin/ with --version,
// and requires the Version's own version, before the swap. The launcher's own check stays as it is.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TreeFile } from "../../../scripts/release/archive.ts";
import { DirsInstaller, type Run } from "../src/adapters/installer-dirs.ts";
import { buildRelease } from "./helpers/tar-fixtures.ts";
import { wipe } from "./helpers/fakes.ts";

const VERSION = "0.2.0";

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { wipe(scratch); });

const TREE = (): TreeFile[] => [
  { path: "README.md", mode: "0444", bytes: Buffer.from("morndo 0.2.0\n") },
  { path: "app/run.sh", mode: "0555", bytes: Buffer.from("#!/bin/sh\necho 0.2.0\n") },
  { path: "bin/morndo", mode: "0555", link: "../app/run.sh" },
  // A native executable: not a script. The stand-in run below answers for it.
  { path: "bin/morndo-sessiond", mode: "0555", bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]) },
  { path: "units", mode: "0555", directory: true },
];

describe("the self-test of a staged Version (S13)", () => {
  it("fails when a native executable prints a version other than the Version's own", async () => {
    const built = buildRelease(TREE());
    const archive = join(scratch, "native.tar.gz");
    writeFileSync(archive, built.gz);
    const seen: string[] = [];
    const run: Run = async (cmd) => {
      seen.push(cmd);
      const name = cmd.split(sep).pop();
      if (name === "morndo-sessiond") return { code: 0, stdout: "9.9.9\n" };
      return { code: 0, stdout: `${VERSION}\n` };
    };
    const installer = new DirsInstaller({ releases: join(scratch, "releases"), run });
    expect(await installer.unpack(archive, VERSION, { filesSha256: built.filesSha256, maxBytes: 1 << 20 })).toEqual({ ok: true });
    const tested = await installer.selftest(VERSION);
    expect(tested.ok, "a native executable that prints another version must fail the self-test").toBe(false);
    if (!tested.ok) expect(tested.reason).toMatch(/morndo-sessiond/);
    expect(seen.some(cmd => cmd.endsWith(`${sep}morndo-sessiond`) || cmd.endsWith("/morndo-sessiond"))).toBe(true);
  });

  it("accepts a native executable that prints its name and then the Version", async () => {
    const built = buildRelease(TREE());
    const archive = join(scratch, "named.tar.gz");
    writeFileSync(archive, built.gz);
    const run: Run = async (cmd) => {
      const name = cmd.split(sep).pop();
      if (name === "morndo-sessiond") return { code: 0, stdout: `morndo-sessiond ${VERSION}\n` };
      return { code: 0, stdout: `${VERSION}\n` };
    };
    const installer = new DirsInstaller({ releases: join(scratch, "releases-named"), run });
    expect(await installer.unpack(archive, VERSION, { filesSha256: built.filesSha256, maxBytes: 1 << 20 })).toEqual({ ok: true });
    expect(await installer.selftest(VERSION)).toEqual({ ok: true });
  });
});
