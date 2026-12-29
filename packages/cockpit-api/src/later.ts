import { utcAtLocal, zonedClock } from "@morndo/domain";
import type { DecisionView, Event } from "./generated.ts";

type Offer = NonNullable<DecisionView["laterChoices"]>[number];
type Choice = Offer["choice"];
type Terms = { deadline: number | null; minutes: number | null };

const MINUTE = 60_000;
const MINIMUM = 5 * MINUTE;
const presets = [
  ["hour", "In an hour"], ["evening", "This evening"], ["morning", "Tomorrow morning"],
] as const;
const day = (date: Date) => date.toISOString().slice(0, 10);

export function laterTimes(ask: Terms, now: number, zone: string) {
  const local = zonedClock(now, zone);
  const localDay = (parts: Pick<typeof local, "year" | "month" | "day">, offset = 0) =>
    day(new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset)));
  const first = localDay(local, 1);
  const morning = (date: string) => {
    const [year, month, dayOfMonth] = date.split("-").map(Number);
    return utcAtLocal(year!, month!, dayOfMonth!, 9, zone);
  };
  const latest = ask.deadline === null ? Infinity : ask.deadline - Math.max(15, ask.minutes ?? 0) * MINUTE;
  let last = localDay(local, 90);
  if (latest < morning(last)) {
    const cutoff = zonedClock(latest, zone);
    const cutoffDay = localDay(cutoff);
    last = morning(cutoffDay) <= latest ? cutoffDay : localDay(cutoff, -1);
  }
  const dates = first <= last && latest - now >= MINIMUM ? { first, last } : null;
  const offered = {
    hour: now + 60 * MINUTE,
    evening: utcAtLocal(local.year, local.month, local.day, 18, zone),
    morning: morning(first),
  };
  const resolve = (choice: Choice): number | null => {
    let desired: number;
    if (choice.kind === "date") {
      const parsed = new Date(choice.date + "T00:00:00Z");
      if (dates === null || choice.date < dates.first || choice.date > dates.last || !Number.isFinite(parsed.getTime()) || day(parsed) !== choice.date) return null;
      desired = morning(choice.date);
    } else {
      desired = offered[choice.kind];
    }
    const until = Math.min(desired, latest);
    return until - now >= MINIMUM ? until : null;
  };
  return { dates, offered, resolve };
}

export function laterOffers(ask: Terms, now: number, zone: string): Pick<DecisionView, "laterChoices" | "laterDates"> {
  const { dates, offered, resolve } = laterTimes(ask, now, zone);
  const sent = new Set<number>();
  return {
    laterChoices: presets.flatMap(([kind, label]) => {
      const choice = { kind };
      const until = resolve(choice);
      if (until === null || sent.has(until)) return [];
      sent.add(until);
      return [{ choice, label: until < offered[kind] ? "Before it is due" : label, until: new Date(until).toISOString() }];
    }),
    laterDates: dates,
  };
}

export function laterEvents(ids: readonly string[]): Event[] {
  return ids.length === 0 ? [] : [...ids.map(decisionId => ({ type: "decision.changed" as const, decisionId, state: "open" as const })), { type: "brief.changed" }];
}
