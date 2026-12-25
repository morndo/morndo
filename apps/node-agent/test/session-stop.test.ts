// The agent stops while a connection to the session daemon is still opening. That connection is closed like the open
// ones: it does not stay behind, writes nothing into the node's state folder and reports nothing.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionDaemon } from "../src/sessions/daemon.ts";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";
import { until, wait } from "./helpers.ts";

const ANSWER_MS = 150;
const saved = process.env.MORNDO_SESSIOND_SOCKET;
let dir: string;
let fake: FakeSessiond;
let daemon: SessionDaemon;
let pulses: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "session-stop-"));
  fake = await startFakeSessiond(join(dir, "run", "s.sock"));
  process.env.MORNDO_SESSIOND_SOCKET = fake.socketPath;
  daemon = new SessionDaemon({ node: "pc", home: join(dir, "home"), stateDir: join(dir, "state"), log: { warn() {} } });
  pulses = 0;
  daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: () => {}, pulse: () => { pulses += 1; }, now: () => Date.now() });
});
afterEach(async () => {
  daemon.stop();
  await fake.close();
  if (saved === undefined) delete process.env.MORNDO_SESSIOND_SOCKET;
  else process.env.MORNDO_SESSIOND_SOCKET = saved;
  rmSync(dir, { recursive: true, force: true });
});

const asked = () => until(() => fake.calls.some(c => c.method === "initialize"));

describe("stop while a connection to the session daemon is opening", () => {
  it("the node's own connection is closed, writes nothing and reports nothing", async () => {
    fake.delayNext("initialize", ANSWER_MS);
    daemon.watch();
    expect(await asked()).toBe(true);
    daemon.stop();
    await wait(ANSWER_MS * 2);
    expect(fake.openNames()).toEqual([]);
    expect(existsSync(join(dir, "state"))).toBe(false);
    expect(pulses).toBe(0);
  });

  it("a person's call that was waiting for its connection fails, and never reaches the daemon", async () => {
    fake.delayNext("initialize", ANSWER_MS);
    const list = daemon.ops()["session.list"];
    if (!list || list.kind !== "read") throw new Error("session.list");
    const got = list.run({ as: { personId: "p-1" } });
    expect(await asked()).toBe(true);
    daemon.stop();
    expect(await got).toMatchObject({ ok: false });
    await wait(ANSWER_MS * 2);
    expect(fake.calls.map(c => c.method)).toEqual(["initialize"]);
    expect(fake.openNames()).toEqual([]);
    expect(existsSync(join(dir, "state"))).toBe(false);
  });

  it("watched again after a stop, it connects", async () => {
    daemon.watch();
    expect(await until(() => daemon.health()?.state === "up")).toBe(true);
    daemon.stop();
    expect(await until(() => fake.openNames().length === 0)).toBe(true);
    daemon.watch();
    expect(await until(() => fake.openNames().length === 1)).toBe(true);
    await wait(ANSWER_MS);
    expect(fake.openNames()).toEqual(["morndo-node"]);      // and it stays
  });
});
