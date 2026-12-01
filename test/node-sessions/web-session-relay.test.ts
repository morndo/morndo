import { expect, it } from "vitest";
import { once } from "node:events";
import { WebSocket } from "ws";
import { frameText } from "../../apps/hub/test/http-crash-fixture.ts";
import { ORIGIN } from "../../apps/hub/test/inprocess-hub.ts";
import type { EventEnvelope, SessionSnapshot } from "@morndo/session-api";
import { startRig, type HubRig } from "./hub-relay-rig.ts";

const relayModule = "../../apps/web/src/lib/session/relay.ts";

it("takes a web snapshot and replays exactly the events missed across a cookie-authenticated relay connection", async () => {
  const { SessionRelay } = await import(relayModule) as typeof import("../../apps/web/src/lib/session/relay.ts");
  const rig = await startRig();
  let hub: HubRig | undefined;
  let client: InstanceType<typeof SessionRelay> | undefined;
  const allowReconnect = Promise.withResolvers<void>();
  try {
    const lane = await rig.session("workshop", { prompt: "record the sample note" });
    const turned = (text: string) => rig.until(`the finished turn for ${text}`, async () => {
      const items = await rig.history(lane.sessionId);
      const info = await rig.info(lane.sessionId);
      return info?.state === "idle" && items.some(item => item.kind === "assistant" && item.text === text) ? info : null;
    });
    await turned("echo: record the sample note");
    const hr = hub = await rig.hub();
    const probe = await hr.relay({ cookie: true });
    await probe.initialize();
    expect(await hr.live(probe, lane.sessionId)).toBe(true);
    probe.stop();

    const snapshots: SessionSnapshot[] = [];
    const events: EventEnvelope[] = [];
    const received: number[] = [];
    const sockets: WebSocket[] = [];
    const subscriptions: unknown[] = [];
    const url = new URL("/api/cockpit/sessions", hr.hub.base);
    url.protocol = "ws:";
    client = new SessionRelay({
      sessionId: lane.sessionId,
      onStatus: () => {},
      onSnapshot: snapshot => snapshots.push(snapshot),
      onEvent: event => events.push(event),
      connect: handlers => {
        const ws = new WebSocket(url, { headers: { cookie: `__Host-morndo=${hr.secret}`, origin: ORIGIN } });
        sockets.push(ws);
        const ready = sockets.length === 1 ? Promise.resolve() : allowReconnect.promise;
        ws.on("open", () => { void ready.then(() => { if (ws.readyState === WebSocket.OPEN) handlers.open(); }); });
        ws.on("error", () => {});
        ws.on("message", data => {
          const raw = frameText(data);
          const frame = JSON.parse(raw) as { method?: string; params?: { seq: number } };
          if (frame.method === "session.event" && frame.params) received.push(frame.params.seq);
          handlers.message(raw);
        });
        ws.on("close", handlers.close);
        return {
          close: () => ws.terminate(),
          send(data) {
            const call = JSON.parse(data) as { method: string; params: unknown };
            if (call.method === "session.subscribe") subscriptions.push(call.params);
            ws.send(data);
          },
        };
      },
    });
    client.start();
    const snapshot = await rig.until("the web client's first snapshot", () => snapshots[0]);
    expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: "assistant", text: "echo: record the sample note" }));
    const fromSeq = snapshot.session.lastSeq + 1;
    const first = sockets[0]!;
    const disconnected = once(first, "close");
    first.terminate();
    await disconnected;
    const text = "archive the sample note";
    expect(await rig.op("session.send", { sessionId: lane.sessionId, text })).toMatchObject({ ok: true });
    const last = await turned(`echo: ${text}`);
    expect(last.lastSeq).toBeGreaterThanOrEqual(fromSeq);
    allowReconnect.resolve();
    await rig.until("the replay through the last missed event", () => received.includes(Number(last.lastSeq)));
    expect(subscriptions).toEqual([{ sessionId: lane.sessionId }, { sessionId: lane.sessionId, fromSeq }]);
    expect(snapshots).toHaveLength(1);
    expect(received).toEqual(Array.from({ length: Number(last.lastSeq) - fromSeq + 1 }, (_, i) => fromSeq + i));
    expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      type: "item.completed", item: expect.objectContaining({ kind: "assistant", text: `echo: ${text}` }),
    }) }));
  } finally {
    client?.close();
    allowReconnect.resolve();
    try { await hub?.close(); } finally { await rig.close(); }
  }
});
