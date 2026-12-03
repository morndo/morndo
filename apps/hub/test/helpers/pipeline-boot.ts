// A pipeline over a data directory and a scripted fake of the session lanes, for the tests that restart it or lose and mend
// its keyring. A "start" is a Store on the directory (with the keyring it is given) and a CockpitCommands over it; closing the
// store is the stop. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { Store } from "../../src/adapters/store.ts";
import type { Keyring } from "../../src/adapters/record-keys.ts";
import { CockpitCommands, type Caller, type CockpitCommandsOptions } from "../../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../../src/application/cockpit-feed.ts";
import { SessionCommands } from "../../src/application/session-commands.ts";
import type { OpOutcome, SessionLanes } from "../../src/application/session-lanes.ts";

export type Call = { node: string; op: string; args: Record<string, unknown>; key: string | undefined };
export const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
export const MAYBE: OpOutcome = { ok: false, code: "internal", executed: "maybe", message: "the session daemon connection dropped", rpcCode: null };
export const made = (node: string, sessionId = SID): OpOutcome => ({ ok: true, result: { sessionId, laneId: `${node}.session.${sessionId}` } });
export const KEY = "11111111-1111-4111-8111-111111111111";
export const FILE = { type: "lane.file", text: "Check the queue.", engine: "claude" };
export const OWNER = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;

export function lanesWith(o: { hosts?: () => string[]; answer: (call: Call, n: number) => OpOutcome | Promise<OpOutcome> }) {
  const calls: Call[] = [];
  const hosts = o.hosts ?? (() => ["alpha"]);
  const lanes = {
    nodeForCreate: () => hosts()[0] ?? null,
    claudeReadiness: () => "unknown",
    isHost: (node: string) => hosts().includes(node),
    titles: () => [],
    registeredNames: async () => [],
    laneNamed: async () => null,
    noteCreated: (_node: string, result: unknown) => (typeof result === "object" && result !== null && "laneId" in result ? String((result as { laneId: unknown }).laneId) : null),
    op: async (node: string, op: string, args: Record<string, unknown>, opts: { key?: string } = {}) => {
      const call = { node, op, args, key: opts.key };
      calls.push(call);
      return await o.answer(call, calls.length);
    },
  };
  return { lanes: lanes as unknown as SessionLanes, calls };
}

/** A data directory, a clock, and the stores opened on it, all removed after each test. Call inside a describe or at the top. */
export function pipelineRig() {
  const rig = { dir: "", clock: Date.parse("2026-11-30T12:00:00Z"), open: [] as Store[] };
  beforeEach(() => { rig.dir = mkdtempSync(join(tmpdir(), "morndo-pipeline-")); rig.clock = Date.parse("2026-11-30T12:00:00Z"); });
  afterEach(() => { for (const store of rig.open.splice(0)) { try { store.close(); } catch { /* closed by the test */ } } rmSync(rig.dir, { recursive: true, force: true }); });
  return {
    get dir() { return rig.dir; },
    get clock() { return rig.clock; },
    set clock(value: number) { rig.clock = value; },
    /** A hub's start: the directory's store (with `keys`, or the process's in-memory keyring) and a pipeline over it. */
    boot(lanes: SessionLanes, o: { keys?: Keyring; options?: Partial<CockpitCommandsOptions> } = {}) {
      const store = new Store(rig.dir, o.keys ? { keys: o.keys } : {});
      rig.open.push(store);
      const commands = new CockpitCommands({
        store, now: () => rig.clock, sessions: new SessionCommands(lanes, () => rig.clock), comments: null, feed: new CockpitFeed(() => rig.clock),
        held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
        ...o.options,
      });
      return { store, commands, stop: () => store.close() };
    },
  };
}
