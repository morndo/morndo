import { zonedClock } from "@morndo/domain";

export const briefHour = (at: number, zone: string): string => {
  const { hour, minute } = zonedClock(at, zone);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

function localDay(at: number, zone: string): number {
  const { year, month, day } = zonedClock(at, zone);
  return Date.UTC(year, month - 1, day);
}

export function factTime(at: number, now: number, zone: string): string {
  const delta = localDay(at, zone) - localDay(now, zone);
  const day = delta === 0 ? "today" : delta === 86_400_000 ? "tomorrow" :
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long" }).format(at);
  return `${day} ${briefHour(at, zone)}`;
}

export function briefSince(at: number, due: number, zone: string): string {
  const delta = localDay(due, zone) - localDay(at, zone);
  const day = delta === 0 ? "" : delta === 86_400_000 ? "yesterday " :
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long" }).format(at) + " ";
  return day + briefHour(at, zone);
}
