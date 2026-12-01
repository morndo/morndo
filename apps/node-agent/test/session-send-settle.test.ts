// A session.send whose done key was left started is settled by asking the session daemon about that key (review round
// 01, item 5): the same send again, with the key. A daemon that takes keys answers the first outcome without sending
// again, or sends once when the first try never reached it; never by matching the session's history. Against a daemon
// from before keys the send stays in doubt. Every name and text here is made up.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_OPS } from "../src/config.ts";
import { openAgentDb } from "../src/db/open.ts";
import { argsHash, DoneKeys } from "../src/ops/done-keys.ts";
import { OpExecutor, type OpTable } from "../src/ops/executor.ts";
import { captureLog, tempHome } from "./helpers.ts";
import { daemonAt, scripted, stopScripted } from "./scripted-sessiond.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };
const TEXT = "the morning note";
const KEY = "fleet:lane-events:9";

const homes: { cleanup: () => void }[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) home.cleanup();
  await stopScripted();
});

// A daemon that keeps the keys of the sends it carried out, as morndo-sessiond does from protocol 1.5.0 on.
async function keyedDaemon(protocol: string, history: unknown[] = []) {
  const seen = new Set<string>();
  let sent = 0;
  const sock = await scripted((method, params) => {
    if (method === "session.history") return { items: history };
    if (method !== "session.send") return undefined;
    const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey : null;
    const repeat = protocol >= "1.5.0" && key !== null && seen.has(key);
    if (!repeat) sent += 1;
    if (key !== null) seen.add(key);
    return {};
  }, { protocol });
  return { sock, sent: () => sent, remember: (key: string) => { seen.add(key); sent += 1; } };
}

function executor(path: string) {
  const home = tempHome();
  homes.push(home);
  const adb = openAgentDb(join(home.home, "agent.db"));
  const doneKeys = new DoneKeys(adb.db);
  const ex = new OpExecutor({
    ops: daemonAt(path).ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
  });
  return { adb, doneKeys, ex };
}

const args = { as: AS, sessionId: SID, text: TEXT };

describe("a session.send left started", () => {
  it("is done without a second send when the daemon knows its key", async () => {
    const daemon = await keyedDaemon("1.5.0");
    const { adb, doneKeys, ex } = executor(daemon.sock.path);
    // the first try reached the daemon, and its answer was lost
    daemon.remember(KEY);
    expect(await doneKeys.start(KEY, argsHash("session.send", args))).toBe(true);
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(daemon.sent(), "sent once").toBe(1);
    expect(daemon.sock.calls.find(c => c.method === "session.send")?.params.idempotencyKey).toBe(KEY);
    expect(doneKeys.status(KEY).state).toBe("done");
    adb.close();
  });

  it("sends once when the daemon does not know its key: the first try never reached it", async () => {
    const daemon = await keyedDaemon("1.5.0");
    const { adb, doneKeys, ex } = executor(daemon.sock.path);
    expect(await doneKeys.start(KEY, argsHash("session.send", args))).toBe(true);
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(daemon.sent(), "sent once").toBe(1);
    expect(doneKeys.status(KEY).state).toBe("done");
    adb.close();
  });

  it("is never settled from the session's history", async () => {
    const daemon = await keyedDaemon("1.5.0", [{ kind: "user", text: TEXT, marker: KEY }]);
    const { adb, doneKeys, ex } = executor(daemon.sock.path);
    expect(await doneKeys.start(KEY, argsHash("session.send", args))).toBe(true);
    await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(daemon.sock.calls.filter(c => c.method === "session.history")).toHaveLength(0);
    adb.close();
  });

  it("stays in doubt against a daemon that takes no keys, whatever its history holds", async () => {
    const daemon = await keyedDaemon("1.4.0", [{ kind: "user", text: TEXT, marker: KEY }]);
    const { adb, doneKeys, ex } = executor(daemon.sock.path);
    expect(await doneKeys.start(KEY, argsHash("session.send", args))).toBe(true);
    const again = await ex.handle({ id: "r2", op: "session.send", args, key: KEY, timeoutMs: 4000 });
    expect(again.ok ? "ok" : `${again.error.code}/${again.error.executed}`).toBe("uncertain/maybe");
    expect(daemon.sent(), "nothing was sent").toBe(0);
    expect(doneKeys.status(KEY).state).toBe("started");
    adb.close();
  });
});
