// The fleet's router checks session.item with the same item-id rule as the node. A daemon id with a colon is
// an argument, not bad_args, and the item that comes back keeps that id.
import { describe, expect, it } from "vitest";
import { socketRequest } from "../src/adapters/socket-request.ts";
import { startTestFleet } from "./helpers/fleet.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const SHAPES = ["msg_011Ch4kLm9Qp:1", "result:toolu_01TabcDEF", "user:1-109646"];

describe("session.item ids at the fleet", () => {
  it("routes the daemon's item ids and returns the item under that id", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.item"] });
    agent.answer = req => {
      const itemId = (req.args as { itemId?: string }).itemId ?? "";
      return { ok: true, result: { item: { itemId, kind: "user", text: "whole" } } };
    };
    for (const itemId of SHAPES) {
      const res = await socketRequest(fleet.config.socketPath, "POST", "/v1/op", {
        node: "pc", op: "session.item", args: { as: { personId: "ada-lane" }, sessionId: SID, itemId },
      });
      expect(res?.body, itemId).toMatchObject({ ok: true, result: { item: { itemId, kind: "user", text: "whole" } } });
    }
    expect(agent.reqs.map(r => (r.args as { itemId?: string }).itemId)).toEqual(SHAPES);
  });

  it("refuses an item id with a control character before it asks the node", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.item"] });
    const res = await socketRequest(fleet.config.socketPath, "POST", "/v1/op", {
      node: "pc", op: "session.item", args: { as: { personId: "ada-lane" }, sessionId: SID, itemId: "user:1\n" },
    });
    expect(res?.body).toMatchObject({ ok: false, error: { code: "bad_args", executed: "no" } });
    expect(agent.reqs).toHaveLength(0);
  });
});
