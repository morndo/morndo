// A real morndo-sessiond for the node-sessions tests. The socket is one this file created
// (MORNDO_SESSIOND_SOCKET); nothing here binds the default socket. The child is killed on stop and on process exit.
import { type ChildProcess, spawn } from "node:child_process";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { cleanEnv, ROOT } from "../fleet-harness.ts";
import { assertStandInClaude } from "../stand-in-home.ts";
import { sessionsBin } from "./bin.ts";

const PROTOCOL = "1.3.0";

export type LiveDaemon = {
  socketPath: string;
  logDir: string;
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  restart(): Promise<void>;
  stop(): Promise<void>;
};

function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  try { process.kill(-pid, signal); }
  catch { try { process.kill(pid, signal); } catch { /* already gone */ } }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// A keeper calls setsid and outlives its daemon by design (ADR-0046), so ending the daemon alone leaves each session's
// CLI and keeper writing into the suite's folders while the suite removes them. This stops every session, forced, and
// waits (10 s at most) until each one's process has ended and every keeper has removed its socket from the run folder;
// a process still there after that is killed.
async function stopSessions(socketPath: string, runDir: string): Promise<void> {
  let sessions: { sessionId?: unknown; pid?: unknown }[] = [];
  try {
    const listed = await rpc(socketPath, "session.list", {}) as { sessions?: unknown } | null;
    if (Array.isArray(listed?.sessions)) sessions = listed.sessions as { sessionId?: unknown; pid?: unknown }[];
  } catch { return; }
  const ids = sessions.map(s => s.sessionId).filter((id): id is string => typeof id === "string");
  await Promise.all(ids.map(sessionId => rpc(socketPath, "session.stop", { sessionId, force: true }).catch(() => undefined)));
  const pids = sessions.map(s => s.pid).filter((pid): pid is number => typeof pid === "number" && pid > 1);
  const keepers = () => { try { return readdirSync(runDir).filter(name => /^k-.+\.sock$/.test(name)).length; } catch { return 0; } };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (pids.some(alive) || keepers() > 0)) await delay(50);
  for (const pid of pids) if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

// A claude the daemon will exec: the scripted CLI, so a session's first message can be `SCENARIO <name>`.
export function claudeWrapper(dir: string): string {
  const script = join(dir, "claude");
  const fake = join(ROOT, "scripts", "fixtures", "fake-claude.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fake)} "$@"\n`, { mode: 0o755 });
  return script;
}

// morndo-sessiond on PATH and under the node home, which is what the agent treats as installed.
export function installSessiondLink(home: string): string {
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, "morndo-sessiond");
  rmSync(dest, { force: true });
  symlinkSync(resolve(join(sessionsBin(), "morndo-sessiond")), dest);
  return dir;
}

export function pathWithSessiond(home: string): string {
  return `${installSessiondLink(home)}${delimiter}${process.env.PATH ?? ""}`;
}

// Only the account home the scripted CLI recorded for a session run. The rest of a run line stays in the file. The
// daemon's readiness check (`claude auth status`) runs the same CLI as soon as the agent asks, and is not a session.
export function claudeConfigDirs(logDir: string): (string | null)[] {
  const dirs: (string | null)[] = [];
  if (!existsSync(logDir)) return dirs;
  for (const name of readdirSync(logDir)) {
    if (!name.endsWith(".runs.jsonl")) continue;
    for (const line of readFileSync(join(logDir, name), "utf8").split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line) as { argv?: string[]; claudeConfigDir?: string | null };
      if (row.argv?.[0] === "auth") continue;
      dirs.push(row.claudeConfigDir ?? null);
    }
  }
  return dirs;
}

// The first session event of `type` on a fresh subscription, replayed from seq 1 so an action that opened
// before this socket connected is still visible. `by` on action.resolved is the daemon client name.
export function nextSessionEvent(socketPath: string, sessionId: string, type: string, ms = 10_000, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    const sock = createConnection(socketPath);
    let buf = "";
    let subscribed = false;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`morndo-sessiond sent no ${type}`)); }, ms);
    const onAbort = () => { clearTimeout(timer); sock.destroy(); reject(new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = (fn: () => void) => { signal?.removeEventListener("abort", onAbort); clearTimeout(timer); sock.destroy(); fn(); };
    sock.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { id?: number; error?: { message?: string }; method?: string; params?: { sessionId?: string; event?: Record<string, unknown> } };
          if (msg.id === 1 && !subscribed) {
            if (msg.error) { done(() => reject(new Error(msg.error?.message ?? "initialize failed"))); return; }
            subscribed = true;
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.subscribe", params: { sessionId, fromSeq: 1 } })}\n`);
          }
          const event = msg.params?.event;
          if (msg.method === "session.event" && msg.params?.sessionId === sessionId && event?.type === type) {
            done(() => resolve(event));
            return;
          }
        } catch { /* a partial line already waited for its newline */ }
        nl = buf.indexOf("\n");
      }
    });
    sock.on("error", e => done(() => reject(e)));
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, client: { name: "watcher", version: "test" } } })}\n`);
    });
  });
}

// True once the session is idle or its turn.completed event arrives, and false when `ms` passes first.
// `SCENARIO count 150` runs for about 22 s, so a turn that ends inside this window was interrupted.
export function untilTurnEnds(
  socketPath: string,
  sessionId: string,
  readState: () => Promise<string | undefined>,
  ms = 5_000,
): Promise<boolean> {
  return new Promise(resolve => {
    const ac = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ac.abort();
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), ms);
    nextSessionEvent(socketPath, sessionId, "turn.completed", ms, ac.signal).then(() => finish(true), () => {});
    void (async () => {
      while (!settled) {
        const state = await readState().catch(() => undefined);
        if (state === "idle") { finish(true); return; }
        await delay(100);
      }
    })();
  });
}

function rpc(socketPath: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`morndo-sessiond: no answer to ${method}`)); }, 8000);
    const finish = (fn: () => void) => { clearTimeout(timer); sock.destroy(); fn(); };
    sock.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (msg.id === 2) {
            finish(() => (msg.error ? reject(new Error(msg.error.message ?? "rpc error")) : resolve(msg.result)));
            return;
          }
        } catch { /* a partial line already waited for its newline */ }
        nl = buf.indexOf("\n");
      }
    });
    sock.on("error", e => finish(() => reject(e)));
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, client: { name: "probe", version: "test" } } })}\n`);
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method, params })}\n`);
    });
  });
}

function standInBinary(bin: string): boolean {
  if (bin.includes("fake-claude")) return true;
  try {
    const head = readFileSync(bin, "utf8").slice(0, 4000);
    return head.startsWith("#!") && head.includes("fake-claude");
  } catch { return false; }
}

export async function startRealSessiond(o: {
  home: string; dataDir: string; logDir: string; claudeBin: string;
  // Added to the daemon's environment after the usual scrub. `drop` removes names the scrub would have kept.
  overlay?: Record<string, string>; drop?: string[];
}): Promise<LiveDaemon> {
  if (standInBinary(o.claudeBin)) assertStandInClaude(join(o.home, ".claude"));
  const bin = sessionsBin();
  mkdirSync(o.dataDir, { recursive: true });
  // The daemon refuses a data folder the group or others may read (exit 78); mkdir's mode is cut by the umask.
  chmodSync(o.dataDir, 0o700);
  mkdirSync(o.logDir, { recursive: true });
  const socketDir = mkdtempSync(join("/tmp", "ms"));
  chmodSync(socketDir, 0o700);
  const socketPath = join(socketDir, "sessiond.sock");
  const running: { proc: ChildProcess | null } = { proc: null };
  let stderr = "";
  const onExit = () => { killGroup(running.proc?.pid, "SIGKILL"); };
  process.on("exit", onExit);

  const scrub = (text: string) => text.split(socketPath).join("<socket>").split("\n").filter(line => !/^[A-Z0-9_]+=/.test(line)).join("\n").slice(-500);
  const env = cleanEnv(o.home, { MORNDO_SESSIOND_SOCKET: socketPath, FAKE_CLAUDE_LOG: o.logDir, ...o.overlay });
  for (const name of o.drop ?? []) delete env[name];

  const spawnOnce = () => new Promise<void>((resolve, reject) => {
    rmSync(socketPath, { force: true });
    stderr = "";
    const proc = spawn(join(bin, "morndo-sessiond"), [
      "--data-dir", o.dataDir, "--claude-bin", o.claudeBin, "--keeper-bin", join(bin, "morndo-keeper"),
    ], {
      detached: true, stdio: ["ignore", "pipe", "pipe"], env,
    });
    running.proc = proc;
    proc.stderr?.on("data", (b: Buffer) => { stderr = (stderr + b.toString("utf8")).slice(-4000); });
    let out = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    timer = setTimeout(() => fail(new Error(`morndo-sessiond did not become ready within 30s\n${scrub(stderr)}`)), 30_000);
    const onGone = (code: number | null) => fail(new Error(`morndo-sessiond exited ${code ?? "unknown"} before it was ready\n${scrub(stderr)}`));
    proc.on("exit", onGone);
    proc.stdout?.on("data", (b: Buffer) => {
      out += b.toString("utf8");
      let nl = out.indexOf("\n");
      while (nl >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { ready?: boolean; socket?: string };
          if (msg.ready === true) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            proc.off("exit", onGone);
            if (msg.socket !== socketPath) { reject(new Error("morndo-sessiond did not listen on MORNDO_SESSIOND_SOCKET")); return; }
            resolve();
          }
        } catch { /* a partial line already waited for its newline */ }
        nl = out.indexOf("\n");
      }
    });
  });

  try {
    await spawnOnce();
  } catch (e) {
    killGroup(running.proc?.pid, "SIGKILL");
    process.off("exit", onExit);
    rmSync(socketDir, { recursive: true, force: true });
    throw e;
  }
  return {
    socketPath, logDir: o.logDir,
    call: (method, params) => rpc(socketPath, method, params),
    async restart() {
      const old = running.proc;
      const gone = new Promise<void>(r => { old?.once("exit", () => r()); setTimeout(r, 8000); });
      killGroup(old?.pid, "SIGTERM");
      await gone;
      killGroup(old?.pid, "SIGKILL");
      await spawnOnce();
    },
    async stop() {
      process.off("exit", onExit);
      const old = running.proc;
      running.proc = null;
      if (old && old.exitCode === null && !old.killed) {
        await stopSessions(socketPath, socketDir);
        const gone = new Promise<void>(r => { old.once("exit", () => r()); setTimeout(r, 5000); });
        killGroup(old.pid, "SIGTERM");
        await gone;
        killGroup(old.pid, "SIGKILL");
      }
      rmSync(socketDir, { recursive: true, force: true });
    },
  };
}
