import type { LaneState } from "@morndo/cockpit-api";
import { createHash } from "node:crypto";

const ID_MAX = 200;
const HASH_HEX = 8;

// Lowercased, every character outside the cockpit id alphabet becomes a dash, then a short hash of the
// original worker id. The hash keeps two worker ids apart when their slugs match, and the hash stays on
// the end so a very long worker id still fits in 200 characters.
export function cockpitLaneId(workerId: string): string {
  const slug = workerId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  const hash = createHash("sha256").update(workerId).digest("hex").slice(0, HASH_HEX);
  const tail = `-${hash}`;
  const head = (slug.length > 0 ? slug : "l").slice(0, ID_MAX - tail.length).replace(/^-+/, "") || "l";
  return `${head}${tail}`;
}

// The roster only. Offline wins over an open ask, and an open ask wins over a working pane.
export function stateWord(lane: { offline: boolean; needsYou: boolean; state: "active" | "quiet" }): "offline" | "needs you" | "working" | "idle" {
  if (lane.offline) return "offline";
  if (lane.needsYou) return "needs you";
  if (lane.state === "active") return "working";
  return "idle";
}

export function laneState(lane: { offline: boolean; needsYou: boolean; state: "active" | "quiet" }): LaneState {
  if (lane.offline) return "parked";
  // "warn" is the waiting mark the Mac app draws. "next" is "Up next", which that mark is not.
  if (lane.needsYou) return "warn";
  if (lane.state === "active") return "ok";
  return "idle";
}

export function officeNameOf(configured: string | null, host: string): string {
  const name = configured?.trim() ?? "";
  return name.length > 0 ? name : host;
}

// The principal's name on the workspace. The configured office name, or You when none is set. Never the host name.
export function principalName(configured: string | null): string {
  const name = configured?.trim() ?? "";
  return name.length > 0 ? name : "You";
}

// The time_zone setting, or UTC when it is missing or blank.
export function timeZoneOf(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "UTC";
}

export function stamp(ms: number): string {
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}
