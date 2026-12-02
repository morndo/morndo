// A stored answer is asked again under the caller's rights of now (S9, H3): the same Idempotency-Key and body answer what they
// answered, unless the caller may no longer see what that answer is about, and then they answer 403 and nothing is run. A
// reader's own preferences are theirs whatever they lose. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { CommandResult } from "@morndo/cockpit-api";
import { expectApiError, expectContract } from "./helpers/cockpit.ts";
import { PEOPLE, startRights, T1, T3, type Rig } from "./helpers/rights.ts";

let rig: Rig | null = null;
afterEach(async () => { await rig?.close(); rig = null; });

it("a stored answer is re-authorized: after losing access, the same key is 403", async () => {
  const r = rig = await startRights();
  const ada = PEOPLE.ada.id;
  const revoke = async (topic: string, who: string) =>
    expect((await r.post("owner", { type: "access.set", topicId: topic, personId: who, access: { kind: "none" } })).status).toBe(200);

  // a lane filed into the topic, a mark that it was seen, a move to the third topic, and her own preferences
  const filed = { type: "lane.file", text: "Read the replay logs.", topicId: T1 };
  const seen = { type: "topic.seen", topicId: T1 };
  const moved = { type: "lane.move", laneId: r.lanes.build, topicId: T3 };
  const prefs = { type: "prefs.set", chatMode: "sidebar" };
  const first: Record<string, { status: number; body: unknown }> = {};
  for (const [key, body] of [["rep-file", filed], ["rep-seen", seen], ["rep-move", moved], ["rep-prefs", prefs]] as const) {
    first[key] = await r.post("ada", body, key);
    expect(first[key]!.status, key).toBe(200);
  }
  const creates = () => r.fleet.creates().length;
  const created = creates();

  // while she holds the topics, the same key answers what it answered, and the owner's replay is the owner's
  for (const [key, body] of [["rep-file", filed], ["rep-seen", seen], ["rep-move", moved], ["rep-prefs", prefs]] as const) {
    const again = await r.post("ada", body, key);
    expect(again.status, `${key} replayed`).toBe(200);
    expect(again.body, key).toEqual(first[key]!.body);
  }
  expect(creates(), "a replay runs nothing").toBe(created);
  const ownerFirst = await r.post("owner", filed, "rep-owner-file");
  expect((await r.post("owner", filed, "rep-owner-file")).body).toEqual(ownerFirst.body);

  // she loses the third topic: the move's answer names it, and she may not see it again; the others stand
  await revoke(T3, ada);
  const lost = await r.post("ada", moved, "rep-move");
  expect(lost.status).toBe(403);
  expectApiError(403, lost.body);
  expect((await r.post("ada", filed, "rep-file")).status, "the lane's topic is still hers").toBe(200);
  expect((await r.post("ada", prefs, "rep-prefs")).status).toBe(200);

  // she loses the first: the filed lane and the seen mark are no longer hers to be told about
  await revoke(T1, ada);
  for (const [key, body] of [["rep-file", filed], ["rep-seen", seen]] as const) {
    const refused = await r.post("ada", body, key);
    expect(refused.status, `${key} after losing the topic`).toBe(403);
    expectApiError(403, refused.body);
  }
  const filedLane = (first["rep-file"]!.body as CommandResult).laneId!;
  expect(JSON.stringify((await r.post("ada", filed, "rep-file")).body), "the refusal repeats nothing of the answer").not.toContain(filedLane);
  expect(creates(), "nothing ran again").toBe(created + 1);
  // her preferences are her own whatever she holds, and a new key meets the rights as they are
  const mine = await r.post("ada", prefs, "rep-prefs");
  expect(expectContract<CommandResult>("CommandResult", mine.status, mine.body).ok).toBe(true);
  expect((await r.post("ada", seen, "rep-seen-new")).status).toBe(404);
  // the same key with another body is still the key's own refusal
  expect((await r.post("ada", { ...filed, text: "Another." }, "rep-file")).status).toBeGreaterThanOrEqual(400);
});
