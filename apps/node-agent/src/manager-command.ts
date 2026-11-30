// `morndo-node manager session` and `morndo-node manager window`. morndo-node is the CLI on the machine
// where the manager's window and its session daemon run (`join`, `run`, `status` already live there).
// The fleet socket is MORNDO_FLEET_SOCKET, the same one the hub uses. The name is --name, or
// MORNDO_MANAGER_WINDOW, or manager.
import { request } from "node:http";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseSessionLaneId } from "@morndo/protocol";
import { ConfigError, loadConfig } from "./config.ts";
import { managerStepKey, switchManager, type Claimant, type SwitchNote, type SwitchWorld } from "./manager-switch.ts";
import { agentPaths } from "./paths.ts";
import { sessionSocketPath, withSession } from "./sessions/daemon.ts";

const USAGE = `usage: morndo-node manager session [--dry-run] [--name <window>] [--wait <seconds>]
       morndo-node manager window [--dry-run] [--name <window>] [--wait <seconds>]`;
const PERSON = "owner";
const EXIT_CONFIG = 78;

export type ManagerIo = { home: string; out(line: string): void; err(line: string): void };

export async function runManagerSwitch(argv: string[], io: ManagerIo): Promise<number> {
  const parsed = parseManagerArgs(argv, process.env.MORNDO_MANAGER_WINDOW);
  if (!parsed.ok) { io.err(parsed.error); return 2; }
  let node: string;
  try { node = loadConfig(io.home).node; }
  catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    io.err(e.message);
    return EXIT_CONFIG;
  }
  const socket = process.env.MORNDO_FLEET_SOCKET || defaultSocket();
  const noteFile = join(agentPaths(io.home).stateDir, "manager-switch.json");
  const world = fleetWorld({ socket, node, noteFile, home: io.home, say: (line) => io.out(line) });
  try {
    const result = await switchManager({
      direction: parsed.direction, name: parsed.name, dryRun: parsed.dryRun, waitMs: parsed.waitSec * 1000,
    }, world);
    if (!result.ok) { io.err(result.reason); return 1; }
    return 0;
  } catch {
    io.err("The fleet could not be reached.");
    return 1;
  }
}

type Parsed = { ok: true; direction: "session" | "window"; name: string; dryRun: boolean; waitSec: number } | { ok: false; error: string };

export function parseManagerArgs(argv: readonly string[], window: string | undefined): Parsed {
  const [direction, ...rest] = argv;
  if (direction === undefined || direction === "--help" || direction === "-h") return { ok: false, error: USAGE };
  if (direction !== "session" && direction !== "window") return { ok: false, error: USAGE };
  let name = window?.trim() || "manager";
  let dryRun = false;
  let waitSec = 120;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--dry-run") { dryRun = true; continue; }
    const value = flag?.includes("=") ? flag.slice(flag.indexOf("=") + 1) : rest[++i];
    if (flag === "--name" || flag?.startsWith("--name=")) {
      if (!value) return { ok: false, error: USAGE };
      name = value;
      continue;
    }
    if (flag === "--wait" || flag?.startsWith("--wait=")) {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < 1 || n > 3600) return { ok: false, error: USAGE };
      waitSec = n;
      continue;
    }
    return { ok: false, error: USAGE };
  }
  return { ok: true, direction, name, dryRun, waitSec };
}

function defaultSocket(): string {
  let home = "";
  try { home = userInfo().homedir; } catch { home = homedir(); }
  return join(home, ".local", "state", "morndo-fleet", "fleet.sock");
}

function fleetWorld(o: { socket: string; node: string; noteFile: string; home: string; say(line: string): void }): SwitchWorld {
  const call = (method: "GET" | "POST", path: string, body?: unknown) => fleetJson(o.socket, method, path, body);
  const op = (opName: string, args: object, key?: string, timeoutMs = 30_000) => call("POST", "/v1/op", {
    node: o.node, op: opName, args, timeoutMs, ...(key === undefined ? {} : { key }),
  });
  return {
    say: (line) => o.say(line),
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
    async claimants(name) { return claimants(call, op, name); },
    async windowListed(name) {
      const inv = await op("inventory.get", {});
      return ok(inv) && panes(inv).some(p => p.window === name);
    },
    async folderExists(path) {
      try { await access(path); return true; } catch { return false; }
    },
    async canCreate() {
      try {
        await withSession(sessionSocketOf(o.home), call => call("session.list", {}));
        return { ok: true };
      } catch {
        return { ok: false, message: "the session daemon is not answering" };
      }
    },
    async hold(name) {
      const body = await call("POST", `/v1/manager-hold/${encodeURIComponent(name)}`, { held: true });
      if (!heldIs(body, true)) return { ok: false, message: "The fleet did not hold the queue." };
    },
    async releaseQueue(name) {
      const body = await call("POST", `/v1/manager-hold/${encodeURIComponent(name)}`, { held: false });
      if (!heldIs(body, false)) return { ok: false, message: "The fleet did not release the queue." };
    },
    async sessionState(sessionId) {
      try {
        const value = await withSession(sessionSocketOf(o.home), call => call("session.get", { sessionId }));
        const top = isRecord(value) ? value : {};
        const session = isRecord(top.session) ? top.session : top;
        return typeof session.state === "string" ? session.state : "";
      } catch { return ""; }
    },
    async interrupt(sessionId) {
      await withSession(sessionSocketOf(o.home), call => call("session.interrupt", { sessionId }));
    },
    async createSession(a) {
      const account = a.account && a.account !== "main" ? { account: a.account } : {};
      const mode = a.permissionMode ? { permissionMode: a.permissionMode } : {};
      const value = await op("session.create", {
        as: { personId: PERSON }, title: a.title, cwd: real(a.cwd), engine: "claude", resume: a.resume, ...account, ...mode,
      }, managerStepKey("session", a.resume, a.trip ?? ""));
      if (!ok(value)) return { ok: false, message: messageOf(value) };
      const sessionId = text(record(value).sessionId);
      if (sessionId !== a.resume) return { ok: false, message: "The session did not resume that id." };
      return { ok: true, sessionId };
    },
    async releaseSession(a) {
      // The fleet refuses release. This machine's session daemon stops the session, without a kill, and the
      // remove waits until that stop has settled. A stop returns before the process has exited.
      try {
        await withSession(sessionSocketOf(o.home), async call => {
          try { await call("session.stop", { sessionId: a.sessionId }); }
          catch (e) {
            const message = e instanceof Error ? e.message : "";
            if (!/not running|no such|not found|unknown session/i.test(message)) throw e;
          }
          const end = Date.now() + 20_000;
          for (;;) {
            try {
              await call("session.remove", { sessionId: a.sessionId });
              return;
            } catch (e) {
              const message = e instanceof Error ? e.message : "";
              if (/no such|not found|unknown session/i.test(message)) return;
              if (!/running|stop it first/i.test(message) || Date.now() >= end) throw e;
            }
            await delay(200);
          }
        });
        return { ok: true };
      } catch (e) {
        const message = e instanceof Error ? e.message : "the session could not be released";
        if (/no such|not found|unknown session/i.test(message)) return { ok: true };
        return { ok: false, message };
      }
    },
    async startWindow(a) {
      const account = a.account && a.account !== "main" ? { account: a.account } : {};
      const mode = a.permissionMode ? { permissionMode: a.permissionMode } : {};
      const value = await op("lane.start", { name: a.name, cwd: real(a.cwd), resume: a.resume, ...account, ...mode }, managerStepKey("window", a.resume, a.trip ?? ""));
      if (ok(value)) return { ok: true };
      return { ok: false, message: messageOf(value), code: codeOf(value) };
    },
    note: (next) => writeNote(o.noteFile, next),
    noted: (name) => readNote(o.noteFile, name),
  };
}

async function claimants(
  call: (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>,
  op: (opName: string, args: object, key?: string, timeoutMs?: number) => Promise<unknown>,
  name: string,
): Promise<Claimant[] | "conflict"> {
  const listed = await call("GET", "/v1/lanes");
  if (!Array.isArray(listed)) throw new Error("not a lane list");
  const named = listed.filter(isLane).filter(l => l.name === name);
  if (named.length > 1 || named.some(l => l.conflict)) return "conflict";
  const lane = named[0];
  if (!lane?.workerId) return named.length === 0 ? [] : "conflict";
  const session = parseSessionLaneId(lane.workerId);
  if (session) {
    const value = await op("session.get", { as: { personId: PERSON }, sessionId: session.sessionId });
    const cwd = text(record(value).cwd) || nestedCwd(value);
    const account = text(record(value).account);
    const permissionMode = modeOf(value);
    return [{
      kind: "session", workerId: lane.workerId, sessionId: session.sessionId, cwd: real(cwd),
      ...(account ? { account } : {}), ...(permissionMode ? { permissionMode } : {}),
    }];
  }
  const inv = await op("inventory.get", {});
  const pane = panes(inv).find(p => p.workerId === lane.workerId) ?? panes(inv).find(p => p.window === name);
  return [{
    kind: "window", workerId: lane.workerId, cwd: real(pane?.cwd ?? ""), sessionId: pane?.sessionId ?? null,
    ...(pane?.account ? { account: pane.account } : {}),
    ...(pane?.permissionMode ? { permissionMode: pane.permissionMode } : {}),
  }];
}

function sessionSocketOf(home: string): string {
  const named = process.env.MORNDO_SESSIOND_SOCKET;
  if (named) return named;
  try {
    const written = readFileSync(join(agentPaths(home).stateDir, "sessiond.socket"), "utf8").trim();
    if (written) return written;
  } catch { /* the daemon's own default */ }
  return sessionSocketPath();
}

function modeOf(value: unknown): string | undefined {
  const top = record(value);
  const session = isRecord(top.session) ? top.session : top;
  const claude = isRecord(session.claude) ? session.claude : {};
  const raw = text(top.permissionMode) || text(session.permissionMode) || text(claude.permissionMode);
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(raw) ? raw : undefined;
}

function real(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

async function writeNote(file: string, next: SwitchNote | null): Promise<void> {
  if (next === null) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(next)}\n`, { mode: 0o600 });
}

async function readNote(file: string, name: string): Promise<SwitchNote | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.name !== name) return null;
    if (parsed.next !== "create" && parsed.next !== "start") return null;
    if (typeof parsed.cwd !== "string" || typeof parsed.sessionId !== "string") return null;
    const trip = typeof parsed.trip === "string" && parsed.trip !== "" ? parsed.trip : undefined;
    const account = typeof parsed.account === "string" && parsed.account !== "" ? parsed.account : undefined;
    const permissionMode = typeof parsed.permissionMode === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(parsed.permissionMode) ? parsed.permissionMode : undefined;
    return {
      name, cwd: parsed.cwd, sessionId: parsed.sessionId, next: parsed.next,
      ...(trip ? { trip } : {}), ...(account ? { account } : {}), ...(permissionMode ? { permissionMode } : {}),
    };
  } catch { return null; }
}

function fleetJson(socketPath: string, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, method, path,
      headers: {
        "x-morndo-client": "node",
        ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown); }
        catch { reject(new Error("the fleet's answer was not JSON")); }
      });
    });
    req.setTimeout(40_000, () => req.destroy(new Error("the fleet did not answer")));
    req.on("error", () => reject(new Error("the fleet could not be reached")));
    req.end(data ?? undefined);
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const heldIs = (v: unknown, held: boolean): boolean => isRecord(v) && v.held === held;
const isLane = (v: unknown): v is { name: string; workerId: string | null; conflict: boolean } =>
  isRecord(v) && typeof v.name === "string" && (v.workerId === null || typeof v.workerId === "string") && typeof v.conflict === "boolean";
const ok = (v: unknown): boolean => isRecord(v) && v.ok === true;
const text = (v: unknown): string => typeof v === "string" ? v : "";
const record = (v: unknown): Record<string, unknown> => isRecord(v) && isRecord(v.result) ? v.result : {};
const nestedCwd = (v: unknown): string => {
  const session = record(v).session;
  return isRecord(session) && typeof session.cwd === "string" ? session.cwd : "";
};
const codeOf = (v: unknown): string => isRecord(v) && isRecord(v.error) && typeof v.error.code === "string" ? v.error.code : "";
const messageOf = (v: unknown): string => {
  const message = isRecord(v) && isRecord(v.error) && typeof v.error.message === "string" ? v.error.message : "";
  return message || "The fleet refused the step.";
};
type PaneRow = { workerId?: string; window?: string; cwd?: string; sessionId?: string | null; account?: string; permissionMode?: string };
function panes(v: unknown): PaneRow[] {
  const list = record(v).panes;
  if (!Array.isArray(list)) return [];
  return list.filter(isRecord).map(p => ({
    workerId: text(p.workerId), window: text(p.window), cwd: text(p.cwd),
    sessionId: typeof p.sessionId === "string" ? p.sessionId : null,
    ...(typeof p.account === "string" && p.account !== "" ? { account: p.account } : {}),
    ...(typeof p.permissionMode === "string" && p.permissionMode !== "" ? { permissionMode: p.permissionMode } : {}),
  }));
}
