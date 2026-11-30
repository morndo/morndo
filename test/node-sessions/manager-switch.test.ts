// The manager switch, both ways, against the real daemon. The Claude CLI is MORNDO_CLAUDE_BIN when
// that is set, and the stand-in otherwise. With the stand-in, the queue checks stay as they are and the
// folder-trust keys are rehearsed. With a real CLI, the same drill also keeps a made-up word across both
// directions and accepts a second note while a question is open. The first step is the command.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FleetOpFailed } from "@morndo/fleet-client";
import {
  AGENT_MAIN, FAKE_CLAUDE, cleanEnv, joinAgent, shellLane, startFleet, stopAll, tempDir, tmuxServer, until,
  type Agent, type Fleet, type TmuxServer,
} from "../fleet-harness.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, nextSessionEvent, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";
import { resumed, runsOf } from "./manager-office.ts";
import {
  ASK_TOOL, ASK_WORD, WAITING_NOTE, WORD, askedQuestion, askPaneForWord, bothHandled,
  claudeConfigDir, openRealWindow, openStandInWindow, replyText, sessionReady, watchSession, type SessionWatch,
} from "./manager-switch-live.ts";

const NODE = "pc";
const CLAUDE_BIN = process.env.MORNDO_CLAUDE_BIN;

type Running = { child: ChildProcess; text: () => string; fault: () => string; exited: Promise<number> };

function startCommand(args: string[], home: string, socket: string): Running {
  const child = spawn(process.execPath, ["--no-warnings", AGENT_MAIN, ...args], {
    env: cleanEnv(home, { MORNDO_FLEET_SOCKET: socket, ...(CLAUDE_BIN ? { MORNDO_CLAUDE_BIN: CLAUDE_BIN } : {}) }),
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8"); });
  child.stderr?.on("data", (b: Buffer) => { err += b.toString("utf8"); });
  const exited = new Promise<number>((resolve) => { child.on("exit", (code) => resolve(code ?? 1)); });
  return { child, text: () => out, fault: () => err, exited };
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

// What `lane.start` runs on the way back. The session file goes in the agent's own directory: the tmux
// server was not started with that HOME. MORNDO_CLAUDE_BIN, when set, is the program; otherwise the stand-in pane.
function paneClaude(dir: string, claudeHome: string): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "claude");
  const claudeDir = shellQuote(join(claudeHome, ".claude"));
  const run = CLAUDE_BIN
    ? `export HOME=${shellQuote(claudeHome)}\nexport CLAUDE_CONFIG_DIR=${claudeDir}\nexec ${shellQuote(CLAUDE_BIN)} "$@"`
    : `exec ${shellQuote(process.execPath)} --no-warnings ${shellQuote(FAKE_CLAUDE)} "$PWD" --claude=${claudeDir} --session="\${resume:-auto}" --tmux-session=qa`;
  const body = `#!/bin/sh
resume=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--resume" ]; then resume=$arg; fi
  case $arg in
    --resume=*) resume=\${arg#--resume=} ;;
  esac
  prev=$arg
done
${run}
`;
  writeFileSync(script, body, { mode: 0o755 });
  chmodSync(script, 0o755);
  return script;
}

function submitted(dir: string): string[] {
  const file = join(dir, "submitted.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string);
}

function isOk(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { ok?: boolean }).ok === true;
}

function sessionBody(got: unknown): { sessionId: string; cwd: string } {
  const outer = typeof got === "object" && got !== null ? got as { session?: { sessionId?: unknown; cwd?: unknown }; sessionId?: unknown; cwd?: unknown } : {};
  const inner = outer.session ?? outer;
  return {
    sessionId: typeof inner.sessionId === "string" ? inner.sessionId : "",
    cwd: typeof inner.cwd === "string" ? inner.cwd : "",
  };
}

describe("the manager switch command", () => {
  const started: { fleet?: Fleet; agent?: Agent; daemon?: LiveDaemon; tmux?: TmuxServer; command: ChildProcess | null; watch: SessionWatch | null } = { command: null, watch: null };
  afterAll(async () => {
    started.watch?.stop();
    started.command?.kill("SIGTERM");
    await started.daemon?.stop();
    await started.agent?.stop();
    await started.tmux?.kill();
    await stopAll();
  });

  it("moves a window to a session and back", async () => {
    const probe = spawnSync(process.execPath, ["--no-warnings", AGENT_MAIN, "manager"], { encoding: "utf8", timeout: 15_000 });
    expect(probe.status, `${probe.stdout}\n${probe.stderr}`).toBe(2);
    expect(probe.stderr).toContain("morndo-node manager session");

    sessionsBin();
    const fleet = started.fleet = await startFleet();
    const tmux = started.tmux = tmuxServer();
    const agent = started.agent = await joinAgent(fleet, NODE, { tmux });
    const launch = paneClaude(tempDir("morndo-claude-"), agent.home);
    const policyPath = join(agent.home, ".config", "morndo-node", "policy.json");
    const policy = JSON.parse(readFileSync(policyPath, "utf8")) as { launch?: { command: string[]; via: string } };
    policy.launch = { command: [launch], via: "shell" };
    writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
    const home = tempDir("morndo-sd-");
    const logDir = join(home, "fake-log");
    // A real CLI's session process takes the daemon's HOME. That home is the agent's, the same config
    // directory the window writes, so resume reads the conversation the window started.
    const daemon = started.daemon = await startRealSessiond({
      home: CLAUDE_BIN ? agent.home : home, dataDir: join(home, "data"), logDir, claudeBin: CLAUDE_BIN ?? claudeWrapper(join(home, "bin")),
      ...(CLAUDE_BIN ? { overlay: { CLAUDE_CONFIG_DIR: claudeConfigDir(agent.home) }, drop: ["ZDOTDIR"] } : {}),
    });
    await agent.run(undefined, {
      env: {
        MORNDO_SESSIOND_SOCKET: daemon.socketPath,
        PATH: pathWithSessiond(agent.home),
        ...(CLAUDE_BIN ? { MORNDO_CLAUDE_BIN: CLAUDE_BIN } : {}),
      },
    });
    await agent.waitOnline();
    const lane = CLAUDE_BIN
      ? await openRealWindow(tmux, fleet.client, NODE, agent.home, CLAUDE_BIN)
      : await openStandInWindow(tmux, fleet.client, NODE, agent.home);
    shellLane(tmux, { window: "keep", session: "qa" });
    const sessionId = lane.sessionId ?? "";
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const folder = realpathSync(lane.dir);
    await until("the manager window is the one claimant", async () => {
      const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
      const inv = await fleet.client.op({ node: NODE }, "inventory.get", {});
      const pane = inv.ok ? inv.result.panes.find((p) => p.window === "manager" && p.sessionId === sessionId) : undefined;
      return named.length === 1 && named[0]?.conflict === false && pane && !named[0]?.workerId?.includes(".session.") ? pane : false;
    }, 20_000);

    const toSession = startCommand(["manager", "session", "--wait", "30"], agent.home, fleet.socketPath);
    started.command = toSession.child;
    await until("the command to ask for the window to close", () => toSession.text().includes("Waiting for the manager window to close."), 20_000);
    tmux.run("kill-window", "-t", lane.paneId);
    const sessionCode = await toSession.exited;
    started.command = null;
    expect(sessionCode, `${toSession.text()}\n${toSession.fault()}`).toBe(0);
    await until("the session is the one claimant", async () => {
      const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
      return named.length === 1 && named[0]?.workerId === `${NODE}.session.${sessionId}`;
    }, 20_000);
    if (!CLAUDE_BIN) {
      const runs = runsOf(logDir, sessionId);
      expect(runs.length).toBeGreaterThan(0);
      expect(resumed(runs[0]?.argv, sessionId), JSON.stringify(runs[0]?.argv)).toBe(true);
      expect(realpathSync(runs[0]?.cwd ?? "")).toBe(folder);
    }
    const body = sessionBody(await daemon.call("session.get", { sessionId }));
    expect(body.sessionId).toBe(sessionId);
    expect(realpathSync(body.cwd)).toBe(folder);

    if (CLAUDE_BIN) {
      const watch = started.watch = watchSession(daemon.socketPath, sessionId);
      await watch.wait(0, sessionReady, 120_000, "the resumed session to be ready");
    }
    const morning = await fleet.client.deliver({ id: "hub:switch-morning", lane: "manager", text: "the morning note" });
    expect(morning.state).toBe("delivered");
    if (!CLAUDE_BIN) {
      const stdin = join(logDir, `${sessionId}.stdin.jsonl`);
      await until("the morning note once", () => {
        const text = existsSync(stdin) ? readFileSync(stdin, "utf8") : "";
        return text.split("the morning note").length === 2;
      }, 15_000);
    }

    if (CLAUDE_BIN) {
      const watch = started.watch;
      if (!watch) throw new Error("the session watch was not started");
      const wordFrom = watch.length();
      const wordSent = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: ASK_WORD }, { personId: "owner", key: "hub:switch-word" });
      expect(isOk(wordSent), JSON.stringify(wordSent)).toBe(true);
      await watch.wait(wordFrom, events => replyText(events).includes(WORD), 120_000, "the session to reply with the word");
      const askFrom = watch.length();
      const toolSent = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: ASK_TOOL }, { personId: "owner", key: "hub:switch-tool" });
      expect(isOk(toolSent), JSON.stringify(toolSent)).toBe(true);
      await watch.wait(askFrom, events => events.some(event => askedQuestion(event) !== null), 120_000, "the question");
      const pending = watch.since(askFrom).map(askedQuestion).find(question => question !== null);
      if (!pending) throw new Error("the question was not asked");
      expect(pending.question.toLowerCase()).toContain("lamp");
      let refused: unknown = null;
      let second: { state?: string } | null = null;
      try {
        second = await fleet.client.deliver({ id: "hub:switch-waiting", lane: "manager", text: WAITING_NOTE });
      } catch (e) { refused = e; }
      expect(refused, refused instanceof Error ? refused.message : JSON.stringify(refused)).toBeNull();
      expect(second?.state).toBe("delivered");
      await daemon.call("session.answer", {
        sessionId, actionId: pending?.actionId ?? "",
        answer: { kind: "answers", answers: { [pending?.question ?? ""]: pending?.labels[0] ?? "" } },
      });
      await watch.wait(askFrom, events => bothHandled(events, WAITING_NOTE, pending?.labels[0] ?? ""), 120_000, "the turn to finish with the answer and the waiting note");
      watch.stop();
      started.watch = null;
    } else {
      const asked = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: "SCENARIO permission" }, { personId: "owner", key: "hub:switch-ask" });
      expect(isOk(asked), JSON.stringify(asked)).toBe(true);
      const action = await nextSessionEvent(daemon.socketPath, sessionId, "action.requested");
      expect(action.action && typeof action.action === "object").toBe(true);
      let refused: unknown = null;
      let second: { state?: string } | null = null;
      try {
        second = await fleet.client.deliver({ id: "hub:switch-second", lane: "manager", text: "the second note" });
      } catch (e) { refused = e; }
      expect(refused, refused instanceof Error ? refused.message : JSON.stringify(refused)).toBeNull();
      expect(second?.state).toBe("delivered");
    }

    const back = startCommand(["manager", "window", "--wait", "45"], agent.home, fleet.socketPath);
    started.command = back.child;
    await until("the command to hold the queue", () => back.text().includes("Holding the manager queue."), 20_000);
    let held: unknown = null;
    try {
      await fleet.client.deliver({ id: "hub:switch-queued", lane: "manager", text: "the queued line" });
    } catch (e) { held = e; }
    expect(held).toBeInstanceOf(FleetOpFailed);
    expect((held as FleetOpFailed).error.executed).not.toBe("no");
    const windowCode = await back.exited;
    started.command = null;
    expect(windowCode, `${back.text()}\n${back.fault()}`).toBe(0);
    await until("the window is the one claimant", async () => {
      const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
      return named.length === 1 && Boolean(named[0]?.workerId) && !named[0]?.workerId?.includes(".session.");
    }, 20_000);
    await until("the input box", () => {
      try { return tmux.run("capture-pane", "-p", "-t", "qa:manager").includes("❯"); } catch { return false; }
    }, 20_000);
    if (CLAUDE_BIN) await askPaneForWord(tmux, "qa:manager");
    const typed = await fleet.client.deliver({ id: "hub:switch-queued", lane: "manager", text: "the queued line" });
    expect(["queued", "typed", "delivered"]).toContain(typed.state);
    if (!CLAUDE_BIN) {
      await until("the queued line typed once", () => submitted(folder).filter((line) => line === "the queued line").length === 1, 20_000);
      const again = await fleet.client.deliver({ id: "hub:switch-morning", lane: "manager", text: "the morning note" });
      expect(again.state).toBe("delivered");
      expect(submitted(folder).some((line) => line.includes("the morning note"))).toBe(false);
    }
    expect(existsSync(folder)).toBe(true);
    if (lane.transcript) expect(existsSync(lane.transcript)).toBe(true);
    expect(await fleet.client.delivery("hub:switch-morning")).not.toBeNull();
  }, CLAUDE_BIN ? 600_000 : 120_000);
});
