// A daemon call whose request is on the socket may be carried out though its answer is late or never comes (review
// round 01, item 4; PLAN D3, R8a, M4): a timeout or a lost connection is executed "maybe" and the done key stays
// started; "no" only when the request never left. The calls the daemon answers once the agent CLI is up get a budget
// that fits its start. A read a person waits for has the time its op has left; the node's own reads keep a short one. Every name and
// text here is made up.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";
import { tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const AS = { personId: "ada-lane" };
const stops: (() => Promise<void> | void)[] = [];
let snap: Record<string, string | undefined> = {};

beforeEach(() => {
  snap = { PATH: process.env.PATH, HOME: process.env.HOME, MORNDO_SESSIOND_SOCKET: process.env.MORNDO_SESSIOND_SOCKET };
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function world(protocol?: string): Promise<{ daemon: FakeSessiond; h: Harness; sessionId: string }> {
  const { home, cleanup } = tempHome("morndo-budget-");
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  const daemon = await startFakeSessiond(join("/tmp", `sd-${randomBytes(3).toString("hex")}`, "s.sock"), protocol === undefined ? {} : { protocol });
  process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
  const h = opsHarness({ home, socket: `s${randomBytes(3).toString("hex")}` });
  stops.push(async () => { h.close(); await daemon.close(); cleanup(); });
  const made = await daemon.direct("session.create", { title: "notes", cwd: work, engine: "claude" }) as { sessionId: string };
  return { daemon, h, sessionId: made.sessionId };
}

describe("a daemon call whose answer is late or never comes", () => {
  it("lets a restart the daemon answers after 1.5 s succeed", async () => {
    const { daemon, h, sessionId } = await world();
    daemon.delayNext("session.restart", 1500);
    const reply = await h.call("session.restart", { as: AS, sessionId }, { key: "hub:restart-slow" });
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(h.doneKeys.status("hub:restart-slow").state).toBe("done");
  });

  const reads = (sessionId: string): [string, Record<string, unknown>][] => [
    ["session.list", {}], ["session.get", { sessionId }], ["session.history", { sessionId }], ["session.item", { sessionId, itemId: "item-1" }],
    ["session.action", { sessionId, actionId: "req-1" }],
  ];

  // A busy machine, or an item of some megabytes, takes the daemon longer than the second the node's own check has. The fake refuses an
  // item or an action it does not know, and that is an answer too.
  it("lets every read the daemon answers after 1.5 s succeed", async () => {
    const { daemon, h, sessionId } = await world();
    const unanswered = await Promise.all(reads(sessionId).map(async ([op, args]) => {
      daemon.delayNext(op, 1500);
      const reply = await h.call(op, { as: AS, ...args });
      return reply.ok || reply.error.code === "rejected" ? [] : [`${op}: ${reply.error.message}`];
    }));
    expect(unanswered.flat()).toEqual([]);
  });

  it("ends every read the daemon never answers inside its op's deadline", async () => {
    const { daemon, h, sessionId } = await world();
    const late = await Promise.all(reads(sessionId).map(async ([op, args]) => {
      daemon.swallowNext(op);
      const began = Date.now();
      const reply = await h.call(op, { as: AS, ...args }, { timeoutMs: 2500 });
      return !reply.ok && reply.error.code === "unavailable" && Date.now() - began < 2500 ? [] : [`${op}: ${JSON.stringify(reply)} after ${Date.now() - began} ms`];
    }));
    expect(late.flat()).toEqual([]);
  });

  it("answers a written send the daemon never answers as in doubt, keeps its key started, and does not send it again", async () => {
    const { daemon, h, sessionId } = await world();
    daemon.swallowNext("session.send");
    const args = { as: AS, sessionId, text: "the morning note" };
    const first = await h.call("session.send", args, { key: "hub:send-lost", timeoutMs: 4000 });
    expect(first.ok, JSON.stringify(first)).toBe(false);
    if (!first.ok) expect(first.error).toMatchObject({ code: "internal", executed: "maybe" });
    expect(h.doneKeys.status("hub:send-lost").state).toBe("started");
    const again = await h.call("session.send", args, { key: "hub:send-lost", timeoutMs: 4000 });
    expect(again.ok || again.error.executed === "maybe", JSON.stringify(again)).toBe(true);
    expect(daemon.acted.filter(c => c.method === "session.send"), "the daemon carried the send out once").toHaveLength(1);
  });

  it("answers a call whose request never left as not executed, and releases its key", async () => {
    const { daemon, h, sessionId } = await world();
    // the person's link is open; the daemon then goes away before the next request reaches it
    await h.call("session.list", { as: AS });
    await daemon.close();
    const reply = await h.call("session.interrupt", { as: AS, sessionId }, { key: "hub:interrupt-down" });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error).toMatchObject({ code: "unavailable", executed: "no" });
    expect(h.doneKeys.status("hub:interrupt-down").state).toBe("unknown");
  });
});
