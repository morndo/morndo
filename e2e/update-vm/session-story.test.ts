// The session story's own doors (session-story.ts), proven against a real daemon and the scripted agent CLI before the
// throwaway machine ever runs them: a session answers, its events are contiguous from the first number, a daemon killed
// and started again finds the same session on the same CLI process (the keeper held it), the events continue at the next
// number and a message is answered. This is the runtime's existing adoption at work, so it passes today. It needs the
// runtime built (`cargo build -p sessions`): set MORNDO_SESSIONS_BIN to the folder holding morndo-sessiond and
// morndo-keeper, or it is skipped (the vitest unit run does not build Rust).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { seqsContinue } from "./checks.ts";
import { sendAndWatch, sessionFacts, sessionsRpc, sessionsVersion, waitSession } from "./session-story.ts";

const BIN = process.env.MORNDO_SESSIONS_BIN ?? "";
const FAKE = join(import.meta.dirname, "../../scripts/fixtures/fake-claude.mjs");
const children: ChildProcess[] = [];
let root = "";
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

const startDaemon = async (dir: string): Promise<ChildProcess> => {
  const child = spawn(join(BIN, "morndo-sessiond"), [
    "--data-dir", join(dir, "d"), "--run-dir", join(dir, "r"), "--claude-bin", FAKE, "--keeper-bin", join(BIN, "morndo-keeper"),
  ], { stdio: "ignore", env: { ...process.env, MORNDO_SESSIOND_SOCKET: join(dir, "r/sessiond.sock"), FAKE_CLAUDE_LOG: join(dir, "fake") } });
  children.push(child);
  for (let tries = 0; tries < 100 && !existsSync(join(dir, "r/sessiond.sock")); tries += 1) await new Promise(r => setTimeout(r, 50));
  return child;
};

describe.skipIf(BIN === "")("the session story's doors against a real daemon", () => {
  it("answers, continues its events across a daemon's death, and stops clean", async () => {
    root = mkdtempSync("/tmp/mss-");
    mkdirSync(join(root, "work"), { recursive: true });
    const socket = join(root, "r/sessiond.sock");
    const first = await startDaemon(root);
    expect(await sessionsVersion(socket)).toMatch(/^\d+\.\d+\.\d+/);
    const created = await sessionsRpc(socket, "session.create", { engine: "claude", cwd: join(root, "work") });
    const sid = (created.answer?.result?.session as { sessionId?: string } | undefined)?.sessionId;
    expect(sid, JSON.stringify(created.answer)).toBeTruthy();
    const hello = await sendAndWatch(socket, sid!, "hello", 1);
    expect(hello.answered).toBe(true);
    expect(seqsContinue(0, hello.seqs)).toMatchObject({ ok: true });
    const before = await sessionFacts(socket, sid!);
    expect(before).toMatchObject({ state: "idle" });
    expect(before!.pid).toBeGreaterThan(0);

    first.kill("SIGKILL");                                           // the daemon dies; the keeper and the CLI go on
    await new Promise(r => setTimeout(r, 500));
    await startDaemon(root);
    const adopted = await waitSession(socket, sid!, "idle", 20_000);
    expect(adopted?.pid).toBe(before!.pid);
    expect(adopted!.lastSeq).toBeGreaterThanOrEqual(before!.lastSeq);
    const after = await sendAndWatch(socket, sid!, "after", adopted!.lastSeq + 1);
    expect(after.answered).toBe(true);
    expect(seqsContinue(adopted!.lastSeq, after.seqs)).toMatchObject({ ok: true });

    await sessionsRpc(socket, "session.stop", { sessionId: sid });
    expect(await waitSession(socket, sid!, "exited", 20_000)).not.toBeNull();
    await sessionsRpc(socket, "session.remove", { sessionId: sid });
  }, 120_000);
});
