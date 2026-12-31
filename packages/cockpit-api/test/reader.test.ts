import { expect, it } from "vitest";
import { loadFixtures } from "../src/fixtures.ts";
import { parseFeedFrame, parseResponse, validate } from "../src/index.ts";

/** The same record from a writer that leaves out what it has no value for. */
function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (item === null ? [] : [[key, withoutNulls(item)]])));
}

it("keeps the hub strict and maps new event and enum values for installed readers", () => {
  const at = "2026-11-16T08:45:00+01:00";
  const frame = { seq: 4, at, type: "future.updated", payload: "new" };
  expect(validate("FeedEvent", frame).ok).toBe(false);
  expect(validate("Event", { type: "Unknown" }).ok).toBe(false);
  expect(validate("DecisionState", "unknown").ok).toBe(false);
  expect(parseFeedFrame(frame)).toEqual({ ok: true, value: { seq: 4, at, type: "unknown" } });
  expect(parseFeedFrame({ ...frame, seq: "4" }).ok).toBe(false);
  expect(parseFeedFrame({ seq: 4, at, type: "decision.changed" }).ok).toBe(false);
  const decision = { seq: 4, at, type: "decision.changed", decisionId: "d1", state: "paused", details: true };
  expect(parseFeedFrame(decision)).toEqual({ ok: true, value: { ...decision, state: "unknown" } });
  expect(parseResponse("DecisionState", 6).ok).toBe(false);
  expect(parseResponse("DecisionState", "paused")).toEqual({ ok: true, value: "unknown" });
  expect(parseFeedFrame({ type: "feed.reset" })).toEqual({ ok: true, value: { type: "feed.reset" } });
});

it("reads comparison sides with and without a figure", () => {
  for (const side of [{ kind: "text", text: "Open" },
    { kind: "picture", id: "dot", caption: "Status", alt: "One dot", width: 1, height: 1 }]) {
    expect(validate("DecisionSide", { ...side, figure: { note: "Missing value" } }).ok).toBe(false);
    for (const fields of [{}, { figure: { value: "30" } }, { figure: { value: "30", note: "Trial" } }]) {
      const sample = { ...side, ...fields };
      expect(validate("DecisionSide", sample).ok).toBe(true);
      expect(parseResponse("DecisionSide", sample)).toMatchObject({ ok: true, value: sample });
    }
  }
});

it("skips a new decision block and a new side while retaining the other words", () => {
  const copy = { kind: "copy", title: "Receipt", text: "  **Two** days  " };
  const newer = { kind: "later", value: 7 };
  expect(parseResponse("DecisionBlock", copy)).toMatchObject({ ok: true, value: copy });
  for (const shape of ["DecisionBlock", "DecisionSide"]) {
    expect(validate(shape, newer).ok).toBe(false);
    expect(parseResponse(shape, newer)).toEqual({ ok: true, value: { kind: "unknown" } });
  }
});

// An older hub leaves out a nullable field that a later minor added. The Rust reader takes it as null, so this one does.
it("reads an absent nullable field as null, in every view", () => {
  let left = 0;
  for (const module of ["gtm", "dev"]) {
    for (const { path, definition, value } of loadFixtures(module)) {
      const older = withoutNulls(value);
      if (JSON.stringify(older) !== JSON.stringify(value)) left += 1;
      const read = parseResponse(definition, older);
      expect(read.ok, `${module}/${path}`).toBe(true);
      // A field that need not be there stays absent, which says the same as null.
      expect(withoutNulls(read), `${module}/${path}`).toEqual(withoutNulls(parseResponse(definition, value)));
    }
  }
  expect(left).toBeGreaterThan(20);
});

it("still refuses an absent field that cannot be null, and the hub's own check stays strict", () => {
  const brief = loadFixtures("gtm").find(file => file.definition === "BriefView")?.value as Record<string, unknown>;
  const { openCount: _count, ...noCount } = brief;
  expect(parseResponse("BriefView", noCount).ok).toBe(false);
  const { inWorks: _works, ...noWorks } = brief;
  expect(parseResponse("BriefView", noWorks).ok).toBe(true);
  expect(validate("BriefView", noWorks).ok).toBe(false);
});

it("leaves an absent field that is not required absent", () => {
  expect(parseResponse("LayoutPatch", {})).toEqual({ ok: true, value: {} });
});
