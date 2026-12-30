import type { LaneUsage } from "@morndo/protocol";

export const USAGE_PATH = "/api/agent/usage/mine";

const localTime = (at: number) => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

export function windowWords(window: LaneUsage["windows"][number]): string {
  if (window.leftPercent === null) return `${window.title} unknown.`;
  const left = Number(window.leftPercent.toFixed(1));
  const renews = window.renewsAt === null ? "" : ` (renews ${localTime(window.renewsAt)})`;
  return `${window.title} ${left}% left${renews}.`;
}

export function usageLines(usage: LaneUsage): string[] {
  const unknown = usage.reason === "ambiguous"
    ? "Usage is unknown because the lane's account is ambiguous."
    : "Usage is unknown for this lane.";
  const windows = usage.known && usage.windows.length > 0 ? usage.windows.map(windowWords).join(" ") : unknown;
  const stale = usage.stale && usage.measuredAt !== null ? ` Last reading ${localTime(usage.measuredAt)} is stale.` : "";
  const lines = [windows + stale];
  if (usage.backAt !== undefined) {
    lines.push(usage.backAt === null ? "Usage is blocked. The back time is unknown." : `Usage is blocked until ${localTime(usage.backAt)}.`);
  }
  return lines;
}
