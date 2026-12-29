import { describe, expect, it } from "vitest";
import { loadFixtures, validate, type DecisionView } from "../src/index.ts";

describe("decision options (1.15.0)", () => {
  const view = loadFixtures("gtm").find(file => file.path.endsWith("decisions/d1.json"))!.value as DecisionView;

  it("reads a 1.14.0 decision, which has neither options nor canUndo", () => {
    const { options: _options, canUndo: _canUndo, ...older } = view;
    expect(validate("DecisionView", older).ok).toBe(true);
  });

  it("chooses an option by a key of 1 to 200 characters", () => {
    const choose = { type: "decision.choose", decisionId: "d1", option: "half" };
    expect(validate("Command", choose).ok).toBe(true);
    for (const option of ["", "a".repeat(201), undefined]) expect(validate("Command", { ...choose, option }).ok).toBe(false);
  });
});

it("reads 1.15 decisions and checks each section of a 1.16 decision", () => {
  const view = loadFixtures("gtm").find(file => file.path.endsWith("decisions/d1.json"))!.value as DecisionView;
  const { sections: _, blocks: _blocks, contextKind: _kind, ...older } = view;
  expect(validate("DecisionView", older).ok).toBe(true);
  expect(validate("DecisionView", { ...older, sections: [{ title: "Details", text: "**Two** days" }] }).ok).toBe(true);
  expect(validate("DecisionView", { ...older, sections: [{ title: "Details" }] }).ok).toBe(false);
});

it("checks each declared context format", () => {
  expect(validate("DecisionContextKind", "markdown").ok).toBe(true);
  expect(validate("DecisionContextKind", "screen").ok).toBe(true);
});

it("reads 1.16 text and 1.17 pictures, including mixed sides", () => {
  const view = loadFixtures("gtm").find(f => f.path.endsWith("decisions/d1.json"))!.value;
  const text = { kind: "text", text: "One stop" };
  const picture = { kind: "picture", id: "stop", caption: "Fewer stops", alt: "Two stops", width: 400, height: 200 };
  const pair = { kind: "comparison", today: text, after: text };
  for (const blocks of [[pair], [picture, { ...pair, today: picture }]]) {
    expect(validate("DecisionView", { ...view as DecisionView, blocks }).ok).toBe(true);
  }
  expect(validate("DecisionBlock", { ...picture, alt: undefined }).ok).toBe(false);
});
