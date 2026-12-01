// The S3 second review's findings, each as a test: one key lookup for every command (a comment command and a lane command
// never share a key's row), no sealed text or arguments of a command kept past 24 hours with a create still in doubt keeping
// only its node and fleet key (dropped after 7 days), and fingerprints compared in constant time. The pipeline is built over
// a store and scripted fakes of the session lanes and the comment service (helpers/pipeline-boot.ts). Synthetic data only.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "@morndo/cockpit-api";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { sameDigest } from "../src/application/command-store.ts";
import { addKeyringEntries } from "../src/console/keyring.ts";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { expectContract } from "./helpers/cockpit.ts";
import { COMMAND_BODIES } from "./helpers/commands.ts";
import { FILE, KEY, lanesWith, made, MAYBE, OWNER, pipelineRig, SID } from "./helpers/pipeline-boot.ts";
import type { OpOutcome } from "../src/application/session-lanes.ts";

const rig = pipelineRig();
const HOUR = 3_600_000;
const COMMENT = COMMAND_BODIES["comment.create"] as Record<string, unknown>;
const OTHER_COMMENT = { ...COMMENT, text: "Check the other sample." };
const rows = (store: { db: { prepare(sql: string): { all(): unknown[] } } }) => store.db.prepare("SELECT person, key, state, node FROM cockpit_commands").all();
const creates = (calls: { op: string }[]) => calls.filter(call => call.op === "session.create").length;

// A comment service that counts what it ran and publishes one comment.changed frame per run, as the real one does.
function commentRig() {
  const feed = new CockpitFeed(() => rig.clock);
  const ran: string[] = [];
  const comments = {
    command: (_command: unknown, key: string | null) => {
      ran.push(String(key));
      feed.publish([{ type: "comment.changed", commentId: "comment-1", page: { kind: "brief" } }], { actor: "owner", audience: ["owner"] });
      return { ok: true, comment: { id: "comment-1" } };
    },
  };
  return { feed, ran, options: { comments: comments as never, feed } };
}

describe("one lookup for every command: a key used for another command is not run over", () => {
  it("a lane.file answered, then comment.create under its key: idempotencyKeyReused, nothing runs, the lane answer is intact", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const c = commentRig();
    const hub = rig.boot(fleet.lanes, { options: c.options });
    const lane = await hub.commands.run(OWNER, FILE, KEY);
    expect(lane.status).toBe(200);
    expect(await hub.commands.run(OWNER, COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(c.ran, "the comment did not run").toEqual([]);
    expect(await hub.commands.run(OWNER, FILE, KEY), "the lane command still replays its answer").toEqual(lane);
    expect(creates(fleet.calls)).toBe(1);
  });

  it("a lane.file in doubt, then comment.create under its key: refused, and the create is still retried on its node", async () => {
    let hosts = ["alpha", "beta"];
    const fleet = lanesWith({ hosts: () => hosts, answer: (_call, n) => (n === 1 ? MAYBE : made("alpha")) });
    const c = commentRig();
    const hub = rig.boot(fleet.lanes, { options: c.options });
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    expect(await hub.commands.run(OWNER, COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(c.ran).toEqual([]);
    expect(rows(hub.store), "the row is still the create in doubt").toEqual([{ person: "owner", key: KEY, state: "placed", node: "alpha" }]);
    hosts = ["beta", "alpha"];
    const retry = await hub.commands.run(OWNER, FILE, KEY);
    expect(retry.status).toBe(200);
    expect(fleet.calls.map(call => call.node), "the retry went to the first try's node").toEqual(["alpha", "alpha"]);
  });

  it("a comment answered, then lane.file or another comment under its key: idempotencyKeyReused, and the comment's answer is intact", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const c = commentRig();
    const hub = rig.boot(fleet.lanes, { options: c.options });
    const first = await hub.commands.run(OWNER, COMMENT, KEY);
    expect(first.status).toBe(200);
    expect(await hub.commands.run(OWNER, FILE, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(await hub.commands.run(OWNER, OTHER_COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(fleet.calls, "nothing reached the fleet").toHaveLength(0);
    expect(c.ran).toEqual([KEY]);
    expect(await hub.commands.run(OWNER, COMMENT, KEY)).toEqual(first);
  });

  it("a comment key repeated: the saved answer comes back with its frames, and the comment runs once", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const c = commentRig();
    const hub = rig.boot(fleet.lanes, { options: c.options });
    const first = await hub.commands.run(OWNER, COMMENT, KEY);
    const again = await hub.commands.run(OWNER, COMMENT, KEY);
    const events = (first.body as { events: { type: string; seq: number }[] }).events;
    expect(events.map(e => e.type)).toEqual(["comment.changed"]);
    expect(again).toEqual(first);
    expect(c.ran).toEqual([KEY]);
  });

  it("a lost keyring: the same comment key is 409 'use a new key', whatever the body; a mended keyring replays it", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const c = commentRig();
    const old = join(rig.dir, "keys-a.json");
    const current = join(rig.dir, "keys-b.json");
    const first = rig.boot(fleet.lanes, { keys: openKeyring({ path: old }), options: c.options });
    const one = await first.commands.run(OWNER, COMMENT, KEY);
    expect(one.status).toBe(200);
    first.stop();
    const lost = rig.boot(fleet.lanes, { keys: openKeyring({ path: current }), options: c.options });
    const same = await lost.commands.run(OWNER, COMMENT, KEY);
    expect(same).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(JSON.stringify(same.body)).toMatch(/new key/i);
    expect(await lost.commands.run(OWNER, OTHER_COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(c.ran, "the comment did not run again").toEqual([KEY]);
    lost.stop();
    expect(addKeyringEntries(current, old).added).toHaveLength(1);
    const mended = rig.boot(fleet.lanes, { keys: openKeyring({ path: current }), options: c.options });
    expect(await mended.commands.run(OWNER, COMMENT, KEY)).toEqual(one);
    expect(await mended.commands.run(OWNER, OTHER_COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(c.ran).toEqual([KEY]);
  });
});

describe("no sealed text or arguments of a command are kept past 24 hours", () => {
  const status = (outcome: unknown): ((call: { op: string }, n: number) => OpOutcome) => (call, n) => {
    if (call.op === "op.status") return { ok: true, result: outcome };
    return n === 1 ? MAYBE : made("alpha");
  };
  const placedColumn = (store: { db: { prepare(sql: string): { get(): unknown } } }) => store.db.prepare("SELECT placed, result FROM cockpit_commands").get();

  it("after 24 hours the create in doubt keeps its node and nothing it asked", async () => {
    const fleet = lanesWith({ answer: status({ state: "unknown" }) });
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    expect((placedColumn(hub.store) as { placed: string | null }).placed, "while it is in its day it keeps what it asked").not.toBeNull();
    rig.clock += 25 * HOUR;
    expect(hub.commands.sweep()).toBe(0);
    expect(placedColumn(hub.store)).toEqual({ placed: null, result: null });
    expect(rows(hub.store)).toEqual([{ person: "owner", key: KEY, state: "placed", node: "alpha" }]);
  });

  it("a retry after 24 hours where the node knows the outcome: that outcome is the answer, and no create is sent", async () => {
    const fleet = lanesWith({ answer: status({ state: "done", outcome: { sessionId: SID, laneId: `alpha.session.${SID}` } }) });
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    rig.clock += 25 * HOUR;
    const retry = await hub.commands.run(OWNER, FILE, KEY);
    expect(retry.status).toBe(200);
    expect(expectContract<CommandResult>("CommandResult", retry.status, retry.body).laneId).toBe(cockpitLaneId(`alpha.session.${SID}`));
    expect(creates(fleet.calls), "only the first try was a create").toBe(1);
    const asked = fleet.calls[1];
    expect({ node: asked?.node, op: asked?.op, args: asked?.args }).toEqual({ node: "alpha", op: "op.status", args: { key: `cockpit:${KEY}` } });
    expect(rows(hub.store)).toEqual([{ person: "owner", key: KEY, state: "done", node: null }]);
  });

  it("a retry after 24 hours where the node does not know it: it cannot be confirmed, send it again with a new key, nothing is sent", async () => {
    const fleet = lanesWith({ answer: status({ state: "unknown" }) });
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    rig.clock += 25 * HOUR;
    const retry = await hub.commands.run(OWNER, FILE, KEY);
    expect(retry).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(JSON.stringify(retry.body)).toMatch(/cannot be confirmed/i);
    expect(JSON.stringify(retry.body)).toMatch(/new key/i);
    expect(creates(fleet.calls), "no create was sent").toBe(1);
    expect(fleet.calls.map(call => call.op)).toEqual(["session.create", "op.status"]);
    expect(JSON.stringify(rows(hub.store))).toContain("placed");
  });

  it("after 7 days the create in doubt is dropped, with one log line that holds no text", async () => {
    const lines: string[] = [];
    const fleet = lanesWith({ answer: status({ state: "unknown" }) });
    const hub = rig.boot(fleet.lanes, { options: { log: line => { lines.push(line); } } });
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    rig.clock += 6 * 24 * HOUR;
    expect(hub.commands.sweep()).toBe(0);
    expect(rows(hub.store)).toHaveLength(1);
    rig.clock += 25 * HOUR;
    expect(hub.commands.sweep()).toBe(1);
    expect(rows(hub.store)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("Check the queue");
  });
});

describe("fingerprints are compared in constant time", () => {
  it("equal digests are the same, and a different or a different-length one is not (and does not throw)", () => {
    const a = "a".repeat(64);
    expect(sameDigest(a, a)).toBe(true);
    expect(sameDigest(a, `${"a".repeat(63)}b`)).toBe(false);
    expect(sameDigest(a, "a".repeat(62))).toBe(false);
    expect(sameDigest("", a)).toBe(false);
  });
});
