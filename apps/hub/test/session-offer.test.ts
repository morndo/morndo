import { describe, expect, it } from "vitest";
import { offersStructuredLanes } from "../src/application/session-offer.ts";

describe("a structured lane", () => {
  it("is offered when the node's session daemon is up", () => {
    expect(offersStructuredLanes(null)).toBe(false);
    expect(offersStructuredLanes({})).toBe(false);
    expect(offersStructuredLanes({ sessiond: { state: "absent" } })).toBe(false);
    expect(offersStructuredLanes({ sessiond: { state: "down" } })).toBe(true);
    expect(offersStructuredLanes({ sessiond: { state: "stuck" } })).toBe(true);
    expect(offersStructuredLanes({ sessiond: { state: "up" } })).toBe(true);
  });
});
