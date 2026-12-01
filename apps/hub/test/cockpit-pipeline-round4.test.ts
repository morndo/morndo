// The S3 third review's findings, each as a test: a comment never runs under the key of a lane command still in flight,
// a create in doubt whose node says `started` is not told to file again, and each fingerprint compare goes through
// sameDigest. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor, CommentPageView } from "@morndo/cockpit-api";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { cockpitLaneId, owner } from "../src/application/cockpit.ts";
import { CockpitComments } from "../src/application/cockpit-comments.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { COMMAND_BODIES } from "./helpers/commands.ts";
import { FILE, KEY, lanesWith, made, OWNER, pipelineRig, SID } from "./helpers/pipeline-boot.ts";
import { MAYBE } from "./helpers/pipeline-boot.ts";
import type { OpOutcome } from "../src/application/session-lanes.ts";

// Every call of sameDigest is counted; the real one still answers.
const digest = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/application/digest.ts", async orig => {
  const real = await orig<typeof import("../src/application/digest.ts")>();
  return { ...real, sameDigest: (a: string, b: string) => { digest.calls += 1; return real.sameDigest(a, b); } };
});

const rig = pipelineRig();
const HOUR = 3_600_000;
const COMMENT = COMMAND_BODIES["comment.create"] as Record<string, unknown>;

function commentRig() {
  const feed = new CockpitFeed(() => rig.clock);
  const ran: string[] = [];
  const comments = { command: (_c: unknown, key: string | null) => { ran.push(String(key)); return { ok: true, comment: { id: "comment-1" } }; } };
  return { ran, options: { comments: comments as never, feed } };
}

describe("one in-flight check for every command", () => {
  it("a comment.create sent while a lane.file with its key is in flight waits, runs nothing, and answers idempotencyKeyReused", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    (fleet.lanes as unknown as { registeredNames: () => Promise<string[]> }).registeredNames = async () => { await held; return []; };
    const c = commentRig();
    const hub = rig.boot(fleet.lanes, { options: c.options });
    const lane = hub.commands.run(OWNER, FILE, KEY);
    await new Promise(resolve => setTimeout(resolve, 20));
    const comment = hub.commands.run(OWNER, COMMENT, KEY);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(c.ran, "the comment did not run while the lane command was in flight").toEqual([]);
    release();
    const [laneAnswer, commentAnswer] = [await lane, await comment];
    expect(laneAnswer.status).toBe(200);
    expect(commentAnswer).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(c.ran, "the comment never ran").toEqual([]);
    expect(await hub.commands.run(OWNER, FILE, KEY), "the lane command replays its answer").toEqual(laneAnswer);
    expect(await hub.commands.run(OWNER, COMMENT, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(fleet.calls.filter(call => call.op === "session.create")).toHaveLength(1);
    expect(c.ran).toEqual([]);
  });
});

describe("a create in doubt after a day: the node says started, is gone, or fails", () => {
  const asked = (answer: (call: { op: string }) => OpOutcome) => lanesWith({ answer: (call, n) => (n === 1 ? MAYBE : answer(call)) });
  const later = async (fleet: ReturnType<typeof lanesWith>, hosts?: { gone: () => void }) => {
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    rig.clock += 25 * HOUR;
    hosts?.gone();
    return { hub, retry: await hub.commands.run(OWNER, FILE, KEY) };
  };
  const text = (body: unknown) => JSON.stringify(body);

  it("started: the answer says the first attempt may have made the lane, to look in the lane list, and sends nothing but op.status", async () => {
    const fleet = asked(() => ({ ok: true, result: { state: "started" } }));
    const { retry } = await later(fleet);
    expect(retry).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(text(retry.body)).toMatch(/may have (made|opened)/i);
    expect(text(retry.body)).toMatch(/lane list/i);
    expect(text(retry.body), "not told to file it again").not.toMatch(/new key/i);
    expect(fleet.calls.map(call => call.op)).toEqual(["session.create", "op.status"]);
  });

  it("started with a lane the node names: the answer names that lane", async () => {
    const fleet = asked(() => ({ ok: true, result: { state: "started", laneId: `alpha.session.${SID}` } }));
    const { retry } = await later(fleet);
    expect(retry.status).toBe(409);
    expect(text(retry.body)).toContain(cockpitLaneId(`alpha.session.${SID}`));
    expect(text(retry.body)).not.toMatch(/new key/i);
  });

  it("the node is gone: it cannot be confirmed, send it again with a new key... and nothing is sent", async () => {
    let up = true;
    const fleet = lanesWith({ hosts: () => (up ? ["alpha"] : []), answer: (_call, n) => (n === 1 ? MAYBE : made("alpha")) });
    const { retry } = await later(fleet, { gone: () => { up = false; } });
    expect(retry).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(text(retry.body)).toMatch(/cannot be confirmed/i);
    expect(text(retry.body)).toMatch(/new key/i);
    expect(fleet.calls.map(call => call.op)).toEqual(["session.create"]);
  });

  it("op.status fails: it cannot be confirmed, send it again with a new key", async () => {
    const fleet = asked(() => ({ ok: false, code: "timeout", executed: "no", message: "no answer", rpcCode: null }));
    const { retry } = await later(fleet);
    expect(retry.status).toBe(409);
    expect(text(retry.body)).toMatch(/cannot be confirmed/i);
    expect(text(retry.body)).toMatch(/new key/i);
    expect(fleet.calls.map(call => call.op)).toEqual(["session.create", "op.status"]);
  });
});

describe("each fingerprint compare goes through sameDigest", () => {
  it("the command store's compare", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(200);
    const before = digest.calls;
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(200);
    expect(digest.calls, "the repeat's fingerprint was compared by sameDigest").toBeGreaterThan(before);
  });

  describe("the comment service's compare", () => {
    let dir = "";
    let keyDir = "";
    afterEach(() => { for (const d of [dir, keyDir]) if (d) rmSync(d, { recursive: true, force: true }); dir = ""; keyDir = ""; });
    it("a repeat of a comment command", async () => {
      dir = mkdtempSync(join(tmpdir(), "morndo-round4-"));
      keyDir = mkdtempSync(join(tmpdir(), "morndo-round4-keys-"));
      const store = new Store(dir, { keys: openKeyring({ path: join(keyDir, "ring.json") }) });
      const person = owner("Sample owner");
      const manager: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
      const endpoint = endpointId("sample-endpoint");
      const caller = {
        session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: 1, lastSeenAt: 1, verifiedAt: 1, endedAt: null, endReason: null },
        endpoint: { id: endpoint, name: "Sample device", credential: { id: "c", publicKey: new Uint8Array([0]), counter: 0, transports: [] }, pairedAt: 1, pairedWith: "p" as never, lastSeenAt: 1, revokedAt: null },
      } as Authenticated;
      const lede = { overnight: [], lede: "The lede reads quietly this morning." } as unknown as CommentPageView;
      const service = new CockpitComments({
        store, now: () => Date.parse("2026-11-29T06:00:00Z"), author: person, page: () => lede, recipient: () => ({ actor: manager, worker: null }),
        deliver: async () => true, publish: () => {},
      });
      try {
        const command = { type: "comment.create", page: { kind: "brief" }, target: { kind: "words", item: { kind: "briefLine", id: "lede", label: "Lede" }, words: { field: "lede", start: 4, end: 8, quote: "lede" } }, text: "Check this." } as const;
        expect(service.command(command, "k-1", caller).ok).toBe(true);
        const before = digest.calls;
        expect(service.command(command, "k-1", caller).ok).toBe(true);
        expect(digest.calls, "the repeat's fingerprint was compared by sameDigest").toBeGreaterThan(before);
        expect(service.command({ ...command, text: "Another." }, "k-1", caller)).toMatchObject({ ok: false, status: 422 });
      } finally { await service.close(); store.close(); }
    });
  });
});
