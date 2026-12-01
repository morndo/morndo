// The stand-in session is refused the account home. The real CLI's cleanup removes only what it wrote
// for the drill's own working directories, and only after that process has ended.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stopAll, tempDir } from "../fleet-harness.ts";
import { startRealSessiond } from "./daemon.ts";
import { removeAccountCliWrites } from "./manager-switch-live.ts";

const encode = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-");

describe("the account home", () => {
  afterEach(stopAll);

  it("refuses a stand-in session there", async () => {
    const dir = tempDir("morndo-bin-");
    const bin = join(dir, "claude");
    writeFileSync(bin, "#!/bin/sh\nexec node fake-claude.mjs \"$@\"\n");
    await expect(startRealSessiond({
      home: userInfo().homedir, dataDir: join(dir, "data"), logDir: join(dir, "log"), claudeBin: bin,
    })).rejects.toThrow(/Claude home/);
  });

  it("removes the transcript folder and the ended session of its own cwd, and nothing else", async () => {
    const account = tempDir("morndo-account-");
    const cwd = tempDir("morndo-lane-");
    const other = tempDir("morndo-other-");
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const dead = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", () => resolve(child.pid ?? 0));
    });
    expect(dead).toBeGreaterThan(1);
    const project = join(account, ".claude", "projects", encode(cwd));
    const keptProject = join(account, ".claude", "projects", encode(other));
    mkdirSync(project, { recursive: true });
    mkdirSync(keptProject, { recursive: true });
    writeFileSync(join(project, "transcript.jsonl"), "{}\n");
    writeFileSync(join(keptProject, "keep.txt"), "keep\n");
    const sessions = join(account, ".claude", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "ended.json"), JSON.stringify({ cwd, pid: dead }));
    writeFileSync(join(sessions, "running.json"), JSON.stringify({ cwd, pid: process.pid }));
    writeFileSync(join(sessions, "other.json"), JSON.stringify({ cwd: other, pid: dead }));
    writeFileSync(join(sessions, "note.txt"), "keep\n");
    removeAccountCliWrites(account, [cwd]);
    expect(existsSync(project)).toBe(false);
    expect(existsSync(join(keptProject, "keep.txt"))).toBe(true);
    expect(existsSync(join(sessions, "ended.json"))).toBe(false);
    expect(existsSync(join(sessions, "running.json"))).toBe(true);
    expect(existsSync(join(sessions, "other.json"))).toBe(true);
    expect(existsSync(join(sessions, "note.txt"))).toBe(true);
    expect(existsSync(cwd)).toBe(true);
  });

  it("removes the key beside an ended session, and both spellings of a temp folder", async () => {
    const account = tempDir("morndo-account-");
    const cwd = "/var/folders/qa-lane/work";
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const dead = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", () => resolve(child.pid ?? 0));
    });
    expect(dead).toBeGreaterThan(1);
    const encode = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-");
    const given = join(account, ".claude", "projects", encode(cwd));
    const other = join(account, ".claude", "projects", encode(`/private${cwd}`));
    const kept = join(account, ".claude", "projects", encode("/work/other"));
    mkdirSync(given, { recursive: true });
    mkdirSync(other, { recursive: true });
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(given, "transcript.jsonl"), "{}\n");
    writeFileSync(join(other, "transcript.jsonl"), "{}\n");
    writeFileSync(join(kept, "keep.txt"), "keep\n");
    const sessions = join(account, ".claude", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "ended.json"), JSON.stringify({ cwd, pid: dead }));
    writeFileSync(join(sessions, `${dead}.cafe.key`), "key\n");
    writeFileSync(join(sessions, `${process.pid}.cafe.key`), "live\n");
    removeAccountCliWrites(account, [cwd]);
    expect(existsSync(given)).toBe(false);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(join(kept, "keep.txt"))).toBe(true);
    expect(existsSync(join(sessions, "ended.json"))).toBe(false);
    expect(existsSync(join(sessions, `${dead}.cafe.key`))).toBe(false);
    expect(existsSync(join(sessions, `${process.pid}.cafe.key`))).toBe(true);
  });
});