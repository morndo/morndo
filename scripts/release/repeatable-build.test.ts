// Ship slice S3: the same commit built twice gives the same bytes. Two clean checkouts of HEAD in folders of different
// names and lengths, each built with scripts/release/build-native.sh (the release's own recipe) and its own target
// folder, must produce executables with the same SHA-256. Different paths are the point: without the path remapping
// the build leaves the workspace and cargo home paths in the binary, and the hashes differ.
//
// It is two full release builds (minutes each), so it runs only when asked:
//   MORNDO_REPEATABLE_BUILD=1 npx vitest run --project=units scripts/release/repeatable-build.test.ts
// The coordinator runs it on pcdev (Linux, 16 cores) in a scratch folder it removes. It needs the repository's HEAD
// committed (it archives HEAD, not the working tree).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const NAMES = ["morndo-sessiond", "morndo-keeper", "morndo-session"] as const;
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const checkout = (parent: string, name: string): string => {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  const archive = spawnSync("git", ["archive", "HEAD", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "crates", "scripts/release"], { cwd: join(import.meta.dirname, "../.."), maxBuffer: 1 << 28 });
  if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr.toString()}`);
  const untar = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout });
  if (untar.status !== 0) throw new Error("tar -x failed");
  return dir;
};

const buildIn = (dir: string): Record<string, string> => {
  const out = join(dir, "..", `${dir.split("/").at(-1)}-native`);
  const run = spawnSync("sh", ["scripts/release/build-native.sh", out], {
    cwd: dir, encoding: "utf8", maxBuffer: 1 << 28,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", VERSION: "9.9.9", SOURCE_DATE_EPOCH: "1700000000", ...(process.env.CARGO_HOME ? { CARGO_HOME: process.env.CARGO_HOME } : {}) },
  });
  expect(run.status, run.stderr.slice(-2000)).toBe(0);
  return Object.fromEntries(NAMES.map(name => [name, createHash("sha256").update(readFileSync(join(out, name))).digest("hex")]));
};

describe("repeatable native builds (S3)", () => {
  it.runIf(process.env.MORNDO_REPEATABLE_BUILD === "1")("two builds of one commit in different folders hash the same", () => {
    expect(existsSync(join(import.meta.dirname, "build-native.sh")), "scripts/release/build-native.sh exists").toBe(true);
    const parent = mkdtempSync(join(tmpdir(), "morndo-repeat-"));
    made.push(parent);
    const first = buildIn(checkout(parent, "a"));
    const second = buildIn(checkout(parent, "second-checkout-with-a-longer-name"));
    expect(second).toEqual(first);
  }, 40 * 60_000);
});
