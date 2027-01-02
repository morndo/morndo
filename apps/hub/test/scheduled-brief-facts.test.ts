import { expect, it } from "vitest";
import { scheduledFacts } from "../src/application/scheduled-brief-facts.ts";
import type { EscalationView } from "../src/application/escalation-service.ts";

it("names the calendar day and time in the workspace zone for due and put-off work", () => {
  const now = Date.parse("2026-12-30T23:15:00Z");
  const dates = ["2026-12-31T14:00:00Z", "2027-01-01T08:00:00Z", "2027-01-08T14:00:00Z", "2027-01-18T08:00:00Z"];
  const asks = dates.map((date, index) => ({
    id: `sample-${index}`, version: "sample-version", title: `Check sample ${index}`,
    asker: { name: "Sample manager", workerId: null }, decision: null,
    deadline: index === 3 ? null : Date.parse(date), status: "open", answerable: null, need: "time", options: [],
  }) as unknown as EscalationView);
  const facts = scheduledFacts({ overnightSinceAt: 0, topics: [], laneTopic: () => null }, asks,
    ask => ask === asks[3] ? Date.parse(dates[3]!) : null, 0, now, "Europe/Berlin", () => undefined);
  expect(facts.map(fact => fact.text)).toEqual([
    "Open: Check sample 0, due today 15:00",
    "Open: Check sample 1, due tomorrow 09:00",
    "Open: Check sample 2, due Friday 8 January 15:00",
    "Put off until Monday 18 January 09:00: Check sample 3",
  ]);
});
