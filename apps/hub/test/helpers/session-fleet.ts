// A session host behind the fleet, for a hub started with a fleet socket: one node whose session daemon is up, whose
// session.create and the other lane ops answer from memory. The fleet client's methods are spied on the prototype (the way
// cockpit-comments.test.ts does it), so no socket is opened. `restore()` ends it. Synthetic data only.
import { vi, type MockInstance } from "vitest";
import { FleetClient } from "@morndo/fleet-client";
import type { ClaudeReadiness } from "@morndo/protocol";

// `person` is the client the op was sent as: the owner's id for the owner, a member's person id for a member (A6).
export type FleetCall = { node: string; op: string; args: Record<string, unknown>; key: string | undefined; person?: string };
type Stream = Parameters<FleetClient["sessions"]>[0];

export type SessionFleet = {
  node: string;
  calls: FleetCall[];
  creates(): FleetCall[];
  /** Every session stream a follow opened, so a test can hand a snapshot to the one it wants. */
  streams: Stream[];
  /** Makes the next session.create answer as `answer`: a value (the fleet's envelope) or a promise of it. */
  onCreate(answer: (call: FleetCall) => unknown): void;
  restore(): void;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a node answers when it did not hear a create reach it: the fleet's own word that the op may have run. */
export const IN_DOUBT = { ok: false, error: { code: "internal", executed: "maybe", message: "the session daemon connection dropped" } };

export function fakeSessionFleet(o: { node?: string; sessions?: { sessionId: string; title: string }[]; claude?: ClaudeReadiness } = {}): SessionFleet {
  const node = o.node ?? "sample-node";
  const health = { sessiond: { state: "up", version: "9.9.9-test", ...(o.claude === undefined ? {} : { claude: o.claude }) } };
  const calls: FleetCall[] = [];
  const streams: Stream[] = [];
  const made = new Map<string, { sessionId: string; title: string }>();       // by the create's key: the node's done keys
  for (const seeded of o.sessions ?? []) made.set(`seeded-${seeded.sessionId}`, seeded);
  let n = 0;
  let custom: ((call: FleetCall) => unknown) | null = null;
  const spies: MockInstance[] = [];
  const row = (sessionId: string, title: string) => ({ sessionId, laneId: `${node}.session.${sessionId}`, title, engine: "claude", state: "idle", cwd: "/sample" });
  const answer = (call: FleetCall): unknown => {
    if (call.op === "session.create") {
      if (custom) { const given = custom; custom = null; return given(call); }
      const key = call.key ?? `none-${++n}`;
      let kept = made.get(key);
      if (!kept) {
        kept = { sessionId: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, title: typeof call.args.title === "string" ? call.args.title : "lane" };
        made.set(key, kept);
      }
      return { ok: true, result: { sessionId: kept.sessionId, laneId: `${node}.session.${kept.sessionId}` } };
    }
    if (call.op === "session.get") return { ok: true, result: { state: "exited" } };
    return { ok: true, result: { ok: true } };
  };
  spies.push(vi.spyOn(FleetClient.prototype, "events").mockImplementation((on, opts) => {
    queueMicrotask(() => {
      on({ t: "status", node, body: { status: "online" } });
      on({ t: "health", node, body: health });
      on({ t: "inventory", node, body: { sessions: [...made.values()].map(m => row(m.sessionId, m.title)) } });
      void opts?.onOpen?.();
    });
    return () => {};
  }));
  spies.push(vi.spyOn(FleetClient.prototype, "nodes").mockImplementation(async () => [{ name: node, status: "online", health }] as never));
  spies.push(vi.spyOn(FleetClient.prototype, "lanes").mockImplementation(async () => []));
  spies.push(vi.spyOn(FleetClient.prototype, "sessions").mockImplementation(stream => {
    streams.push(stream);
    return { close: () => {}, lastSeq: () => null };
  }));
  spies.push(vi.spyOn(FleetClient.prototype, "sessionOp").mockImplementation(async (target, op, args, opts) => {
    const call: FleetCall = { node: "node" in target ? target.node : "?", op, args: isRecord(args) ? { ...args } : {}, key: opts.key, person: opts.personId };
    calls.push(call);
    return await answer(call);
  }));
  return {
    node, calls, streams,
    creates: () => calls.filter(call => call.op === "session.create"),
    onCreate: answerWith => { custom = answerWith; },
    restore: () => { for (const spy of spies.splice(0)) spy.mockRestore(); },
  };
}
