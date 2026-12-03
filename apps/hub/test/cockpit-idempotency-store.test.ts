// Idempotency kept in SQLite, per person and key (S3, H3). A restart is a second Store on the same data directory and a
// second pipeline over it: nothing is held in memory from the first. The session lanes are a stub scripted per call (the
// way session-commands-retry.test.ts does it), so a count of its calls says what ran. Synthetic data only.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { CockpitCommands, type Caller } from "../src/application/cockpit-commands.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { stableCommand, SessionCommands } from "../src/application/session-commands.ts";
import type { OpOutcome, SessionLanes } from "../src/application/session-lanes.ts";
import { expectContract } from "./helpers/cockpit.ts";

type Call = { node: string; op: string; args: Record<string, unknown>; key: string | undefined };
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const MAYBE: OpOutcome = { ok: false, code: "internal", executed: "maybe", message: "the session daemon connection dropped", rpcCode: null };
const made = (node: string, sessionId = SID): OpOutcome => ({ ok: true, result: { sessionId, laneId: `${node}.session.${sessionId}` } });
const KEY = "11111111-1111-4111-8111-111111111111";
const FILE = { type: "lane.file", text: "Check the queue.", engine: "claude" };
const OWNER = { person: "owner", session: { id: "s1" }, endpoint: { id: "e1" } } as unknown as Caller;

function lanesWith(o: { hosts?: () => string[]; answer: (call: Call, n: number) => OpOutcome | Promise<OpOutcome> }) {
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

let dir = "";
let clock = Date.parse("2026-11-30T12:00:00Z");
const open: Store[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "morndo-idempotency-")); clock = Date.parse("2026-11-30T12:00:00Z"); });
afterEach(() => { for (const store of open.splice(0)) { try { store.close(); } catch { /* closed by the test */ } } rmSync(dir, { recursive: true, force: true }); });

// A hub's start: the data directory's store and a pipeline over it. Closing the store is the stop.
function boot(lanes: SessionLanes) {
  const store = new Store(dir);
  open.push(store);
  const commands = new CockpitCommands({
    store, now: () => clock, sessions: new SessionCommands(lanes, () => clock), comments: null, feed: new CockpitFeed(() => clock),
    held: () => false, begin: () => () => {}, mayAct: () => true, ownerName: () => "North Annex", commentsReady: () => true,
  });
  return { store, commands, stop: () => store.close() };
}

const laneOf = (answer: { status: number; body: unknown }) => expectContract<CommandResult>("CommandResult", answer.status, answer.body).laneId;

describe("a command's answer is kept for its key", () => {
  it("a key used again after a restart answers the stored result and runs nothing", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const first = boot(fleet.lanes);
    const one = await first.commands.run(OWNER, FILE, KEY);
    expect(one.status).toBe(200);
    first.stop();
    const second = boot(fleet.lanes);
    const again = await second.commands.run(OWNER, FILE, KEY);
    expect(again.status).toBe(200);
    expect(laneOf(again), "the same lane").toBe(laneOf(one));
    expect(again.body).toEqual(one.body);
    expect(fleet.calls.filter(call => call.op === "session.create"), "the fake fleet saw one session.create").toHaveLength(1);
  });

  it("a key used with another body is 409 idempotencyKeyReused, before and after a restart", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const first = boot(fleet.lanes);
    expect((await first.commands.run(OWNER, FILE, KEY)).status).toBe(200);
    const other = { ...FILE, text: "Check the other queue." };
    const before = await first.commands.run(OWNER, other, KEY);
    expect(before).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused", status: 409 } });
    first.stop();
    const second = boot(fleet.lanes);
    const after = await second.commands.run(OWNER, other, KEY);
    expect(after).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused", status: 409 } });
    expect((await second.commands.run(OWNER, FILE, KEY)).status, "the first body still has its answer").toBe(200);
    expect(fleet.calls.filter(call => call.op === "session.create")).toHaveLength(1);
  });

  it("two requests with one key at once run once and answer the same", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fleet = lanesWith({ answer: async () => { await gate; return made("alpha"); } });
    const hub = boot(fleet.lanes);
    const a = hub.commands.run(OWNER, FILE, KEY);
    const b = hub.commands.run(OWNER, FILE, KEY);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fleet.calls, "the second waits for the first").toHaveLength(1);
    release();
    const [one, two] = await Promise.all([a, b]);
    expect(one.status).toBe(200);
    expect(two).toEqual(one);
    expect(fleet.calls).toHaveLength(1);
    const third = await hub.commands.run(OWNER, { ...FILE, text: "Another." }, KEY);
    expect(third.status, "and another body for the same key is still refused").toBe(409);
  });

  it("a lane.file in doubt keeps its node across a restart", async () => {
    let hosts = ["alpha", "beta"];
    const fleet = lanesWith({ hosts: () => hosts, answer: (_call, n) => (n === 1 ? MAYBE : made("alpha")) });
    const first = boot(fleet.lanes);
    const doubt = await first.commands.run(OWNER, FILE, KEY);
    expect(doubt.status).toBe(409);
    expect(first.store.db.prepare("SELECT state, node FROM cockpit_commands").all()).toEqual([{ state: "placed", node: "alpha" }]);
    first.stop();
    hosts = ["beta", "alpha"];                                       // beta is lane.file's pick now
    const second = boot(fleet.lanes);
    const retry = await second.commands.run(OWNER, FILE, KEY);
    expect(laneOf(retry)).toBe(cockpitLaneId(`alpha.session.${SID}`));
    expect(fleet.calls.map(call => call.node), "the retry asked that node, and no other").toEqual(["alpha", "alpha"]);
    expect(fleet.calls.map(call => call.key)).toEqual([`cockpit:${KEY}`, `cockpit:${KEY}`]);
    expect(JSON.stringify(fleet.calls[1]?.args)).toBe(JSON.stringify(fleet.calls[0]?.args));
    expect(second.store.db.prepare("SELECT state FROM cockpit_commands").all()).toEqual([{ state: "done" }]);
  });
});

describe("what is kept is sealed, and goes after a day", () => {
  it("a stored result is sealed and expires after 24 hours", async () => {
    const marker = "zebra-marker-5c1e";
    const fleet = lanesWith({ answer: () => made("alpha") });
    const hub = boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, { ...FILE, text: `Check the ${marker} queue.` }, KEY)).status).toBe(200);
    const row = hub.store.db.prepare("SELECT fingerprint, result FROM cockpit_commands").get() as { fingerprint: string; result: string };
    expect(row.result).toMatch(/^s1\./);
    expect(row.fingerprint, "a copy of the database cannot confirm a guessed ask by its plain hash").not.toBe(createHash("sha256").update(stableCommand({ ...FILE, text: `Check the ${marker} queue.` })).digest("hex"));
    const copy = join(dir, "copy.db");
    await hub.store.db.backup(copy);
    for (const file of [join(dir, "morndo.db"), join(dir, "morndo.db-wal"), copy]) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file).includes(Buffer.from(marker)), `${file} holds no plaintext of the ask`).toBe(false);
    }
    clock += 24 * 3_600_000 - 1000;
    expect(hub.commands.sweep(), "not yet a day").toBe(0);
    expect(hub.store.db.prepare("SELECT count(*) AS n FROM cockpit_commands").get()).toEqual({ n: 1 });
    clock += 2000;
    expect(hub.commands.sweep(), "a day on").toBe(1);
    expect(hub.store.db.prepare("SELECT count(*) AS n FROM cockpit_commands").get()).toEqual({ n: 0 });
    expect((await hub.commands.run(OWNER, FILE, KEY)).status, "the key is free again").toBe(200);
    expect(fleet.calls.filter(call => call.op === "session.create")).toHaveLength(2);
  });

  it("keys are per person", async () => {
    const { CommandStore } = await import("../src/application/command-store.ts");
    const store = new Store(dir);
    open.push(store);
    const keep = new CommandStore(store);
    const one = { type: "lane.file", text: "Check the queue." };
    const two = { type: "lane.file", text: "Check the other queue." };
    keep.finish({ person: "p-ada", key: KEY, body: one, status: 200, answer: { ok: true, laneId: "lane-a" }, at: clock });
    expect(keep.get("p-ben", KEY, clock), "another person's key is not found").toBeNull();
    keep.finish({ person: "p-ben", key: KEY, body: two, status: 200, answer: { ok: true, laneId: "lane-b" }, at: clock });
    expect(keep.get("p-ada", KEY, clock)).toMatchObject({ state: "done", answer: { laneId: "lane-a" }, fingerprint: keep.fingerprint(one) });
    expect(keep.get("p-ben", KEY, clock)).toMatchObject({ state: "done", answer: { laneId: "lane-b" }, fingerprint: keep.fingerprint(two) });
    expect(keep.fingerprint(one)).not.toBe(keep.fingerprint(two));
    expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_commands").get()).toEqual({ n: 2 });
  });
});
