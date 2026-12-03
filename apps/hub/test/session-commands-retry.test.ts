// lane.file retried with the same Idempotency-Key after a create in doubt (hub relay round 08, G2; R7a): the retry goes
// to the node the first try went to, with the same arguments and key, so that node answers what became of it, and it
// never makes a lane on another node. The session lanes are a stub, scripted per call, because the paths here (a first
// node gone, the fleet refusing the retry's title as taken, a key used again for another command) need no fleet to
// show, and the rig cannot time them all; hub-relay-r08.test.ts runs the main path on the real fleet. Synthetic data.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { SessionCommands } from "../src/application/session-commands.ts";
import { CockpitCommands, type Caller } from "../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { Store } from "../src/adapters/store.ts";
import { carryOut, memoryPlaced } from "./helpers/session-execute.ts";
import type { OpOutcome, SessionLanes } from "../src/application/session-lanes.ts";

type Call = { node: string; op: string; args: Record<string, unknown>; key: string | undefined };
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const MAYBE: OpOutcome = { ok: false, code: "internal", executed: "maybe", message: "the session daemon connection dropped", rpcCode: null };
const made = (node: string, sessionId = SID): OpOutcome => ({ ok: true, result: { sessionId, laneId: `${node}.session.${sessionId}` } });

// Session lanes with hosts `hosts` (the first is lane.file's pick), answering each op with `answer`.
function lanesWith(o: { hosts: () => string[]; answer: (call: Call, n: number) => OpOutcome; named?: (node: string, title: string) => string | null }) {
  const calls: Call[] = [];
  const lanes = {
    nodeForCreate: () => o.hosts()[0] ?? null,
    claudeReadiness: () => "unknown",
    isHost: (node: string) => o.hosts().includes(node),
    titles: () => [],
    registeredNames: async () => [],
    laneNamed: async (node: string, title: string) => o.named?.(node, title) ?? null,
    noteCreated: (_node: string, result: unknown) => (typeof result === "object" && result !== null && "laneId" in result ? String((result as { laneId: unknown }).laneId) : null),
    op: async (node: string, op: string, args: Record<string, unknown>, opts: { key?: string } = {}) => {
      const call = { node, op, args, key: opts.key };
      calls.push(call);
      return o.answer(call, calls.length);
    },
  };
  return { lanes: lanes as unknown as SessionLanes, calls };
}

const FILE = { type: "lane.file", text: "Check the queue.", engine: "claude" };
const KEY = "11111111-1111-4111-8111-111111111111";

describe("lane.file retried after a create in doubt", () => {
  it("goes to the node the first try went to, with the same arguments and key, and answers the lane made there", async () => {
    let hosts = ["alpha", "beta"];
    const { lanes, calls } = lanesWith({ hosts: () => hosts, answer: (_call, n) => (n === 1 ? MAYBE : made("alpha")) });
    const commands = new SessionCommands(lanes);
    const placed = memoryPlaced();
    const first = await carryOut(commands, FILE, KEY, placed);
    hosts = ["beta", "alpha"];                                   // beta is lane.file's pick now
    const again = await carryOut(commands, FILE, KEY, placed);
    expect({
      first: first.ok ? "ok" : first.status, again,
      nodes: calls.map(c => c.node), sameArgs: JSON.stringify(calls[1]?.args) === JSON.stringify(calls[0]?.args), keys: calls.map(c => c.key),
    }).toEqual({
      first: 409, again: { ok: true, laneId: cockpitLaneId(`alpha.session.${SID}`) },
      nodes: ["alpha", "alpha"], sameArgs: true, keys: [`cockpit:${KEY}`, `cockpit:${KEY}`],
    });
  });

  it("answers in doubt, and sends nothing anywhere, while the first try's node is gone", async () => {
    let hosts = ["alpha", "beta"];
    const { lanes, calls } = lanesWith({ hosts: () => hosts, answer: () => MAYBE });
    const commands = new SessionCommands(lanes);
    const placed = memoryPlaced();
    await carryOut(commands, FILE, KEY, placed);
    hosts = ["beta"];                                            // alpha left the fleet, or its daemon went down
    const again = await carryOut(commands, FILE, KEY, placed);
    expect({ again, nodes: calls.map(c => c.node) }).toEqual({
      again: { ok: false, status: 409, code: "conflict", detail: "The first try went to alpha, which is not connected now. Look at the lane list before you try again." },
      nodes: ["alpha"],
    });
  });

  it("answers the lane the first try made, when the fleet refuses the retry's title as registered there", async () => {
    const { lanes, calls } = lanesWith({
      hosts: () => ["alpha", "beta"],
      answer: (_call, n) => (n === 1 ? MAYBE : n === 2 ? { ok: false, code: "name_taken", executed: "no", message: "a lane named \"Check the queue.\" is registered on node alpha", rpcCode: null } : made("beta", "e0000000-0000-4000-8000-000000000002")),
      named: (node, title) => (node === "alpha" && title === "Check the queue." ? `alpha.session.${SID}` : null),
    });
    const commands = new SessionCommands(lanes);
    const placed = memoryPlaced();
    await carryOut(commands, FILE, KEY, placed);
    const again = await carryOut(commands, FILE, KEY, placed);
    expect({ again, nodes: calls.map(c => c.node) }).toEqual({ again: { ok: true, laneId: cockpitLaneId(`alpha.session.${SID}`) }, nodes: ["alpha", "alpha"] });
  });

  // The key is compared by the pipeline, which keeps what `run` kept in memory (the answer and the create in doubt) in the store.
  it("refuses the key used again for another command while its create is in doubt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-retry-"));
    const store = new Store(dir);
    try {
      const { lanes, calls } = lanesWith({ hosts: () => ["alpha"], answer: () => MAYBE });
      const caller = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;
      const pipeline = new CockpitCommands({
        store, now: Date.now, sessions: new SessionCommands(lanes), comments: null, feed: new CockpitFeed(Date.now),
        held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
      });
      await pipeline.run(caller, FILE, KEY);
      const other = await pipeline.run(caller, { ...FILE, text: "Check the other queue." }, KEY);
      expect({ other: other.status, code: (other.body as { code?: string }).code, creates: calls.length }).toEqual({ other: 409, code: "idempotencyKeyReused", creates: 1 });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
