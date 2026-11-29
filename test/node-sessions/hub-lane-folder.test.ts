// A session lane's folder, through the hub on the real fleet, node agent and daemon (hub relay round 05, RT; the rig is
// hub-relay-rig.ts). The hub never names a folder for lane.file: the node makes one under its lanes root (round 04's
// ruling; this test moved here from apps/hub/test/cockpit-session-file.test.ts, which ran on the retired fake fleet).
// That folder goes with the lane only while it holds nothing: a folder with the agent's work in it survives the
// lane's removal (round 05's ruling on hub-relay.test.ts test 40, as amended). Synthetic data only.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startRig, type HubRig, type Rig } from "./hub-relay-rig.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("a session lane's folder, through the hub", () => {
  let rig: Rig;
  let h: HubRig | null = null;
  beforeAll(async () => { rig = await startRig(); });
  afterAll(async () => { await rig?.close(); });
  afterEach(async () => {
    await h?.close();
    h = null;
    await rig?.sweep();
  });

  it("files a lane with no folder named, and the node runs it in a folder of its own under its lanes root", async () => {
    h = await rig.hub();
    const key = randomUUID().toUpperCase();
    const filed = await h.act({ type: "lane.file", text: "Draft the note.", engine: "claude" }, key);
    const created = rig.tap.opsOf("session.create");
    const first = created[0];
    const result = first && isRecord(first.answer) && isRecord(first.answer.result) ? first.answer.result : null;
    const sessionId = typeof result?.sessionId === "string" ? result.sessionId : "";
    const record = sessionId ? await rig.until("the daemon's record of the new session", () => rig.info(sessionId)) : null;
    const cwd = record && typeof record.cwd === "string" ? record.cwd : "";
    expect({
      status: filed.status,
      count: created.length,
      cwd: first && "cwd" in first.args ? first.args.cwd : null,
      key: first?.key ?? null,
      engine: first?.args.engine ?? null,
      prompt: first?.args.prompt ?? null,
      underRoot: cwd.startsWith(join(realpathSync(rig.agent.home), "Morndo", "lanes")),
    }, "lane.file names no folder, keyed cockpit:<key>, and the node makes the folder").toEqual({
      status: 200, count: 1, cwd: null, key: `cockpit:${key}`, engine: "claude", prompt: "Draft the note.", underRoot: true,
    });
  });

  it("keeps the lane's folder, and the agent's work in it, when the lane is removed", async () => {
    const lane = await rig.session("work", { prompt: "remember the note" });
    const record = await rig.until("the session's folder", async () => {
      const got = await rig.info(lane.sessionId);
      return got && typeof got.cwd === "string" && got.cwd !== "" ? got : null;
    });
    const cwd = String(record.cwd);
    const made = existsSync(cwd) && cwd.startsWith(join(realpathSync(rig.agent.home), "Morndo", "lanes"));
    // The agent's work: what a turn would leave in the folder it runs in.
    writeFileSync(join(cwd, "notes.md"), "Kept after the lane.\n");
    await rig.op("session.stop", { sessionId: lane.sessionId, force: true });
    await rig.until("the session to exit", async () => (await rig.info(lane.sessionId))?.state === "exited");
    const removed = await rig.op("session.remove", { sessionId: lane.sessionId });
    await rig.until("the session to be gone", async () => (await rig.info(lane.sessionId)) === null);
    await delay(500);
    const kept = { folder: existsSync(cwd), work: existsSync(join(cwd, "notes.md")) ? readFileSync(join(cwd, "notes.md"), "utf8") : null };
    rmSync(cwd, { recursive: true, force: true });
    expect({ made, removed: removed.ok, kept }, "the folder that holds the agent's work survives the lane's removal").toEqual({
      made: true, removed: true, kept: { folder: true, work: "Kept after the lane.\n" },
    });
  });
});
