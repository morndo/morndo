// A session ask does not open a relay to restate itself (web slice round 10). A relay that never comes live
// would wait forever, and a message sent while the ask is open cannot arrive until the ask is answered.
import { expect, it } from "vitest";
import type { DecisionItem } from "../src/lib/desktop/decisions.ts";
import { askForBrief } from "../src/lib/ask-brief.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const WORKER = `harbor.session.${SESSION}`;
const CLOCK = "2026-11-30T06:00:00.000Z";

it("does not open a relay or queue a send for a session ask", async () => {
  let opened = 0;
  const queued: unknown[] = [];
  const previous = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  class FakeSocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() {
      opened += 1;
      setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
    }
    send(data: string) {
      const frame = JSON.parse(data) as { id?: number; method?: string };
      const result = frame.method === "initialize"
        ? { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } }
        : frame.method === "session.subscribe"
          ? { mode: "snapshot", nextSeq: 1, snapshot: {
            session: { sessionId: SESSION, title: "Harbour notes", cwd: "/work/demo", engine: "claude", state: "waiting", createdAt: CLOCK, lastSeq: 0, pendingActions: 0 },
            items: [], pendingActions: [],
          } }
          : { ok: true };
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) });
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  Object.assign(globalThis, { WebSocket: FakeSocket, location: { href: "http://127.0.0.1:9/" } });
  try {
    const item = { id: "q-brief", asker: { kind: "worker", name: "Claude", workerId: WORKER } } as DecisionItem;
    const outcome = await askForBrief(item, [], async command => { queued.push(command); }, async () => null);
    expect(opened, "a session ask must not open a relay that can wait forever").toBe(0);
    expect(queued).toEqual([]);
    expect(outcome.ok).toBe(false);
  } finally {
    Object.assign(globalThis, { WebSocket: previous, location: previousLocation });
  }
});
