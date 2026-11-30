// A second message to the Manager while a permission is open. The runtime accepts it on stdin. The fleet
// still posts it as a pane delivery, so it is not delivered.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRig, type Rig } from "./hub-relay-rig.ts";

describe("a message while the Manager's permission is open", () => {
  let rig: Rig;
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => { await rig?.close(); });

  it("is accepted by session.send, not left for a pane", async () => {
    const resume = "11111111-1111-4111-8111-111111111111";
    const dir = join(rig.agent.home, ".local", "state", "morndo-node");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "manager-switch.json"), JSON.stringify({
      name: "manager", cwd: "/work/harbor", sessionId: resume, next: "create", trip: "trip-1",
    }), { mode: 0o600 });
    const made = await rig.op("session.create", { title: "manager", engine: "claude", resume });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const result = made.result as { sessionId?: string } | undefined;
    const sessionId = String(result?.sessionId ?? "");
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    await rig.until("the manager session is the lane", async () =>
      (await rig.direct.lanes()).some(l => l.name === "manager" && l.workerId === `pc.session.${sessionId}`));
    const asked = await rig.op("session.send", { sessionId, text: "SCENARIO permission" });
    expect(asked.ok, JSON.stringify(asked)).toBe(true);
    const action = await rig.action(sessionId);
    expect(typeof action.actionId === "string" || typeof action.toolName === "string").toBe(true);
    let failed: unknown = null;
    let delivery: { state?: string } | null = null;
    try {
      delivery = await rig.direct.deliver({ id: "hub:while-asking", lane: "manager", text: "the second note" });
    } catch (e) { failed = e; }
    expect(failed, failed instanceof Error ? failed.message : JSON.stringify(failed)).toBeNull();
    expect(delivery?.state).toBe("delivered");
  });
});
