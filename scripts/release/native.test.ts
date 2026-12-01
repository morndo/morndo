// Ship slice S2: the release stages the session runtime's native executables into bin/ (`stage --native <dir>`), at
// 0555, listed in files.json with the digest of their bytes, and the pack carries them byte for byte. Fixtures only:
// made-up bytes that are not valid UTF-8 (a text round trip would change them), made-up version and commit.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileListSchema } from "@morndo/protocol";
import { packTree } from "./archive.ts";
import { stageRelease, stagedTreeFiles } from "./stage.ts";

const COMMIT = "cd".repeat(20);
const NAMES = ["morndo-sessiond", "morndo-keeper", "morndo-session"] as const;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-native-"));
  scratch.push(dir);
  return dir;
};

// Bytes no text decoding keeps: an ELF-looking header, NULs, 0xff and a lone continuation byte.
const binary = (name: string): Buffer =>
  Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00, 0xff, 0xfe, 0x80]), Buffer.from(`made-up ${name}`), Buffer.from([0x00, 0x0a, 0x00])]);

// A repository with one CLI package (a Node launcher named `morndo`), and a Node dir, as the other stage tests build.
const fixtureRepo = (): { repo: string; nodeDir: string } => {
  const repo = temp();
  const nodeDir = temp();
  mkdirSync(join(repo, "apps/hub/src"), { recursive: true });
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"morndo","version":"0.1.0"}\n');
  writeFileSync(join(repo, "package-lock.json"), '{"name":"morndo","lockfileVersion":3,"packages":{}}\n');
  writeFileSync(join(repo, "LICENSE.md"), "AGPL\n");
  writeFileSync(join(repo, "apps/hub/src/main.ts"), "export {}\n");
  writeFileSync(join(repo, "apps/hub/package.json"), '{"name":"@morndo/hub","bin":{"morndo":"./src/main.ts"}}\n');
  writeFileSync(join(nodeDir, "bin/node"), "#!/bin/sh\n", { mode: 0o755 });
  return { repo, nodeDir };
};

// The directory `--native` names: the three executables, as `cargo build` leaves them (executable, any mode bits
// beyond that), plus what a target directory also holds: a dependency file and a folder, which are not executables.
const nativeDir = (): string => {
  const dir = temp();
  for (const name of NAMES) {
    writeFileSync(join(dir, name), binary(name));
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, "morndo-sessiond.d"), "morndo-sessiond: src/bin/morndo-sessiond.rs\n");
  mkdirSync(join(dir, "deps"));
  writeFileSync(join(dir, "deps", "libsessions.rlib"), binary("rlib"));
  return dir;
};

const stage = (native?: string): { repo: string; dest: string } => {
  const { repo, nodeDir } = fixtureRepo();
  const dest = join(temp(), "out");
  stageRelease({ repo, nodeDir, dest, version: "0.4.0", commit: COMMIT, ...(native === undefined ? {} : { native }) });
  return { repo, dest };
};

const listed = (dest: string) => FileListSchema.parse(JSON.parse(readFileSync(join(dest, "files.json"), "utf8")));

describe("stage --native (S2)", () => {
  it("puts every listed executable into bin/ at 0555, byte for byte, beside the Node launchers", () => {
    const native = nativeDir();
    const { dest } = stage(native);
    for (const name of NAMES) {
      expect(readFileSync(join(dest, "bin", name)).equals(binary(name)), name).toBe(true);
      expect(statSync(join(dest, "bin", name)).mode & 0o777, `${name}'s mode on disk`).toBe(0o555);
    }
    expect(readFileSync(join(dest, "bin/morndo"), "utf8")).toContain("exec ");      // the launcher is still there
  });

  it("lists them in files.json with the digest of their bytes and mode 0555", () => {
    const { dest } = stage(nativeDir());
    for (const name of NAMES) {
      expect(listed(dest), name).toContainEqual({ path: `bin/${name}`, mode: "0555", sha256: sha256(binary(name)) });
    }
  });

  it("leaves out what is not an executable: a dependency file, a folder", () => {
    const { dest } = stage(nativeDir());
    const paths = listed(dest).map(e => e.path);
    expect(paths).not.toContain("bin/morndo-sessiond.d");
    expect(paths.some(p => p.includes("deps") || p.endsWith(".rlib"))).toBe(false);
    expect(existsSync(join(dest, "bin/deps"))).toBe(false);
  });

  it("without --native nothing native is staged, as before", () => {
    const { dest } = stage();
    expect(listed(dest).map(e => e.path).filter(p => p.startsWith("bin/"))).toEqual(["bin/morndo"]);
  });

  it("refuses a native executable named like a launcher, and an empty native directory", () => {
    const clash = temp();
    writeFileSync(join(clash, "morndo"), binary("morndo"));
    chmodSync(join(clash, "morndo"), 0o755);
    expect(() => stage(clash)).toThrow(/morndo/);
    const empty = temp();
    writeFileSync(join(empty, "notes.txt"), "not executable\n");
    expect(() => stage(empty)).toThrow(/native|executable/i);
    expect(() => stage(join(temp(), "missing"))).toThrow();
  });

  it("refuses a symbolic link in the native directory: what ships is the file the build made", () => {
    const dir = nativeDir();
    const outside = join(temp(), "elsewhere");
    writeFileSync(outside, binary("outside"));
    chmodSync(outside, 0o755);
    symlinkSync(outside, join(dir, "morndo-extra"));
    expect(() => stage(dir)).toThrow(/link|symlink/i);
  });

  it("stages the same tree twice into archives with the same bytes", () => {
    const native = nativeDir();
    const first = stage(native);
    const second = stage(native);
    expect(readFileSync(join(first.dest, "files.json"), "utf8")).toBe(readFileSync(join(second.dest, "files.json"), "utf8"));
  });
});

describe("the pack keeps the native executables (S2)", () => {
  it("carries each one byte for byte at mode 0555, and the archive lists them", () => {
    const { dest } = stage(nativeDir());
    const archive = join(temp(), "native.tar.gz");
    writeFileSync(archive, packTree(stagedTreeFiles(dest), 1_700_000_000));
    for (const name of NAMES) {
      const body = spawnSync("tar", ["-xOzf", archive, `bin/${name}`]);
      expect(body.status, name).toBe(0);
      expect(Buffer.from(body.stdout).equals(binary(name)), `${name} came out of the archive unchanged`).toBe(true);
    }
    const long = spawnSync("tar", ["-tvzf", archive], { encoding: "utf8" });
    for (const name of NAMES) expect(long.stdout).toMatch(new RegExp(`-r-xr-xr-x.* bin/${name}$`, "m"));
  });
});

describe("main.ts stage --native (S2)", () => {
  it("takes the directory on the command line", () => {
    const { repo, nodeDir } = fixtureRepo();
    const native = nativeDir();
    const dest = join(temp(), "out");
    const run = spawnSync(process.execPath, [
      join(import.meta.dirname, "main.ts"), "stage", "--repo", repo, "--node", nodeDir, "--dest", dest,
      "--version", "0.4.0", "--commit", COMMIT, "--native", native,
    ], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    for (const name of NAMES) expect(readFileSync(join(dest, "bin", name)).equals(binary(name)), name).toBe(true);
  });
});

// The release legs run these scripts with `sh`, and on macOS that is bash 3.2: a construct dash accepts (an apostrophe
// inside "${VAR:?...}") stops it before the first line runs, so the darwin leg would fail at its build. bash -n reads
// them the way that shell does, on any machine CI runs on.
describe("the release's shell scripts", () => {
  it("every one parses with bash, the sh of the macOS leg", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scripts = readdirSync(here).filter(name => name.endsWith(".sh"));
    expect(scripts).toContain("build-native.sh");
    for (const name of scripts) {
      const parsed = spawnSync("bash", ["-n", join(here, name)], { encoding: "utf8" });
      expect(parsed.status, `${name} does not parse with bash: ${parsed.stderr}`).toBe(0);
    }
  });
});
