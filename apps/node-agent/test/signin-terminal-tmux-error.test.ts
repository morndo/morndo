import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import { tmuxTerminal, type SignInTerminal } from "../src/signin/terminal.ts";

const FAKE = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const SOCKET = `signin-tmux-err-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const LINK_SCREEN = "Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=fake&uuid=x&mode=login\n";
const SERVER_EXITED = "server exited unexpectedly\n";
const tmuxError = (stderr: string) => Object.assign(new Error("tmux failed"), { code: 1, killed: false, signal: null, stderr });

describe("sign-in tmux exit errors", () => {
  afterAll(() => {
    try { execFileSync("tmux", ["-L", SOCKET, "kill-server"], { stdio: "ignore" }); } catch { /* none */ }
  });

  it("does not treat a tmux server error as a dead pane while waiting for a link", async () => {
    const home = mkdtempSync(join(tmpdir(), "signin-tmux-err-home-"));
    let calls = 0;
    const terminal: SignInTerminal = {
      open: async () => {},
      screen: async () => LINK_SCREEN,
      type: async () => {},
      enter: async () => {},
      close: async () => {},
      exit: async () => {
        calls++;
        if (calls === 1) {
          throw tmuxError(SERVER_EXITED);
        }
        return { dead: false, status: null };
      },
    };
    const runner = new SignInRunner({
      terminal,
      homes: new AccountHomes({ home, bins: { claude: FAKE, cursor: FAKE }, claudePool: null }),
      bins: { claude: FAKE, cursor: FAKE },
      now: () => Date.now(),
    });
    const started = await runner.start({ id: "si-tmux-err", runtime: "cursor", account: "main", create: false });
    expect(started.ok).toBe(true);
    expect(calls).toBeGreaterThan(1);
  });

  it("retries opening a sign-in when the tmux server exits during the request", async () => {
    const calls: (readonly string[])[] = [];
    const terminal = tmuxTerminal(SOCKET, async (_file, args) => {
      calls.push(args);
      if (calls.length === 1) throw tmuxError(SERVER_EXITED);
      return { stdout: "", stderr: "" };
    });

    await terminal.open("si-retry", ["cat"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("new-session");
    expect(calls[1]).toEqual(calls[0]);
  });

  it.each([
    ["duplicate session: si-retry\n", 1],
    [SERVER_EXITED, 2],
  ])("returns a persistent tmux error %j after %i open attempts", async (stderr, attempts) => {
    const error = tmuxError(stderr);
    let calls = 0;
    const terminal = tmuxTerminal(SOCKET, async () => { calls++; throw error; });

    await expect(terminal.open("si-retry", ["cat"])).rejects.toBe(error);
    expect(calls).toBe(attempts);
  });

  it("rejects a paste when tmux closes the input pipe", async () => {
    const closed = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    const spawnWithClosedInput = (() => {
      const child = spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.destroy(closed);
      return child;
    }) as unknown as typeof spawn;            // a test double for one call shape of the overloaded spawn
    const terminal = tmuxTerminal(SOCKET, async () => { throw new Error("unexpected paste"); }, spawnWithClosedInput);

    await expect(terminal.type("si-retry", "fixture-code")).rejects.toBe(closed);
  });
});
