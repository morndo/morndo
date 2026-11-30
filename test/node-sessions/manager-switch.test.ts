// The manager switch, both ways, against the real daemon. The CLI is MORNDO_CLAUDE_BIN when that is set,
// and the stand-in otherwise. With the stand-in, the queue checks stay as they are and the folder-trust
// keys are rehearsed. With a real CLI, the window's first instruction and the question after the way back
// are deliveries to the manager lane, and the session is asked for the two card lines so the same Decision
// opens. The drill keeps a made-up word across both directions and accepts a
// second note while a question is open. The first step is the command.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import {
  AGENT_MAIN, FAKE_CLAUDE, assertStandInClaude, cleanEnv, joinAgent, shellLane, startFleet, startHub, stopAll, tempDir, tmuxServer, until,
  type Agent, type Fleet, type TmuxServer,
} from "../fleet-harness.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, nextSessionEvent, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";
import { resumed, runsOf } from "./manager-office.ts";
import {
  ASK_TOOL, ASK_WORD, PANE_ASK, REMEMBER, WAITING_NOTE, WORD, askedQuestion, bothHandled,
  claudeEnvNames, deliverToManager, managerSessionId, openRealWindow, openStandInWindow, paneScreen,
  readyRealPane, removeDrillCliWrites, repliedOk, replyText, reportCliFolders, sessionReady, watchSession, wordBelowQuestion, type SessionWatch,
} from "./manager-switch-live.ts";

const NODE = "pc";
const CLAUDE_BIN = process.env.MORNDO_CLAUDE_BIN;

type Running = { child: ChildProcess; text: () => string; fault: () => string; exited: Promise<number> };

function startCommand(args: string[], home: string, socket: string, sessiond: string): Running {
  const child = spawn(process.execPath, ["--no-warnings", AGENT_MAIN, ...args], {
    env: cleanEnv(home, {
      MORNDO_FLEET_SOCKET: socket, MORNDO_SESSIOND_SOCKET: sessiond,
      ...(CLAUDE_BIN ? { MORNDO_CLAUDE_BIN: CLAUDE_BIN } : {}),
    }),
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

// What `lane.start` runs on the way back. The stand-in writes its session file in the agent's directory.
// A real program keeps the home it was started with, so it stays signed in.
function paneClaude(dir: string, claudeHome: string): string {
  if (!CLAUDE_BIN) assertStandInClaude(join(claudeHome, ".claude"));
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "claude");
  const claudeDir = shellQuote(join(claudeHome, ".claude"));
  const unset = claudeEnvNames().map(name => `unset ${name}`).join("\n");
  const run = CLAUDE_BIN
    ? `${unset}\nexec ${shellQuote(CLAUDE_BIN)} "$@"`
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

function psField(pid: number, field: "ppid" | "pgid" | "command"): string {
  try { return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).trim(); }
  catch { return ""; }
}

function descendants(pid: number): number[] {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
      .split("\n").map(line => Number(line.trim())).filter(n => Number.isInteger(n) && n > 1);
  } catch { return []; }
}

function killTree(pid: number, seen = new Set<number>()): void {
  if (pid <= 1 || pid === process.pid || seen.has(pid)) return;
  seen.add(pid);
  for (const child of descendants(pid)) killTree(child, seen);
  const group = Number(psField(pid, "pgid"));
  const ours = Number(psField(process.pid, "pgid"));
  if (group === pid && group !== ours) { try { process.kill(-pid, "SIGKILL"); } catch { /* not a group leader anymore */ } }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

function owned(pid: number): boolean {
  return /morndo-keeper|fake-claude|claude/.test(psField(pid, "command"));
}

function killOwned(pid: number): void {
  const parent = Number(psField(pid, "ppid"));
  if (parent > 1 && owned(parent)) killTree(parent);
  else if (owned(pid)) killTree(pid);
}

function panePids(tmux: TmuxServer | undefined): number[] {
  if (!tmux) return [];
  try {
    return tmux.run("list-panes", "-a", "-F", "#{pane_pid}")
      .split("\n").map(line => Number(line.trim())).filter(n => Number.isInteger(n) && n > 1);
  } catch { return []; }
}

function pidOf(got: unknown): number {
  const outer = typeof got === "object" && got !== null ? got as { session?: { pid?: unknown }; pid?: unknown } : {};
  const inner = outer.session ?? outer;
  const pid = typeof inner === "object" && inner !== null ? (inner as { pid?: unknown }).pid : undefined;
  return typeof pid === "number" && pid > 1 ? pid : 0;
}

function userTexts(got: unknown): string[] {
  const body = typeof got === "object" && got !== null ? got as { items?: unknown } : {};
  const items = Array.isArray(body.items) ? body.items : [];
  return items.flatMap(item => {
    if (typeof item !== "object" || item === null) return [];
    const row = item as { kind?: unknown; text?: unknown };
    return row.kind === "user" && typeof row.text === "string" ? [row.text] : [];
  });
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
  const started: {
    fleet?: Fleet; agent?: Agent; daemon?: LiveDaemon; tmux?: TmuxServer;
    command: ChildProcess | null; watch: SessionWatch | null; sessionId?: string; reaped?: boolean;
  } = { command: null, watch: null };

  async function reap(): Promise<void> {
    if (started.reaped) return;
    started.reaped = true;
    try {
      if (CLAUDE_BIN) reportCliFolders();
      started.watch?.stop();
      started.watch = null;
      const command = started.command;
      started.command = null;
      if (command && command.exitCode === null) {
        const exited = new Promise<void>(resolve => command.once("exit", () => resolve()));
        try { command.kill("SIGTERM"); } catch { /* already gone */ }
        await Promise.race([exited, delay(1000)]);
        if (command.pid && command.exitCode === null) killTree(command.pid);
      }
      const panes = panePids(started.tmux);
      let sessionPid = 0;
      if (started.sessionId && started.daemon) {
        try {
          const got = await Promise.race([
            started.daemon.call("session.get", { sessionId: started.sessionId }).catch(() => null),
            delay(1000).then(() => null),
          ]);
          sessionPid = pidOf(got);
        } catch { /* the session is already gone */ }
        try {
          await Promise.race([
            started.daemon.call("session.stop", { sessionId: started.sessionId, force: true }).catch(() => undefined),
            delay(2000),
          ]);
        } catch { /* already stopped */ }
      }
      if (sessionPid) killOwned(sessionPid);
      for (const pid of panes) killTree(pid);
      try { await started.daemon?.stop(); } catch { /* already gone */ }
      try { await started.agent?.stop(); } catch { /* already gone */ }
      try { await started.tmux?.kill(); } catch { /* already gone */ }
      if (CLAUDE_BIN) removeDrillCliWrites();
    } finally {
      await stopAll();
    }
  }

  afterAll(() => reap());

  function untilShown<T>(what: string, f: () => T | Promise<T>, ms?: number): Promise<NonNullable<T>> {
    return until(what, f, ms).catch(e => {
      if (!CLAUDE_BIN || !started.tmux) throw e;
      const detail = e instanceof Error ? e.message : String(e);
      throw new Error(`${detail}\n${paneScreen(started.tmux, "qa:manager")}`);
    });
  }

  function waitSession(watch: SessionWatch, from: number, pred: (events: Record<string, unknown>[]) => boolean, ms: number, what: string): Promise<void> {
    return watch.wait(from, pred, ms, what).catch(e => {
      const detail = e instanceof Error ? e.message : String(e);
      const screen = started.tmux ? paneScreen(started.tmux, "qa:manager") : "";
      throw new Error(`${detail}\n${screen}`);
    });
  }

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
    // A real CLI keeps the account home, so it stays signed in and writes the transcript there.
    const daemon = started.daemon = await startRealSessiond({
      home: CLAUDE_BIN ? homedir() : home, dataDir: join(home, "data"), logDir, claudeBin: CLAUDE_BIN ?? claudeWrapper(join(home, "bin")),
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
      ? await openRealWindow(tmux, agent.home, CLAUDE_BIN)
      : await openStandInWindow(tmux, fleet.client, NODE, agent.home);
    shellLane(tmux, { window: "keep", session: "qa" });
    if (CLAUDE_BIN) {
      const logPath = join(agent.home, "agent.log");
      await untilShown("the manager window is listed", async () => {
        const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
        return named.length === 1 && named[0]?.conflict === false;
      }, 20_000);
      await deliverToManager(fleet.client, tmux, lane.paneId, logPath, "hub:switch-remember", REMEMBER);
      await untilShown("the reply OK", () => repliedOk(paneScreen(tmux, lane.paneId)), 120_000);
      lane.sessionId = await untilShown("the pane's session id", () => managerSessionId(fleet.client, NODE), 60_000);
    }
    const sessionId = lane.sessionId ?? "";
    started.sessionId = sessionId;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const folder = realpathSync(lane.dir);
    await untilShown("the manager window is the one claimant", async () => {
      const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
      const inv = await fleet.client.op({ node: NODE }, "inventory.get", {});
      const pane = inv.ok ? inv.result.panes.find((p) => p.window === "manager" && p.sessionId === sessionId) : undefined;
      return named.length === 1 && named[0]?.conflict === false && pane && !named[0]?.workerId?.includes(".session.") ? pane : false;
    }, 20_000);

    const hub = await startHub(fleet, { pollMs: 200 });
    const toSession = startCommand(["manager", "session", "--wait", "30"], agent.home, fleet.socketPath, daemon.socketPath);
    started.command = toSession.child;
    await untilShown("the command to ask for the window to close", () => toSession.text().includes("Waiting for the manager window to close."), 20_000);
    const during = await hub.post("/api/manager/send", { text: "through the switch", requestId: "11111111-1111-4111-8111-111111111111", seen: "none" });
    expect([200, 409], JSON.stringify(during.body)).toContain(during.status);
    if (during.status === 409) expect(during.body.error).toBe("uncertain");
    tmux.run("kill-window", "-t", lane.paneId);
    const sessionCode = await toSession.exited;
    started.command = null;
    expect(sessionCode, `${toSession.text()}\n${toSession.fault()}`).toBe(0);
    await untilShown("the session is the one claimant", async () => {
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
    await untilShown("the hub's message once in the session", async () => {
      const history = await daemon.call("session.history", { sessionId, limit: 40 }).catch(() => null);
      return userTexts(history).filter(text => text === "through the switch").length === 1;
    }, 20_000);

    if (CLAUDE_BIN) {
      const watch = started.watch = watchSession(daemon.socketPath, sessionId);
      await waitSession(watch, 0, sessionReady, 120_000, "the resumed session to be ready");
    }
    const morning = await fleet.client.deliver({ id: "hub:switch-morning", lane: "manager", text: "the morning note" });
    expect(morning.state).toBe("delivered");
    if (!CLAUDE_BIN) {
      const stdin = join(logDir, `${sessionId}.stdin.jsonl`);
      await untilShown("the morning note once", () => {
        const text = existsSync(stdin) ? readFileSync(stdin, "utf8") : "";
        return text.split("the morning note").length === 2;
      }, 15_000);
    }

    if (CLAUDE_BIN) {
      const watch = started.watch;
      if (!watch) throw new Error("the session watch was not started");
      const card = "note\n[buttons harbour] a=Approve | b=Decline";
      const cardFrom = watch.length();
      const cardSent = await fleet.client.sessionOp(
        { node: NODE }, "session.send",
        { sessionId, text: `Answer with exactly these two lines and no other text:\n${card}` },
        { personId: "owner", key: "hub:switch-card" },
      );
      expect(isOk(cardSent), JSON.stringify(cardSent)).toBe(true);
      await waitSession(watch, cardFrom, events => {
        const done = events.some(event => event.type === "turn.completed" && event.isError !== true);
        return done && replyText(events).includes("[buttons harbour]");
      }, 120_000, "the card lines");
      await untilShown("the harbour decision", async () => {
        const board = await hub.get("/api/escalations");
        const items = Array.isArray(board.body.items) ? board.body.items as { id?: string; status?: string }[] : [];
        return items.some(item => item.id === "harbour" && item.status === "open");
      }, 120_000);
      const answered = await hub.answer("harbour", "a");
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      await untilShown("the answer in the session", async () => {
        const history = await daemon.call("session.history", { sessionId, limit: 40 }).catch(() => null);
        return userTexts(history).filter(text => text.includes("[tap harbour] a")).length === 1;
      }, 120_000);
      const wordFrom = watch.length();
      const wordSent = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: ASK_WORD }, { personId: "owner", key: "hub:switch-word" });
      expect(isOk(wordSent), JSON.stringify(wordSent)).toBe(true);
      await waitSession(watch, wordFrom, events => replyText(events).includes(WORD), 120_000, "the session to reply with the word");
      const askFrom = watch.length();
      const toolSent = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: ASK_TOOL }, { personId: "owner", key: "hub:switch-tool" });
      expect(isOk(toolSent), JSON.stringify(toolSent)).toBe(true);
      await waitSession(watch, askFrom, events => events.some(event => askedQuestion(event) !== null), 120_000, "the question");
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
      await waitSession(watch, askFrom, events => bothHandled(events, WAITING_NOTE, pending?.labels[0] ?? ""), 120_000, "the turn to finish with the answer and the waiting note");
      watch.stop();
      started.watch = null;
    } else {
      const card = "note\n[buttons harbour] a=Approve | b=Decline";
      const cardSent = await fleet.client.sessionOp({ node: NODE }, "session.send", { sessionId, text: card }, { personId: "owner", key: "hub:switch-card" });
      expect(isOk(cardSent), JSON.stringify(cardSent)).toBe(true);
      await untilShown("the harbour decision", async () => {
        const board = await hub.get("/api/escalations");
        const items = Array.isArray(board.body.items) ? board.body.items as { id?: string; status?: string }[] : [];
        return items.some(item => item.id === "harbour" && item.status === "open");
      }, 20_000);
      const answered = await hub.answer("harbour", "a");
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      await untilShown("the answer in the session", async () => {
        const history = await daemon.call("session.history", { sessionId, limit: 40 }).catch(() => null);
        return userTexts(history).filter(text => text.includes("[tap harbour] a")).length === 1;
      }, 20_000);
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

    const back = startCommand(["manager", "window", "--wait", "45"], agent.home, fleet.socketPath, daemon.socketPath);
    started.command = back.child;
    await untilShown("the command to hold the queue", () => back.text().includes("Holding the manager queue."), 20_000);
    const queued = await hub.post("/api/manager/send", { text: "the queued line", requestId: "22222222-2222-4222-8222-222222222222", seen: "none" });
    expect([200, 409], JSON.stringify(queued.body)).toContain(queued.status);
    if (queued.status === 409) expect(queued.body.error).toBe("uncertain");
    const windowCode = await back.exited;
    started.command = null;
    expect(windowCode, `${back.text()}\n${back.fault()}`).toBe(0);
    await untilShown("the window is the one claimant", async () => {
      const named = (await fleet.client.lanes()).filter((l) => l.name === "manager");
      return named.length === 1 && Boolean(named[0]?.workerId) && !named[0]?.workerId?.includes(".session.");
    }, 20_000);
    await untilShown("the input box", () => {
      try { return tmux.run("capture-pane", "-p", "-t", "qa:manager").includes("❯"); } catch { return false; }
    }, 20_000);
    if (CLAUDE_BIN) {
      const logPath = join(agent.home, "agent.log");
      await readyRealPane(tmux, "qa:manager");
      await deliverToManager(fleet.client, tmux, "qa:manager", logPath, "hub:switch-pane-ask", PANE_ASK);
      await untilShown("the word on the pane", () => wordBelowQuestion(paneScreen(tmux, "qa:manager")), 120_000);
    }
    if (!CLAUDE_BIN) {
      await untilShown("the queued line typed once", () => submitted(folder).filter((line) => line === "the queued line").length === 1, 20_000);
      const again = await fleet.client.deliver({ id: "hub:switch-morning", lane: "manager", text: "the morning note" });
      expect(again.state).toBe("delivered");
      expect(submitted(folder).some((line) => line.includes("the morning note"))).toBe(false);
    }
    expect(existsSync(folder)).toBe(true);
    if (lane.transcript) expect(existsSync(lane.transcript)).toBe(true);
    expect(await fleet.client.delivery("hub:switch-morning")).not.toBeNull();
  }, CLAUDE_BIN ? 600_000 : 180_000);
});
