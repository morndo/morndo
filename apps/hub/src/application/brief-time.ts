import { zonedClock } from "@morndo/domain";

const DAY = 86_400_000;

export const briefHour = (at: number, zone: string): string => {
  const { hour, minute } = zonedClock(at, zone);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

function localDay(at: number, zone: string): number {
  const { year, month, day } = zonedClock(at, zone);
  return Date.UTC(year, month - 1, day);
}

function calendarDate(at: number, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long" }).format(at);
}

export function factTime(at: number, now: number, zone: string): string {
  const delta = localDay(at, zone) - localDay(now, zone);
  const day = delta === 0 ? "today" : delta === DAY ? "tomorrow" : calendarDate(at, zone);
  return `${day} ${briefHour(at, zone)}`;
}

export function briefSince(at: number, due: number, zone: string): string {
  const delta = localDay(due, zone) - localDay(at, zone);
  const hour = briefHour(at, zone);
  if (delta === 0) return hour;
  if (delta === DAY) return `yesterday ${hour}`;
  if (delta >= 7 * DAY) return `${calendarDate(at, zone)}, ${hour}`;
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long" }).format(at);
  return `${weekday} ${hour}`;
}
