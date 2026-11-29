// A large answer is cut into part frames in one walk. The old cut re-serialized each slice until it fit, and a
// few megabytes of text held the event loop for seconds.
import { describe, expect, it } from "vitest";
import { LIMITS } from "@morndo/protocol";
import { partDataSlices } from "../src/part-frames.ts";

describe("part frames", () => {
  it("cuts a few megabytes, quotes and CJK included, without holding the event loop", () => {
    const text = `${"quoted \\\" \\\\ ".repeat(20_000)}${"字".repeat(200_000)}`;
    const json = JSON.stringify({ item: { text } });
    const started = performance.now();
    const slices = partDataSlices(json, "item-big", LIMITS.maxMessageBytes);
    const elapsed = performance.now() - started;
    expect(slices.join("")).toBe(json);
    expect(elapsed).toBeLessThan(400);
    for (let n = 0; n < slices.length; n++) {
      const frame = JSON.stringify({ v: 1, t: "part", id: "item-big", n, of: slices.length, data: slices[n] });
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
    }
  });
});
