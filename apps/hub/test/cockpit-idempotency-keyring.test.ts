// A stored answer's fingerprint names the key it was made under (S3 review, finding 1, ADR-0048). The same key sent again
// after a restart: on the unchanged keyring, on a keyring the hub lost (a new key), and on that keyring after `morndo
// keyring add` brought the old key back. Each restart is a second Store on the same data directory. Keyring files live in
// the test's own temporary folder. Synthetic data only.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "@morndo/cockpit-api";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { addKeyringEntries } from "../src/console/keyring.ts";
import { expectContract } from "./helpers/cockpit.ts";
import { FILE, KEY, lanesWith, made, OWNER, pipelineRig } from "./helpers/pipeline-boot.ts";

const rig = pipelineRig();
const other = { ...FILE, text: "Check the other queue." };
const creates = (calls: { op: string }[]) => calls.filter(call => call.op === "session.create").length;
const sealed = () => ({ status: 409, body: { code: "conflict", status: 409 } });

describe("a key sent again after a restart, by what became of the keyring", () => {
  it("the unchanged keyring: the same body replays the answer, another body is idempotencyKeyReused", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const keys = join(rig.dir, "keys-a.json");
    const first = rig.boot(fleet.lanes, { keys: openKeyring({ path: keys }) });
    const one = await first.commands.run(OWNER, FILE, KEY);
    expect(one.status).toBe(200);
    first.stop();
    const second = rig.boot(fleet.lanes, { keys: openKeyring({ path: keys }) });
    const again = await second.commands.run(OWNER, FILE, KEY);
    expect(again.body).toEqual(one.body);
    expect(await second.commands.run(OWNER, other, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect(creates(fleet.calls)).toBe(1);
  });

  it("a lost keyring: the same key is 409 'use a new key', whatever the body, and nothing runs again", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const first = rig.boot(fleet.lanes, { keys: openKeyring({ path: join(rig.dir, "keys-a.json") }) });
    expect((await first.commands.run(OWNER, FILE, KEY)).status).toBe(200);
    first.stop();
    const second = rig.boot(fleet.lanes, { keys: openKeyring({ path: join(rig.dir, "keys-b.json") }) });
    const same = await second.commands.run(OWNER, FILE, KEY);
    expect(same).toMatchObject(sealed());
    expect(JSON.stringify(same.body)).toMatch(/new key/i);
    expect(await second.commands.run(OWNER, other, KEY)).toMatchObject(sealed());
    expect(creates(fleet.calls), "nothing ran a second time").toBe(1);
    const fresh = await second.commands.run(OWNER, FILE, "22222222-2222-4222-8222-222222222222");
    expect(fresh.status, "a new key works on the new keyring").toBe(200);
    expect(creates(fleet.calls)).toBe(2);
  });

  it("a mended keyring: the same body replays the stored answer again, another body is idempotencyKeyReused", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const old = join(rig.dir, "keys-a.json");
    const current = join(rig.dir, "keys-b.json");
    const first = rig.boot(fleet.lanes, { keys: openKeyring({ path: old }) });
    const one = await first.commands.run(OWNER, FILE, KEY);
    expect(one.status).toBe(200);
    first.stop();
    const lost = rig.boot(fleet.lanes, { keys: openKeyring({ path: current }) });
    expect(await lost.commands.run(OWNER, FILE, KEY)).toMatchObject(sealed());
    const fresh = await lost.commands.run(OWNER, FILE, "22222222-2222-4222-8222-222222222222");
    expect(fresh.status).toBe(200);
    lost.stop();
    expect(addKeyringEntries(current, old).added).toHaveLength(1);
    const mended = rig.boot(fleet.lanes, { keys: openKeyring({ path: current }) });
    const again = await mended.commands.run(OWNER, FILE, KEY);
    expect(again.status).toBe(200);
    expect(expectContract<CommandResult>("CommandResult", again.status, again.body).laneId).toBe(expectContract<CommandResult>("CommandResult", one.status, one.body).laneId);
    expect(again.body).toEqual(one.body);
    expect(await mended.commands.run(OWNER, other, KEY)).toMatchObject({ status: 409, body: { code: "idempotencyKeyReused" } });
    expect((await mended.commands.run(OWNER, FILE, "22222222-2222-4222-8222-222222222222")).body, "the key made on the new keyring still answers").toEqual(fresh.body);
    expect(creates(fleet.calls), "two commands ran, once each").toBe(2);
  });
});
