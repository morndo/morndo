import type { LaneUsage } from "@morndo/protocol";

export const USAGE_PATH = "/api/agent/usage/mine";

const localTime = (at: number) => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

type Window = LaneUsage["windows"][number];

export function labelWindows(windows: Window[]): Window[] {
  const counts = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const { title } of windows) counts.set(title, (counts.get(title) ?? 0) + 1);
  return windows.map(window => {
    const { title } = window;
    if (counts.get(title) === 1) return window;
    const number = (numbers.get(title) ?? 0) + 1;
    numbers.set(title, number);
    return { ...window, title: `${title} (${number})` };
  });
}

export function windowWords(window: Window): string {
  if (window.leftPercent === null) return `${window.title} unknown.`;
  const left = Number(window.leftPercent.toFixed(1));
  const renews = window.renewsAt === null ? "" : ` (renews ${localTime(window.renewsAt)})`;
  const stale = window.stale && window.measuredAt !== null ? `, last read ${localTime(window.measuredAt)}` : "";
  return `${window.title} ${left}% left${stale}${renews}.`;
}

export function usageLines(usage: LaneUsage): string[] {
  if (!usage.known) return [usage.reason === "ambiguous"
    ? "Usage is unknown because the lane's account is ambiguous."
    : "Usage is unknown for this lane."];
  const lines = [labelWindows(usage.windows).map(windowWords).join(" ") || "Usage is unknown for this lane."];
  if (usage.backAt !== undefined) {
    lines.push(usage.backAt === null ? "Usage is blocked. The back time is unknown." : `Usage is blocked until ${localTime(usage.backAt)}.`);
  }
  return lines;
}
