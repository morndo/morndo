// The daemon names an item `msg_…:1`, `result:toolu_…` or `user:1-109646`. The node's CHECK must take those,
// and refuse an empty id, a control character, or one past the bound.
import { describe, expect, it } from "vitest";
import { CHECK } from "../src/ops/args.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };
const SHAPES = ["msg_011Ch4kLm9Qp:1", "result:toolu_01TabcDEF", "user:1-109646"];

describe("session.item ids at the node", () => {
  it("accepts the daemon's item ids", () => {
    for (const itemId of SHAPES) {
      expect(CHECK["session.item"]({ as: AS, sessionId: SID, itemId })).toEqual({ as: AS, sessionId: SID, itemId });
    }
  });

  it("refuses an empty item id, a control character, and one past 256 characters", () => {
    expect(CHECK["session.item"]({ as: AS, sessionId: SID, itemId: "" })).toBeNull();
    expect(CHECK["session.item"]({ as: AS, sessionId: SID, itemId: "user:1\n" })).toBeNull();
    expect(CHECK["session.item"]({ as: AS, sessionId: SID, itemId: `user:${"a".repeat(256)}` })).toBeNull();
  });
});
