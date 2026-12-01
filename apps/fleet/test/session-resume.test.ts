// Hearing sessiond up again subscribes from the last delivered seq plus one on this turn, not on a timer.
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createLogger } from "../src/adapters/log.ts";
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
  it("keeps a subscription held through a repeated restart end and late frames", async () => {
    const warnings: string[] = [];
    const fleet = await startTestFleet({ log: createLogger({ level: "warn", sink: line => warnings.push(line) }) });
    const agent = await fleet.online("pc", { caps: ["sessions"] });
    const sock = await openSessions(fleet.config.socketPath);
    try {
      sock.send({ t: "sub", node: "pc", sessionId: SID });
      const frames = () => agent.inbox.map(m => m as Record<string, unknown>);
      const subId = await vi.waitFor(() => {
        const sub = frames().find(m => m.t === "session.sub");
        expect(sub?.subId).toEqual(expect.any(String));
        return sub?.subId;
      });
      const event = (id: unknown, seq: number) => agent.send({ v: 1, t: "ev.session", subId: id, seq, event: { type: "state", state: "running" } });
      const ending = { v: 1, t: "ev.session.end", subId, reason: "daemon_restart" };
      event(subId, 1);
      agent.send(ending);
      agent.send(ending);
      event(subId, 2);
      agent.send({ v: 1, t: "ev.session.snapshot", subId, snapshot: { session: { lastSeq: 3 } } });
      agent.send({ v: 1, t: "ev.health", health: health({ sessiond: { state: "up", version: "9.9.9-test" } }) });
      const resumed = await vi.waitFor(() => {
        expect(sock.received.map(m => m.seq ?? `${String(m.t)} ${String(m.reason)}`)).toEqual([1]);
        const frame = frames().find(m => m.t === "session.sub" && m.subId !== subId);
        expect(frame).toMatchObject({ t: "session.sub", sessionId: SID, fromSeq: 2 });
        return frame;
      });
      expect(frames().some(m => m.t === "session.unsub")).toBe(false);
      expect(warnings.filter(line => line.includes("ignored") && line.includes("daemon_restart"))).toHaveLength(3);
      event(resumed?.subId, 2);
      await vi.waitFor(() => expect(sock.received.map(m => m.seq)).toEqual([1, 2]));
      expect(agent.open).toBe(true);
    } finally {
      sock.close();
    }
  });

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
