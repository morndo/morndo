import { expect, it } from "vitest";
import { briefView } from "../src/application/cockpit-views/brief.ts";
import type { EscalationView } from "../src/application/escalation-service.ts";

// Only what the overnight rows read of an answered question.
const answered = (title: string, shortTitle?: string) => ({
  id: "sample-ask", status: "answered", title, ...(shortTitle === undefined ? {} : { shortTitle }), asker: { kind: "manager", workerId: null },
  decision: { at: 10, choice: { kind: "option", key: "blue", label: "Use blue" } },
}) as unknown as EscalationView;

const row = (ask: EscalationView) => briefView([ask], 20, { overnightSinceAt: 0, topics: [], laneTopic: () => null }).overnight[0]?.text;

it("an answered row names the question as its card does, on one line", () => {
  expect(row(answered("Which cover should we print, the blue one or last spring's green one?", "Choose the sample cover")))
    .toBe("Answered “Choose the sample cover”: Use blue.");
  expect(row(answered("The proofs are here.\n\n  Which cover?"))).toBe("Answered “The proofs are here. Which cover?”: Use blue.");
  expect(row(answered(" \n"))).toBe("Answered a question: Use blue.");
});

it("a long question is cut to what a row shows, never inside a character", () => {
  expect(row(answered("a".repeat(140)))).toBe(`Answered “${"a".repeat(140)}”: Use blue.`);
  expect(row(answered("a".repeat(141)))).toBe(`Answered “${"a".repeat(139)}…”: Use blue.`);
  const text = row(answered("\u{1F3A8}".repeat(200)))!;
  expect(text.isWellFormed()).toBe(true);
  expect(text).toBe(`Answered “${"\u{1F3A8}".repeat(139)}…”: Use blue.`);
});
