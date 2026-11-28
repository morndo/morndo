// A result over the frame budget is its part frames and nothing else. A second res with the same id, even two
// seconds later, is another answer, and a reader that keeps the first res would take that empty one.
import { afterEach, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { restoreSessionEnv, startSessionAgent } from "./session-harness.ts";

const AS = { personId: "ada-lane" };
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  restoreSessionEnv();
});

describe("a result over the frame budget", () => {
  it("goes out as part frames only, with no res for that id", async () => {
    const w = await startSessionAgent({ caps: ["parts", "sessions"] });
    stops.push(() => w.stop());
    if (!w.daemon) throw new Error("no daemon");
    w.daemon.itemText = "y".repeat(600_000);
    const id = "r-parts";
    const from = w.fleet.received.length;
    w.fleet.send({ t: "req", id, op: "session.item", args: { as: AS, sessionId: SID, itemId: "item-1" }, timeoutMs: 8000 });
    const until = Date.now() + 4_000;
    let parts = w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "part" && m.id === id);
    while (Date.now() < until && !(parts.length > 1 && parts.length === Number(parts[0]?.of))) {
      await delay(20);
      parts = w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "part" && m.id === id);
    }
    expect(parts.length).toBeGreaterThan(1);
    await delay(2_500);
    const res = w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "res" && m.id === id);
    expect(res).toEqual([]);
    const text = [...parts].sort((a, b) => Number(a.n) - Number(b.n)).map(p => typeof p.data === "string" ? p.data : "").join("");
    const message = JSON.parse(text) as { result?: { item?: { text?: string } } };
    expect(message.result?.item?.text?.length).toBe(600_000);
  });
});
