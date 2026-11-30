// An exact label and a label that redacts to the same text are one set of candidates (web slice round 09).
// Two or more are a collision. The assignment is made up.
import { expect, it } from "vitest";
import { redactKeyMaterial } from "@morndo/protocol";
import { restoreSessionAnswer, sessionAskOf } from "../src/application/session-asks.ts";

const AT = "2026-11-29T06:00:00.000Z";
const ORIGINAL = "API_TOKEN=abc123literal";

function ask(questions: { question: string; labels: string[] }[]) {
  const parsed = sessionAskOf({
    actionId: "a1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "toolu_a1",
    input: {}, requestedAt: AT,
    questions: questions.map(q => ({ question: q.question, options: q.labels.map(label => ({ label })), multiSelect: false })),
  });
  if (!parsed) throw new Error("the ask did not parse");
  return parsed;
}

it("refuses a choice when the shown text matches a literal label and the original", () => {
  const shown = redactKeyMaterial(ORIGINAL);
  expect(shown).not.toBe(ORIGINAL);
  const result = restoreSessionAnswer(
    ask([{ question: "Which copy should I keep?", labels: [shown, ORIGINAL] }]),
    { kind: "answers", answers: { "Which copy should I keep?": shown } },
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toMatch(/look the same once hidden text is removed/);
  expect(result.message).not.toContain("abc123literal");
});

it("refuses a question key when the shown text matches a literal question and the original", () => {
  const shown = redactKeyMaterial(ORIGINAL);
  const result = restoreSessionAnswer(
    ask([{ question: shown, labels: ["the sample vault"] }, { question: ORIGINAL, labels: ["the other vault"] }]),
    { kind: "answers", answers: { [shown]: "the sample vault" } },
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toMatch(/look the same once hidden text is removed/);
  expect(result.message).not.toContain("abc123literal");
});
