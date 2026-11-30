// A session.send whose done key was left started is settled from the session's history, within a short
// time, so a later lane-event batch is not held behind it for days. One send, then the key is done.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_OPS } from "../src/config.ts";
import { openAgentDb } from "../src/db/open.ts";
import { DoneKeys } from "../src/ops/done-keys.ts";
import { OpExecutor, type OpTable } from "../src/ops/executor.ts";
import { captureLog, tempHome } from "./helpers.ts";
import { daemonAt, scripted, stopScripted } from "./scripted-sessiond.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };
const TEXT = "the morning note";
const KEY = "fleet:lane-events:9";
const UNKNOWN_MS = 15_000;

const homes: { cleanup: () => void }[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) home.cleanup();
  await stopScripted();
});

describe("a session.send left started", () => {
  it("is done without a second send when the session already has the text", async () => {
    const sock = await scripted(method => (method === "session.history" ? { items: [{ kind: "user", text: TEXT }] } : undefined));
    const home = tempHome();
    homes.push(home);
    const adb = openAgentDb(join(home.home, "agent.db"));
    const daemon = daemonAt(sock.path);
    const doneKeys = new DoneKeys(adb.db);
    const ex = new OpExecutor({
      ops: daemon.ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
    });
    const args = { as: AS, sessionId: SID, text: TEXT };
    const first = await ex.handle({ id: "r1", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    adb.db.prepare("UPDATE done_keys SET state = 'started', outcome = NULL, at = ? WHERE key = ?").run(Date.now() - UNKNOWN_MS - 1_000, KEY);
    sock.calls.length = 0;
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(sock.calls.filter(c => c.method === "session.send")).toHaveLength(0);
    expect(doneKeys.status(KEY).state).toBe("done");
    adb.close();
  });

  it("does not take an earlier identical message as this send", async () => {
    const earlier = Date.now() - 60_000;
    const sock = await scripted(method => (method === "session.history" ? {
      items: [
        { kind: "user", text: TEXT, itemId: "user:1-0", at: earlier },
        { kind: "user", text: TEXT, itemId: "user:2-0" },
      ],
    } : undefined));
    const home = tempHome();
    homes.push(home);
    const adb = openAgentDb(join(home.home, "agent.db"));
    const daemon = daemonAt(sock.path);
    const doneKeys = new DoneKeys(adb.db);
    const ex = new OpExecutor({
      ops: daemon.ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
    });
    const args = { as: AS, sessionId: SID, text: TEXT };
    await ex.handle({ id: "r1", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    adb.db.prepare("UPDATE done_keys SET state = 'started', outcome = NULL, at = ? WHERE key = ?").run(Date.now() - UNKNOWN_MS - 1_000, KEY);
    const before = sock.calls.filter(c => c.method === "session.send").length;
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(sock.calls.filter(c => c.method === "session.send")).toHaveLength(before + 1);
    adb.close();
  });

  it("settles a repeat from this delivery's marker, not from an earlier copy of the text", async () => {
    const earlier = Date.now() - 60_000;
    const sock = await scripted(method => (method === "session.history" ? {
      items: [
        { kind: "user", text: TEXT, itemId: "user:1-0", at: earlier },
        { kind: "user", text: TEXT, marker: KEY },
      ],
    } : undefined));
    const home = tempHome();
    homes.push(home);
    const adb = openAgentDb(join(home.home, "agent.db"));
    const daemon = daemonAt(sock.path);
    const doneKeys = new DoneKeys(adb.db);
    const ex = new OpExecutor({
      ops: daemon.ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
    });
    const args = { as: AS, sessionId: SID, text: TEXT };
    await ex.handle({ id: "r1", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    adb.db.prepare("UPDATE done_keys SET state = 'started', outcome = NULL, at = ? WHERE key = ?").run(Date.now() - UNKNOWN_MS - 1_000, KEY);
    sock.calls.length = 0;
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(sock.calls.filter(c => c.method === "session.send")).toHaveLength(0);
    expect(doneKeys.status(KEY).state).toBe("done");
    adb.close();
  });

  it("sends once when the session does not have the text and the unknown wait has passed", async () => {
    const sock = await scripted();
    const home = tempHome();
    homes.push(home);
    const adb = openAgentDb(join(home.home, "agent.db"));
    const daemon = daemonAt(sock.path);
    const doneKeys = new DoneKeys(adb.db);
    const ex = new OpExecutor({
      ops: daemon.ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
    });
    const args = { as: AS, sessionId: SID, text: TEXT };
    await ex.handle({ id: "r1", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    adb.db.prepare("UPDATE done_keys SET state = 'started', outcome = NULL, at = ? WHERE key = ?").run(Date.now() - UNKNOWN_MS - 1_000, KEY);
    const before = sock.calls.filter(c => c.method === "session.send").length;
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(sock.calls.filter(c => c.method === "session.send")).toHaveLength(before + 1);
    expect(doneKeys.status(KEY).state).toBe("done");
    adb.close();
  });
});
