// The node passes its op key to the session daemon as the call's idempotency key, and settles a call whose outcome is
// in doubt by asking the daemon about that key (the same call again, with the key): the daemon answers the first
// outcome without acting again, or acts once when the first try never reached it. Never by matching text (review round
// 01, item 5). Every name and text here is made up.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";
import { tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const AS = { personId: "ada-lane" };
const KEYED = "1.5.0";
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

async function world(protocol: string): Promise<{ daemon: FakeSessiond; h: Harness; sessionId: string; work: string }> {
  const { home, cleanup } = tempHome("morndo-keyed-");
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  const daemon = await startFakeSessiond(join("/tmp", `sd-${randomBytes(3).toString("hex")}`, "s.sock"), { protocol });
  process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
  const h = opsHarness({ home, socket: `s${randomBytes(3).toString("hex")}` });
  stops.push(async () => { h.close(); await daemon.close(); cleanup(); });
  const made = await daemon.direct("session.create", { title: "notes", cwd: work, engine: "claude" }) as { sessionId: string };
  return { daemon, h, sessionId: made.sessionId, work };
}

const acted = (daemon: FakeSessiond, method: string) => daemon.acted.filter(c => c.method === method);

describe("keyed calls to the session daemon", () => {
  it("pass the op's key as the idempotency key of every acting call that takes one", async () => {
    const { daemon, h, sessionId } = await world(KEYED);
    await h.call("session.send", { as: AS, sessionId, text: "the morning note" }, { key: "hub:send-1" });
    await h.call("session.answer", { as: AS, sessionId, actionId: "req-1", answer: { kind: "allow" } }, { key: "hub:answer-1" });
    await h.call("session.interrupt", { as: AS, sessionId }, { key: "hub:interrupt-1" });
    await h.call("session.restart", { as: AS, sessionId }, { key: "hub:restart-1" });
    await h.call("session.create", { as: AS, title: "notes", engine: "claude", prompt: "the first words" }, { key: "hub:create-1" });
    const keys = Object.fromEntries(daemon.calls.filter(c => c.params.idempotencyKey !== undefined).map(c => [c.method, c.params.idempotencyKey]));
    expect(keys).toEqual({
      "session.send": "hub:create-1:prompt", "session.answer": "hub:answer-1", "session.interrupt": "hub:interrupt-1",
      "session.restart": "hub:restart-1", "session.create": "hub:create-1",
    });
    expect(daemon.calls.find(c => c.method === "session.send" && c.params.text === "the morning note")?.params.idempotencyKey).toBe("hub:send-1");
  });

  it("settle a send in doubt by its key: the daemon answers the first outcome and sends nothing again", async () => {
    const { daemon, h, sessionId } = await world(KEYED);
    daemon.swallowNext("session.send");
    const args = { as: AS, sessionId, text: "the morning note" };
    const first = await h.call("session.send", args, { key: "hub:send-lost", timeoutMs: 3000 });
    expect(first.ok ? "ok" : `${first.error.code}/${first.error.executed}`).toBe("internal/maybe");
    const again = await h.call("session.send", args, { key: "hub:send-lost", timeoutMs: 3000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(acted(daemon, "session.send"), "sent once").toHaveLength(1);
    expect(daemon.calls.filter(c => c.method === "session.history"), "no text was matched").toHaveLength(0);
    expect(h.doneKeys.status("hub:send-lost").state).toBe("done");
  });

  it("send once on the retry when the first try never reached the daemon", async () => {
    const { daemon, h, sessionId } = await world(KEYED);
    daemon.stallNext("session.send");
    const args = { as: AS, sessionId, text: "the noon note" };
    const first = await h.call("session.send", args, { key: "hub:send-stalled", timeoutMs: 3000 });
    expect(first.ok ? "ok" : `${first.error.code}/${first.error.executed}`).toBe("internal/maybe");
    const again = await h.call("session.send", args, { key: "hub:send-stalled", timeoutMs: 3000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(acted(daemon, "session.send"), "sent once").toHaveLength(1);
  });

  it("settle an answer, an interrupt and a restart in doubt by their keys", async () => {
    const { daemon, h, sessionId } = await world(KEYED);
    const tries: [string, Record<string, unknown>][] = [
      ["session.answer", { as: AS, sessionId, actionId: "req-2", answer: { kind: "deny", message: "not now" } }],
      ["session.interrupt", { as: AS, sessionId }],
      ["session.restart", { as: AS, sessionId }],
    ];
    for (const [op, args] of tries) {
      daemon.swallowNext(op);
      const first = await h.call(op, args, { key: `hub:${op}`, timeoutMs: 3000 });
      expect(first.ok ? "ok" : `${first.error.code}/${first.error.executed}`, op).toBe("internal/maybe");
      const again = await h.call(op, args, { key: `hub:${op}`, timeoutMs: 3000 });
      expect(again.ok, `${op}: ${JSON.stringify(again)}`).toBe(true);
      expect(acted(daemon, op), `${op} was carried out once`).toHaveLength(1);
    }
  });

  it("leave a send in doubt uncertain against a daemon that takes no keys, whatever its history says", async () => {
    const { daemon, h, sessionId } = await world("1.4.0");
    daemon.itemText = "the evening note";
    daemon.swallowNext("session.send");
    const args = { as: AS, sessionId, text: "the evening note" };
    await h.call("session.send", args, { key: "hub:send-old", timeoutMs: 3000 });
    const again = await h.call("session.send", args, { key: "hub:send-old", timeoutMs: 3000 });
    expect(again.ok ? "ok" : `${again.error.code}/${again.error.executed}`).toBe("uncertain/maybe");
    expect(acted(daemon, "session.send"), "sent once").toHaveLength(1);
  });
});
