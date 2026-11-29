// session.action is a read. A repeat is the action again, input included. Nothing is kept as a done key.
import { describe, expect, it } from "vitest";
import { storedOutcome } from "../src/ops/executor.ts";

describe("a stored session.action", () => {
  it("keeps the input, because a repeat runs the read again", () => {
    const action = { actionId: "act-1", kind: "tool", input: { cmd: "ls notes" }, inputSha256: "abc" };
    const kept = storedOutcome("session.action", { action }) as { action?: { input?: unknown } };
    expect(kept.action?.input).toEqual({ cmd: "ls notes" });
  });
});
