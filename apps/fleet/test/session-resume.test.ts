// Hearing sessiond up again subscribes from the last delivered seq plus one on this turn, not on a timer.
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { health } from "./helpers/fake-agent.ts";
import { startTestFleet } from "./helpers/fleet.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

function openSessions(socketPath: string): Promise<{ received: Record<string, unknown>[]; send(msg: unknown): void; close(): void }> {
  const ws = new WebSocket(`ws+unix:${socketPath}:/v1/sessions`);
  const received: Record<string, unknown>[] = [];
  ws.on("message", raw => {
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
    received.push(JSON.parse(text) as Record<string, unknown>);
  });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({
      received, send: msg => ws.send(JSON.stringify(msg)), close: () => ws.terminate(),
    }));
    ws.once("error", reject);
  });
}

describe("a session subscription after the daemon restarts", () => {
  it("subscribes from the last delivered seq plus one as soon as health says the daemon is up", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions"] });
    const sock = await openSessions(fleet.config.socketPath);
    sock.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = [...agent.inbox, ...agent.refused].map(m => m as Record<string, unknown>).find(m => m.t === "session.sub");
      if (!sub) await delay(20);
    }
    expect(sub?.subId).toEqual(expect.any(String));
    for (const seq of [1, 2, 3]) agent.send({ v: 1, t: "ev.session", subId: sub?.subId, seq, event: { type: "state", state: "running" } });
    await delay(100);
    agent.send({ v: 1, t: "ev.session.end", subId: sub?.subId, reason: "daemon_restart" });
    const before = [...agent.inbox, ...agent.refused].length;
    const heard = Date.now();
    agent.send({ v: 1, t: "ev.health", health: health({ sessiond: { state: "up", version: "9.9.9-test" } }) });
    const until = Date.now() + 1000;
    let resub: Record<string, unknown> | undefined;
    while (Date.now() < until && !resub) {
      resub = [...agent.inbox, ...agent.refused].slice(before).map(m => m as Record<string, unknown>).find(m => m.t === "session.sub");
      if (!resub) await delay(10);
    }
    expect(resub).toMatchObject({ t: "session.sub", sessionId: SID, fromSeq: 4 });
    expect(Date.now() - heard).toBeLessThan(1000);
    expect(sock.received.filter(m => m.t === "end")).toEqual([]);
    sock.close();
  });
});
