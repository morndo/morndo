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
  const localDay = (offset: number) => day(new Date(Date.UTC(local.year, local.month - 1, local.day + offset)));
  const dates = { first: localDay(1), last: localDay(90) };
  const morning = (date: string) => {
    const [year, month, dayOfMonth] = date.split("-").map(Number);
    return utcAtLocal(year!, month!, dayOfMonth!, 9, zone);
  };
  const latest = ask.deadline === null ? Infinity : ask.deadline - Math.max(15, ask.minutes ?? 0) * MINUTE;
  const offered = {
    hour: now + 60 * MINUTE,
    evening: utcAtLocal(local.year, local.month, local.day, 18, zone),
    morning: morning(dates.first),
  };
  const resolve = (choice: Choice): number | null => {
    let desired: number;
    if (choice.kind === "date") {
      const parsed = new Date(choice.date + "T00:00:00Z");
      if (choice.date < dates.first || choice.date > dates.last || !Number.isFinite(parsed.getTime()) || day(parsed) !== choice.date) return null;
      desired = morning(choice.date);
    } else {
      desired = offered[choice.kind];
    }
    const until = Math.min(desired, latest);
    return until - now >= MINIMUM ? until : null;
  };
  return { dates, latest, resolve };
}

export function laterOffers(ask: Terms, now: number, zone: string): Pick<DecisionView, "laterChoices" | "laterDates"> {
  const { dates, latest, resolve } = laterTimes(ask, now, zone);
  return {
    laterChoices: presets.flatMap(([kind, label]) => {
      const choice = { kind };
      const until = resolve(choice);
      return until === null ? [] : [{ choice, label, until: new Date(until).toISOString() }];
    }),
    laterDates: latest - now >= MINIMUM ? dates : null,
  };
}

export function laterEvents(ids: readonly string[]): Event[] {
  return ids.length === 0 ? [] : [...ids.map(decisionId => ({ type: "decision.changed" as const, decisionId, state: "open" as const })), { type: "brief.changed" }];
}
