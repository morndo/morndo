// A keyed session.action answers with the whole action, and the copy kept for a replay does not keep the tool input.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpName } from "@morndo/protocol";
import { ALL_OPS } from "../src/config.ts";
import { openAgentDb, type AgentDb } from "../src/db/open.ts";
import { DoneKeys } from "../src/ops/done-keys.ts";
import { OpExecutor, effect, ok, type OpTable } from "../src/ops/executor.ts";
import { captureLog, tempHome } from "./helpers.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const open: { adb: AgentDb; cleanup: () => void }[] = [];
afterEach(() => { for (const o of open.splice(0)) { o.adb.close(); o.cleanup(); } });

describe("a stored session.action", () => {
  it("answers with the input and does not keep it for the replay", async () => {
    const h = tempHome();
    const adb = openAgentDb(join(h.home, "agent.db"));
    open.push({ adb, cleanup: h.cleanup });
    const action = {
      actionId: "act-1", kind: "tool", input: { cmd: "ls notes" }, inputSha256: "abc",
      toolName: "bash", title: "run", requestedAt: "2026-11-28T00:00:00.000Z",
    };
    const ops: OpTable = {
      "session.action": effect(() => "session", async () => ok<"session.action">({ action })),
    };
    const doneKeys = new DoneKeys(adb.db, Date.now);
    const ex = new OpExecutor({ ops, allowed: new Set<OpName>(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log });
    const args = { as: { personId: "ada-lane" }, sessionId: SID, actionId: "act-1" };
    const first = await ex.handle({ id: "r1", op: "session.action", args, key: "hub:act", timeoutMs: 4000 });
    expect(first.ok && first.result).toMatchObject({ action });
    const stored = doneKeys.status("hub:act");
    expect(stored.state).toBe("done");
    if (stored.state !== "done") return;
    const kept = stored.outcome as { action?: Record<string, unknown> };
    expect(kept.action?.input).toBeUndefined();
    expect(kept.action?.inputSha256).toBe("abc");
    const again = await ex.handle({ id: "r2", op: "session.action", args, key: "hub:act", timeoutMs: 4000 });
    expect(again.ok && again.result).toMatchObject({ action: { actionId: "act-1", inputSha256: "abc" } });
    const replay = again.ok ? again.result as { action?: Record<string, unknown> } : {};
    expect(replay.action?.input).toBeUndefined();
  });
});
