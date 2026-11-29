// The fleet settles a request from the reassembled parts alone: the book's entry goes, the bulk lane's one slot
// frees for the next transfer, and the caller's deadline does not fire.
import { describe, expect, it, vi } from "vitest";
import type { Req } from "./helpers/fake-agent.ts";
import { startTestFleet } from "./helpers/fleet.ts";

const FILE = { bytes: "eXl5", size: 3, eof: true };

describe("a result that arrives as parts", () => {
  it("settles the request, frees the bulk slot, and does not time out", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["parts"] });
    const held: Req[] = [];
    agent.answer = req => {
      if (req.op !== "file.get") return { ok: true, result: { panes: [], invVersion: 1 } };
      held.push(req);
      return "never";
    };
    const first = fleet.connections.request("pc", "file.get", { path: "/a", offset: 0, max: 10 }, { timeoutMs: 5000 });
    const second = fleet.connections.request("pc", "file.get", { path: "/b", offset: 0, max: 10 }, { timeoutMs: 5000 });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(fleet.connections.requests.size).toBe(1);
    const req = held[0];
    if (!req) throw new Error("the first file.get was not sent");
    const message = JSON.stringify({ v: 1, t: "res", id: req.id, invVersion: 1, store: agent.store, ok: true, result: FILE });
    const mid = Math.floor(message.length / 2);
    agent.send({ v: 1, t: "part", id: req.id, n: 0, of: 2, data: message.slice(0, mid) });
    expect(fleet.connections.requests.size).toBe(1);
    expect(held).toHaveLength(1);
    agent.send({ v: 1, t: "part", id: req.id, n: 1, of: 2, data: message.slice(mid) });
    await expect(first).resolves.toMatchObject({ ok: true, result: FILE });
    expect(fleet.connections.requests.size).toBe(1);
    await vi.waitFor(() => expect(held).toHaveLength(2));
    const next = held[1];
    if (!next) throw new Error("the second file.get was not sent");
    expect(next.args).toMatchObject({ path: "/b" });
    agent.send({ v: 1, t: "res", id: next.id, invVersion: 1, store: agent.store, ok: true, result: FILE });
    await expect(second).resolves.toMatchObject({ ok: true, result: FILE });
    expect(fleet.connections.requests.size).toBe(0);
  });
});
