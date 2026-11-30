// A pane whose session file lives under another account's config dir is that account's session.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeSessions } from "../src/sessions.ts";

const SID = "c0ffee00-0000-4000-8000-0000000000aa";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("sessions on this node", () => {
  it("reads a live session under an account dir as that account", () => {
    const home = mkdtempSync(join(tmpdir(), "morndo-acct-"));
    dirs.push(home);
    const dir = join(home, ".claude-accounts", "harbor", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({
      sessionId: SID, pid: process.pid, tmux: "main:@0.%7", cwd: "/work/harbor", status: "idle", updatedAt: 1,
    }));
    const info = nodeSessions(home).byPane().get("%7");
    expect(info?.sessionId).toBe(SID);
    expect(info?.account).toBe("harbor");
    expect(info?.cwd).toBe("/work/harbor");
  });

  it("reads the permission mode the session file names", () => {
    const home = mkdtempSync(join(tmpdir(), "morndo-mode-"));
    dirs.push(home);
    const dir = join(home, ".claude", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({
      sessionId: SID, pid: process.pid, tmux: "main:@0.%7", cwd: "/work/harbor", status: "idle",
      permissionMode: "acceptEdits", updatedAt: 1,
    }));
    const info = nodeSessions(home).byPane().get("%7");
    expect((info as { permissionMode?: string } | undefined)?.permissionMode).toBe("acceptEdits");
  });
});
