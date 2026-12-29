// A subscription's events go on from its snapshot when the daemon's answer and the next event arrive in one read.
// The node reads every line of a chunk before anything that awaited the answer runs.
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { SessionDaemon } from "../src/sessions/daemon.ts";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";

type Frame = { t: string; subId?: string; seq?: number; snapshot?: { session?: { lastSeq?: number } } };

const stops: (() => Promise<void> | void)[] = [];
const saved = process.env.MORNDO_SESSIOND_SOCKET;
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  if (saved === undefined) delete process.env.MORNDO_SESSIOND_SOCKET;
  else process.env.MORNDO_SESSIOND_SOCKET = saved;
});

async function until(pred: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await delay(10);
  }
}

// A node whose daemon has one lane with three events, and what the node sends the fleet for the subscription "a".
async function rig(): Promise<{ fake: FakeSessiond; daemon: SessionDaemon; sessionId: string; frames: () => string[] }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stream-")));
  chmodSync(dir, 0o700);
  stops.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const fake = await startFakeSessiond(join(dir, "d", "sessiond.sock"));
  stops.push(() => fake.close());
  process.env.MORNDO_SESSIOND_SOCKET = fake.socketPath;
  const { sessionId } = await fake.direct("session.create", { title: "notes", cwd: "/work/notes", engine: "claude" }) as { sessionId: string };
  for (const text of ["one", "two", "three"]) fake.push(sessionId, { type: "text", text });
  const daemon = new SessionDaemon({ node: "pc", home: dir, stateDir: join(dir, "state"), log: { warn() {} } });
  stops.push(() => { daemon.stop(); });
  const sent: Frame[] = [];
  daemon.attach({
    spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, pulse: () => {}, now: () => Date.now(),
    emit: m => { sent.push(m as unknown as Frame); },
  });
  // The node follows every lane it lists, so its connection already carries this lane's events.
  daemon.watch();
  await until(() => daemon.health()?.state === "up");
  await daemon.summaries();
  await until(() => fake.calls.some(c => c.method === "session.subscribe"));
  await delay(50);
  return {
    fake, daemon, sessionId,
    frames: () => sent.filter(m => m.subId === "a").map(m =>
      m.t === "ev.session.snapshot" ? `snapshot ${m.snapshot?.session?.lastSeq}` : m.t === "ev.session" ? `event ${m.seq}` : m.t),
  };
}

const sub = (sessionId: string, fromSeq?: number) =>
  ({ v: 1, t: "session.sub", subId: "a", sessionId, credit: 8, ...(fromSeq === undefined ? {} : { fromSeq }) }) as const;

describe("an event read together with the snapshot it follows", () => {
  it.each([
    ["a client that opens the lane", undefined],
    ["a client that last saw a seq past the log's end", 54],
  ])("%s gets it after the snapshot, and the next ones too", async (_who, fromSeq) => {
    const { fake, daemon, sessionId, frames } = await rig();
    fake.joinNextSubscribe({ type: "text", text: "four" });
    await daemon.onFleet(sub(sessionId, fromSeq));
    // Nothing else happens in the lane: the event must not wait for a later one.
    await delay(50);
    expect.soft(frames()).toEqual(["snapshot 3", "event 4"]);
    fake.push(sessionId, { type: "text", text: "five" });
    fake.push(sessionId, { type: "text", text: "six" });
    await delay(50);
    expect(frames()).toEqual(["snapshot 3", "event 4", "event 5", "event 6"]);
  });

  it("a client that has seen everything gets only the joined event and the next ones", async () => {
    const { fake, daemon, sessionId, frames } = await rig();
    fake.joinNextSubscribe({ type: "text", text: "four" });
    await daemon.onFleet(sub(sessionId, 4));
    fake.push(sessionId, { type: "text", text: "five" });
    await delay(50);
    expect(frames()).toEqual(["event 4", "event 5"]);
  });

  it("an event that came before the answer and is in the snapshot is not handed again", async () => {
    const { fake, daemon, sessionId, frames } = await rig();
    fake.beforeNext("session.subscribe", () => { fake.push(sessionId, { type: "text", text: "four" }); });
    await daemon.onFleet(sub(sessionId));
    fake.push(sessionId, { type: "text", text: "five" });
    await delay(50);
    expect(frames()).toEqual(["snapshot 4", "event 5"]);
  });

  it("a replay hands each event once, the joined one last", async () => {
    const { fake, daemon, sessionId, frames } = await rig();
    fake.joinNextSubscribe({ type: "text", text: "four" });
    await daemon.onFleet(sub(sessionId, 2));
    fake.push(sessionId, { type: "text", text: "five" });
    await delay(50);
    expect(frames()).toEqual(["event 2", "event 3", "event 4", "event 5"]);
  });
});
