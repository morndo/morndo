import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { LaneUsage } from "@morndo/protocol";
import { agentSettingsIo, withAgentSettings, type AgentEnv } from "@morndo/service-kit";
import { labelWindows, USAGE_PATH, windowWords } from "./usage.ts";

export const USAGE_HOOK_MS = 2000;
const MAX_STATE_AGE_MS = 30 * 24 * 3_600_000;
const LOCK_AGE_MS = 60_000;
const rank = { ok: 0, warning: 1, critical: 2 };
type Window = LaneUsage["windows"][number];
type Warning = { id: string; level: "warning" | "critical"; renewsAt: number | null; measuredAt: number };
type State = { warnings: Warning[] };

function storedState(path: string): State {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { warnings: [] };
    throw error;
  }
  const value = JSON.parse(text) as State | null;
  if (!value || !Array.isArray(value.warnings)
    || !value.warnings.every(w => w && typeof w.id === "string" && /^[a-f0-9]{16}$/.test(w.id) && Number.isFinite(w.measuredAt)
      && (w.level === "warning" || w.level === "critical")
      && (w.renewsAt === null || Number.isFinite(w.renewsAt)))) throw new Error("Invalid usage hook state");
  return value;
}

function prune(dir: string, current: string) {
  const now = Date.now();
  for (const entry of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.(json|lock|tmp)$/.test(entry)) continue;
    const file = join(dir, entry);
    if (file === current) continue;
    const maxAge = entry.endsWith(".json") ? MAX_STATE_AGE_MS : LOCK_AGE_MS;
    try {
      if (now - statSync(file).mtimeMs > maxAge) rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function tellUsage(dir: string, key: string, windows: Window[], expired: () => boolean, print: (line: string) => Promise<void>): Promise<void> {
  const path = join(dir, `${key}.json`);
  const lock = join(dir, `${key}.lock`);
  const temp = join(dir, `${key}.tmp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  prune(dir, path);
  // A second hook for the same session can return silently while the first writes its state.
  const fd = openSync(lock, "wx", 0o600);
  const release = () => {
    closeSync(fd);
    rmSync(temp, { force: true });
    rmSync(lock, { force: true });
  };
  // The deadline can end the process while stdout is still draining.
  const releaseOnExit = () => { try { release(); } catch { /* a later hook can prune abandoned files */ } };
  process.once("exit", releaseOnExit);
  try {
    const before = storedState(path);
    const warnings = new Map(before.warnings.map(w => [w.id, w]));
    const renewed: Window[] = [], tighter: Window[] = [];
    let changed = false;
    for (const window of labelWindows(windows)) {
      const { id, level, renewsAt, leftPercent, measuredAt, stale } = window;
      if (measuredAt === null || level === null || leftPercent === null) continue;
      const previous = warnings.get(id);
      if (previous && measuredAt < previous.measuredAt) continue;
      const newCycle = previous?.renewsAt != null && renewsAt !== null
        && measuredAt >= previous.renewsAt && renewsAt > previous.renewsAt;
      if (newCycle) {
        if (stale) continue;
        renewed.push(window);
        warnings.delete(id);
        if (level !== "ok") warnings.set(id, { id, level, renewsAt, measuredAt });
        changed = true;
      } else if (!stale && level === "ok" && previous && (previous.renewsAt === null || renewsAt === null)) {
        warnings.delete(id);
        changed = true;
      } else if (level !== "ok" && rank[level] > (previous ? rank[previous.level] : 0)) {
        tighter.push(window);
        warnings.set(id, { id, level, renewsAt, measuredAt });
        changed = true;
      }
    }
    const parts = [
      ...(tighter.length ? [`Usage: ${tighter.map(windowWords).join(" ")}`] : []),
      ...(renewed.length ? [`Usage renewed: ${renewed.map(windowWords).join(" ")}`] : []),
    ];
    if (!changed || expired()) return;
    rmSync(temp, { force: true });
    writeFileSync(temp, JSON.stringify({ warnings: [...warnings.values()] }), { flag: "wx", mode: 0o600 });
    if (expired()) return;
    if (parts.length) await print(parts.join(" "));
    if (!expired()) renameSync(temp, path);
  } finally {
    process.off("exit", releaseOnExit);
    release();
  }
}

export async function usageHook(env: AgentEnv, input: () => Promise<string>, signal: AbortSignal, expired: () => boolean,
  print: (line: string) => Promise<void>): Promise<void> {
  const request = JSON.parse(await input()) as { session_id?: unknown; hook_event_name?: unknown };
  if (typeof request.session_id !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(request.session_id)
    || (request.hook_event_name !== "SessionStart" && request.hook_event_name !== "UserPromptSubmit")) return;

  const settings = agentSettingsIo(env, undefined, () => {});
  const resolved = await withAgentSettings(env, settings, { skip: ["node"], fillLane: true });
  const hub = resolved.MORNDO_HUB?.replace(/\/+$/, "");
  const token = resolved.MORNDO_AGENT_TOKEN;
  const lane = resolved.MORNDO_LANE?.trim();
  if (!hub || !token || !lane || expired()) return;
  const response = await fetch(`${hub}${USAGE_PATH}`, {
    signal, headers: {
      authorization: `Bearer ${token}`, "x-morndo-lane": lane, "x-morndo-session": request.session_id,
      ...(resolved.MORNDO_ACCOUNT ? { "x-morndo-account": resolved.MORNDO_ACCOUNT } : {}),
    },
  });
  if (!response.ok) return;
  const usage = LaneUsage.parse(await response.json());
  if (!usage.known || expired()) return;

  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(settings.home, ".local", "state");
  const key = createHash("sha256").update(JSON.stringify([hub, lane, request.session_id, usage.seat])).digest("hex");
  await tellUsage(join(state, "morndo", "usage-hook"), key, usage.windows, expired, print);
}
