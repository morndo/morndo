import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { LaneUsage } from "@morndo/protocol";
import { agentSettingsIo, withAgentSettings, type AgentEnv } from "@morndo/service-kit";
import { USAGE_PATH, windowWords } from "./usage.ts";

export const USAGE_HOOK_MS = 2000;
const MAX_STATE_AGE_MS = 30 * 24 * 3_600_000;
const LOCK_AGE_MS = 60_000;
const rank = { ok: 0, warning: 1, critical: 2 };
type Window = LaneUsage["windows"][number];
type Warning = { title: string; level: "warning" | "critical"; renewsAt: number | null };
type State = { measuredAt: number; warnings: Warning[] };

function storedState(path: string): State {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { measuredAt: 0, warnings: [] };
    throw error;
  }
  const value = JSON.parse(text) as State | null;
  if (!value || !Number.isFinite(value.measuredAt) || !Array.isArray(value.warnings)
    || !value.warnings.every(w => w && typeof w.title === "string" && (w.level === "warning" || w.level === "critical")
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

function contextLine(dir: string, key: string, usage: LaneUsage, expired: () => boolean): string | null {
  const { measuredAt } = usage;
  if (!usage.known || measuredAt === null) return null;
  const path = join(dir, `${key}.json`);
  const lock = join(dir, `${key}.lock`);
  const temp = join(dir, `${key}.tmp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  prune(dir, path);
  // A second hook for the same session can return silently while the first writes its state.
  const fd = openSync(lock, "wx", 0o600);
  try {
    const before = storedState(path);
    if (measuredAt < before.measuredAt) return null;
    const warnings = new Map(before.warnings.map(w => [w.title, w]));
    const renewed: Window[] = [], tighter: Window[] = [];
    for (const window of usage.windows) {
      const { title, level, renewsAt, leftPercent } = window;
      if (level === null || leftPercent === null) continue;
      const previous = warnings.get(title);
      if (previous?.renewsAt != null && !usage.stale && renewsAt !== null
        && measuredAt >= previous.renewsAt && renewsAt > previous.renewsAt) {
        renewed.push(window);
        warnings.delete(title);
        if (level !== "ok") warnings.set(title, { title, level, renewsAt });
      } else if (level !== "ok" && rank[level] > (previous ? rank[previous.level] : 0)) {
        tighter.push(window);
        warnings.set(title, { title, level, renewsAt });
      }
    }
    const parts = [
      ...(tighter.length ? [`Usage: ${tighter.map(windowWords).join(" ")}`] : []),
      ...(renewed.length ? [`Usage renewed: ${renewed.map(windowWords).join(" ")}`] : []),
    ];
    if (!parts.length || expired()) return null;
    rmSync(temp, { force: true });
    writeFileSync(temp, JSON.stringify({ measuredAt, warnings: [...warnings.values()] }), { flag: "wx", mode: 0o600 });
    if (expired()) return null;
    renameSync(temp, path);
    return parts.join(" ");
  } finally {
    closeSync(fd);
    rmSync(temp, { force: true });
    rmSync(lock, { force: true });
  }
}

export async function usageHook(env: AgentEnv, input: () => Promise<string>, signal: AbortSignal, expired: () => boolean): Promise<string | null> {
  const request = JSON.parse(await input()) as { session_id?: unknown; hook_event_name?: unknown };
  if (typeof request.session_id !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(request.session_id)
    || (request.hook_event_name !== "SessionStart" && request.hook_event_name !== "UserPromptSubmit")) return null;

  const settings = agentSettingsIo(env, undefined, () => {});
  const resolved = await withAgentSettings(env, settings, { skip: ["node"], fillLane: true });
  const hub = resolved.MORNDO_HUB?.replace(/\/+$/, "");
  const token = resolved.MORNDO_AGENT_TOKEN;
  const lane = resolved.MORNDO_LANE?.trim();
  if (!hub || !token || !lane || expired()) return null;
  const response = await fetch(`${hub}${USAGE_PATH}`, {
    signal, headers: {
      authorization: `Bearer ${token}`, "x-morndo-lane": lane, "x-morndo-session": request.session_id,
      ...(resolved.MORNDO_ACCOUNT ? { "x-morndo-account": resolved.MORNDO_ACCOUNT } : {}),
    },
  });
  if (!response.ok) return null;
  const usage = LaneUsage.parse(await response.json());
  if (expired()) return null;

  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(settings.home, ".local", "state");
  const key = createHash("sha256").update(JSON.stringify([hub, lane, request.session_id])).digest("hex");
  return contextLine(join(state, "morndo", "usage-hook"), key, usage, expired);
}
