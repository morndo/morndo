// A node agent and a real morndo-sessiond for the manager's create and restart. The scripted CLI records
// argv and cwd. Nothing here is the live service: the home, the socket and the fleet are temporary.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { joinedConfig, runAgent } from "../../apps/node-agent/test/agent-harness.ts";
import { startFakeFleet, type FakeFleet, type Msg } from "../../apps/node-agent/test/fake-fleet.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";

export const AS = { personId: "ada-lane" };

export type RunLine = { argv?: string[]; cwd?: string };
export type Office = {
  daemon: LiveDaemon;
  home: string;
  work: string;
  ask(op: string, args: Record<string, unknown>, key?: string): Promise<Msg>;
  stop(): Promise<void>;
};

export function runsOf(logDir: string, sessionId: string): RunLine[] {
  const file = join(logDir, `${sessionId}.runs.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as RunLine);
}

export function resumed(argv: string[] | undefined, id: string): boolean {
  if (!argv) return false;
  const at = argv.indexOf("--resume");
  return argv.includes(`--resume=${id}`) || (at >= 0 && argv[at + 1] === id);
}

export function stateOf(msg: Msg): string {
  const result = msg.result;
  if (!result || typeof result !== "object") return "";
  const body = result as { state?: unknown; session?: { state?: unknown } };
  if (typeof body.session?.state === "string") return body.session.state;
  return typeof body.state === "string" ? body.state : "";
}

export function sessionIds(msg: Msg): string[] {
  const result = msg.result;
  if (!result || typeof result !== "object") return [];
  const sessions = (result as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return [];
  return sessions.flatMap(row => {
    if (!row || typeof row !== "object") return [];
    const id = (row as { sessionId?: unknown }).sessionId;
    return typeof id === "string" ? [id] : [];
  });
}

export async function startOffice(): Promise<Office> {
  sessionsBin();
  const home = realpathSync(mkdtempSync(join("/tmp", "ns-")));
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const daemon = await startRealSessiond({
    home, dataDir: join(home, "session-data"), logDir: join(home, "fake-log"), claudeBin: claudeWrapper(join(home, "bin")),
  });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, MORNDO_SESSIOND_SOCKET: process.env.MORNDO_SESSIOND_SOCKET };
  process.env.HOME = home;
  process.env.PATH = pathWithSessiond(home);
  process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
  let fleet: FakeFleet | null = null;
  let stopAgent: (() => Promise<void>) | null = null;
  let n = 0;
  try {
    fleet = await startFakeFleet();
    fleet.script.autoAck = true;
    const config = await joinedConfig(home, fleet, `s${randomBytes(3).toString("hex")}`);
    const running = await runAgent(config, { healthMs: 100, pollMs: 100 });
    stopAgent = () => running.agent.stop();
    await fleet.waitFor(m => m.t === "ev.health" || m.t === "ev.inventory");
  } catch (e) {
    await stopAgent?.().catch(() => {});
    await fleet?.close().catch(() => {});
    await daemon.stop().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    restore(saved);
    throw e;
  }
  const live = fleet;
  return {
    daemon, home, work,
    ask(op, args, key) {
      const id = `r${++n}`;
      const from = live.received.length;
      live.send({ t: "req", id, op, args, timeoutMs: 20_000, ...(key ? { key } : {}) });
      return live.waitFor(m => m.t === "res" && m.id === id, 20_000, from);
    },
    async stop() {
      await stopAgent?.().catch(() => {});
      await live.close().catch(() => {});
      await daemon.stop().catch(() => {});
      rmSync(home, { recursive: true, force: true });
      restore(saved);
    },
  };
}

function restore(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export async function untilRuns(logDir: string, sessionId: string, n: number): Promise<RunLine[]> {
  const end = Date.now() + 12_000;
  let rows = runsOf(logDir, sessionId);
  while (Date.now() < end && rows.length < n) {
    await delay(50);
    rows = runsOf(logDir, sessionId);
  }
  return rows;
}
