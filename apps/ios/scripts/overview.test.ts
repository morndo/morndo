import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sampleOverview } from "../../cockpit-standin/src/overview.ts";
import { startInProcessHub } from "../../hub/test/inprocess-hub.ts";

const route = "/api/cockpit/overview";
const at = "2026-10-04T11:00:00Z";

// Both tests share this response. Only the JSON body goes in the app fixtures.
await test("the phone fixture matches the office overview read through the hub", async t => {
  const hub = await startInProcessHub({ now: () => Date.parse(at) });
  t.after(() => hub.close());
  const headers = { cookie: `__Host-morndo=${await hub.cookie()}` };
  const read = () => fetch(hub.base + route, { headers });
  const empty = await read();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { sheet: null });

  const { sheet } = sampleOverview(at);
  assert.ok(sheet);
  const writer = hub.agents.issue("Kite Workshop", "manager");
  const write = await fetch(hub.base + route, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-morndo-lane": "manager",
      authorization: `Bearer ${writer.secret}`,
    },
    body: JSON.stringify({ expectedVersion: 0, sheet }),
  });
  assert.equal(write.status, 200, await write.text());

  const response = await read();
  assert.equal(response.status, 200);
  const actual = await response.json();
  const fixture = new URL("../MorndoTests/Fixtures/overview-route.json", import.meta.url);
  assert.deepStrictEqual(actual, JSON.parse(readFileSync(fixture, "utf8")));
});
