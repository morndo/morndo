// The helper's stop() is the last thing a suite does before it removes its folders. A keeper calls setsid and outlives
// its daemon by design (ADR-0046), so a stop that only ends the daemon leaves the session's CLI and its keeper writing
// into folders the suite is removing: ENOTEMPTY on the macOS runner.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { claudeWrapper, startRealSessiond } from "./daemon.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("the real daemon's test helper", () => {
  let cleanup: (() => void) | null = null;
  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("leaves no session process running once it has stopped the daemon", async () => {
    if (!process.env.MORNDO_SESSIONS_BIN) return;
    // Short on purpose: the keeper's socket has to fit in a Unix socket path.
    const home = realpathSync(mkdtempSync(join("/tmp", "ds-")));
    const started: number[] = [];
    cleanup = () => {
      for (const pid of started) if (alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    };
    const work = join(home, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".claude-accounts", "ada"), { recursive: true });
    const daemon = await startRealSessiond({
      home, dataDir: join(home, "session-data"), logDir: join(home, "fake-log"), claudeBin: claudeWrapper(join(home, "bin")),
    });
    let stopped = false;
    try {
      const created = await daemon.call("session.create", { engine: "claude", cwd: work, account: "ada", title: "notes" }) as {
        session?: { sessionId?: string };
      };
      const sessionId = created.session?.sessionId;
      expect(typeof sessionId, JSON.stringify(created)).toBe("string");
      let pid = 0;
      const by = Date.now() + 15_000;
      while (Date.now() < by && pid === 0) {
        const listed = await daemon.call("session.list", {}) as { sessions?: { sessionId?: string; pid?: number }[] };
        pid = listed.sessions?.find(s => s.sessionId === sessionId)?.pid ?? 0;
        if (pid === 0) await delay(50);
      }
      expect(pid, "the session's CLI started").toBeGreaterThan(1);
      started.push(pid);
      await daemon.stop();
      stopped = true;
      expect(alive(pid), "the session's CLI is still running after the helper stopped the daemon").toBe(false);
    } finally {
      if (!stopped) await daemon.stop().catch(() => undefined);
    }
  });
});
