import { afterEach, expect, it } from "vitest";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { readCockpit } from "./helpers/cockpit.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { run } from "../../board-cli/src/cli.ts";

let hub: InProcessHub | undefined;
afterEach(async () => { await hub?.close(); });

it("allows only the manager role and exposes the schedule to the owner", async () => {
  hub = await startInProcessHub({ now: () => Date.parse("2026-03-29T07:55:00Z") });
  const owner = await hub.cookie();
  const worker = hub.agents.issue("Sample worker", "worker");
  const manager = hub.agents.issue("Sample manager", "manager");
  const call = (action: string, credential: string, method = "POST") => fetch(
    `${hub!.base}/api/agent/brief/${action}`, {
      method, headers: { authorization: `Bearer ${credential}`, "x-morndo-lane": "manager" },
    },
  );
  for (const action of ["start", "stop", "facts", "file"]) {
    expect((await call(action, worker.secret, action === "facts" ? "GET" : "POST")).status).toBe(403);
  }
  expect((await call("start", manager.secret)).status).toBe(200);
  expect(await readCockpit(hub, "/api/cockpit/briefs", owner)).toMatchObject({ status: 200 });
  const member = await makeFixtureMember(hub, "active");
  expect(await readCockpit(hub, "/api/cockpit/brief", member.cookie)).toMatchObject({ status: 200, body: { written: null } });
  for (const suffix of ["", "/2026-03-29T08:00"]) {
    expect(await readCockpit(hub, "/api/cockpit/briefs" + suffix, member.cookie)).toMatchObject({ status: 403 });
  }
  expect((await call("stop", manager.secret)).status).toBe(200);
  expect(await readCockpit(hub, "/api/cockpit/brief", owner)).toMatchObject({ status: 200, body: { written: null } });
});

it("says what an older hub is missing and exits nonzero", async () => {
  const errors: string[] = [];
  const code = await run(["brief", "facts", "--json"], { MORNDO_HUB: "https://hub.example.test", MORNDO_AGENT_TOKEN: "sample" }, {
    fetch: async () => Response.json({ error: "no such route" }, { status: 404 }),
    lane: async () => "sample-manager", out: () => {}, err: line => errors.push(line),
  });
  expect(code).toBe(1);
  expect(errors).toEqual(["This hub does not know scheduled briefs yet."]);
});
