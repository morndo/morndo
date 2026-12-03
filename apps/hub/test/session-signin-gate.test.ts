// Slice A of cli-signin-detect. SessionLanes receives health through its fleet event handler, and filings go through
// SessionCommands. The fleet stub records any node op so the readiness gate can only use the health it already has.
import type { FleetClient, FleetEvent } from "@morndo/fleet-client";
import { afterEach, describe, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { SessionCommands } from "../src/application/session-commands.ts";
import { SessionLanes } from "../src/application/session-lanes.ts";
import { carryOut } from "./helpers/session-execute.ts";

type Readiness = "ok" | "missing" | "unknown";
type Call = { op: string; target?: unknown; args?: unknown; key?: string | undefined };
const NODE = "node-a";
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `${NODE}.session.${SID}`;
const FILE = { type: "lane.file", text: "Check the queue.", engine: "claude" };
const KEY = "11111111-1111-4111-8111-111111111111";
const CLAUDE_CREATE = {
  target: { node: NODE }, op: "session.create",
  args: { title: FILE.text, engine: "claude", prompt: FILE.text }, key: `cockpit:${KEY}`,
};
const FILED = { ok: true, laneId: cockpitLaneId(LANE) };
const REFUSED = {
  ok: false, status: 409, code: "signInNeeded", detail: `Claude isn't signed in on ${NODE}.`,
  signIn: { node: NODE, runtime: "claude", account: "main" },
};

const running: SessionLanes[] = [];
afterEach(() => { for (const lanes of running.splice(0)) lanes.stop(); });

async function setup(claude?: Readiness) {
  const calls: Call[] = [];
  let receive = (_event: FleetEvent): void => { throw new Error("The hub has not subscribed to fleet events."); };
  const client = {
    events(on: (event: FleetEvent) => void) {
      receive = on;
      return () => {};
    },
    async nodes() {
      calls.push({ op: "nodes" });
      return [];
    },
    async lanes() { return []; },
    async op(target: unknown, op: string, args: unknown) {
      calls.push({ target, op, args });
      return { ok: false, error: { code: "unknown_op" } };
    },
    async sessionOp(target: unknown, op: string, args: unknown, opts: { key?: string }) {
      calls.push({ target, op, args, key: opts.key });
      return { ok: true, result: { sessionId: SID, laneId: LANE } };
    },
    sessions() { return { close() {}, lastSeq: () => null }; },
  } as unknown as FleetClient;
  const lanes = new SessionLanes({ client });
  running.push(lanes);

  const health = (readiness?: Readiness) => receive({
    t: "health", node: NODE,
    body: { sessiond: { state: "up", version: "9.9.9-test", ...(readiness === undefined ? {} : { claude: readiness }) } },
  });
  const ready = lanes.start();
  receive({ t: "status", node: NODE, body: { status: "online" } });
  health(claude);
  receive({ t: "inventory", node: NODE, body: { sessions: [] } });
  await ready;
  return { commands: new SessionCommands(lanes), calls, health };
}

describe("Claude readiness before filing a lane", () => {
  it("refuses a Claude lane before any node op when the node reports missing sign-in", async () => {
    const { commands, calls } = await setup("missing");
    const outcome = await carryOut(commands, FILE, KEY);

    expect({ outcome, calls }).toEqual({ outcome: REFUSED, calls: [] });
  });

  it("creates a Claude session when the node reports it is ready", async () => {
    const { commands, calls } = await setup("ok");

    expect(await carryOut(commands, FILE, KEY)).toEqual(FILED);
    expect(calls).toEqual([CLAUDE_CREATE]);
  });

  it("creates a Claude session when readiness is unknown or the node omits it", async () => {
    for (const readiness of ["unknown", undefined] as const) {
      const { commands, calls } = await setup(readiness);

      expect(await carryOut(commands, FILE, KEY), readiness ?? "older agent").toEqual(FILED);
      expect(calls, readiness ?? "older agent").toEqual([CLAUDE_CREATE]);
    }
  });

  it("files the next Claude lane as soon as the node reports it is ready", async () => {
    const { commands, calls, health } = await setup("missing");
    const before = await carryOut(commands, FILE, KEY);
    const beforeCalls = [...calls];
    const nextKey = "22222222-2222-4222-8222-222222222222";
    health("ok");
    const after = await carryOut(commands, FILE, nextKey);

    expect({ before, after }).toEqual({ before: REFUSED, after: FILED });
    expect(beforeCalls).toEqual([]);
    expect(calls).toEqual([{ ...CLAUDE_CREATE, key: `cockpit:${nextKey}` }]);
  });

  it("creates a pty session even when the node reports missing Claude sign-in", async () => {
    const { commands, calls } = await setup("missing");

    expect(await carryOut(commands, { ...FILE, engine: "pty" }, KEY)).toEqual(FILED);
    expect(calls).toEqual([{ ...CLAUDE_CREATE, args: { title: FILE.text, engine: "pty" } }]);
  });
});
