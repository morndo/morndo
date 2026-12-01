// The hooks live in the clone's one hooks folder, which every worktree of the clone shares. Run from a linked worktree,
// the installer used to point them into that worktree's scripts: once the worktree was removed, the pre-push hook was a
// dangling link, and a push went out without its leak scan. It installs only from the main checkout. A throwaway repo,
// a linked worktree of it, the real installer.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPTS = join(import.meta.dirname, "..");
let dir: string;
let main: string;
let linked: string;

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function install(cwd: string) {
  return spawnSync("sh", ["scripts/install-git-hooks.sh"], { cwd, encoding: "utf8" });
}

function hook(name: string): string {
  return readlinkSync(join(main, ".git", "hooks", name));
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "morndo-hooks-")));
  main = join(dir, "clone");
  linked = join(dir, "linked");
  mkdirSync(join(main, "scripts", "git-hooks"), { recursive: true });
  cpSync(join(SCRIPTS, "install-git-hooks.sh"), join(main, "scripts", "install-git-hooks.sh"));
  for (const name of ["pre-push", "commit-msg"]) writeFileSync(join(main, "scripts", "git-hooks", name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  git(main, "init", "-q", "-b", "main");
  git(main, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", "add", ".");
  git(main, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", "commit", "-q", "-m", "chore: start");
  git(main, "worktree", "add", "-q", "-b", "side", linked);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("install-git-hooks.sh", () => {
  it("links the shared hooks to the main checkout's scripts", () => {
    const run = install(main);
    expect(run.status, run.stderr).toBe(0);
    expect(hook("pre-push")).toBe(join(main, "scripts", "git-hooks", "pre-push"));
    expect(hook("commit-msg")).toBe(join(main, "scripts", "git-hooks", "commit-msg"));
  });

  it("refuses in a linked worktree and leaves the shared hooks where they point", () => {
    expect(install(main).status).toBe(0);
    const run = install(linked);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/main checkout/);
    expect(hook("pre-push")).toBe(join(main, "scripts", "git-hooks", "pre-push"));
    expect(hook("commit-msg")).toBe(join(main, "scripts", "git-hooks", "commit-msg"));
  });
});
