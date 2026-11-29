// session.item is how an approver reads a cut tool call whole. The result must keep every field the daemon sent,
// including a toolUse's input and a toolResult's text, not only itemId and kind.
import { describe, expect, it } from "vitest";
import { socketRequest } from "../src/adapters/socket-request.ts";
import { startTestFleet } from "./helpers/fleet.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const CONTENT = "y".repeat(200_000);

const TOOL_USE = {
  itemId: "result:toolu_01TabcDEF",
  kind: "toolUse",
  toolName: "Write",
  toolUseId: "toolu_01TabcDEF",
  parentToolUseId: null,
  truncated: false,
  input: { path: "/tmp/note.txt", content: CONTENT },
};

const TOOL_RESULT = {
  itemId: "user:1-109646",
  kind: "toolResult",
  toolUseId: "toolu_01TabcDEF",
  parentToolUseId: null,
  text: "wrote it",
  isError: false,
  truncated: false,
};

describe("session.item keeps the daemon's item", () => {
  it("returns a toolUse, including a large input, and a toolResult, with every field", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.item"] });
    const items = new Map<string, unknown>([[TOOL_USE.itemId, TOOL_USE], [TOOL_RESULT.itemId, TOOL_RESULT]]);
    agent.answer = req => ({ ok: true, result: { item: items.get((req.args as { itemId?: string }).itemId ?? "") } });
    for (const item of [TOOL_USE, TOOL_RESULT]) {
      const res = await socketRequest(fleet.config.socketPath, "POST", "/v1/op", {
        node: "pc", op: "session.item", args: { as: { personId: "ada-lane" }, sessionId: SID, itemId: item.itemId },
      });
      expect(res?.body, item.kind).toMatchObject({ ok: true });
      const body = res?.body as { result?: { item?: unknown } };
      expect(body.result?.item, item.kind).toEqual(item);
    }
  });
});
