import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { LaneView, SidebarView, ThreadView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../../ios/scripts/standin.mjs", import.meta.url));

it.each(["--design", "--plain"])("serves the phone roster's agent and transcript in %s", async mode => {
  const child = spawn(process.execPath, [script, mode], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  try {
    const lines = createInterface({ input: child.stdout });
    const address = await Promise.race([
      (async () => {
        for await (const line of lines) if (line.startsWith("http://")) return line;
        throw new Error("The phone stand-in closed its output.");
      })(),
      closed.then(() => { throw new Error("The phone stand-in exited before it bound a port."); }),
    ]);
    const root = address + "/api/cockpit";
    const roster = await (await fetch(root + "/sidebar")).json() as SidebarView;
    const rows = [...roster.groups.flatMap(group => group.lanes), ...roster.managerLanes];
    const agent = rows.find(row => row.title === (mode === "--plain" ? "Labels" : "Site builder"));
    expect(agent).toBeDefined();
    const laneResponse = await fetch(root + "/lanes/" + agent!.id);
    expect(laneResponse.status).toBe(200);
    const lane = await laneResponse.json() as LaneView;
    expect(lane.id).toBe(agent!.id);
    expect(lane.session).toBeNull();
    const threadId = "lane:" + lane.id;
    const thread = await fetch(root + "/threads/" + threadId);
    expect(thread.status).toBe(200);
    expect(await thread.json() as ThreadView).toMatchObject({ scope: "lane", id: threadId, suggestions: [] });
    const send = await fetch(root + "/actions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "sample-phone-send" },
      body: JSON.stringify({ type: "message.send", threadId, text: "Check the fold.", page: { kind: "lane", id: lane.id } }),
    });
    expect(send.status).toBe(200);
    const after = await (await fetch(root + "/threads/" + threadId)).json() as ThreadView;
    expect(after.messages.at(-1)?.author.kind).toBe("person");
  } finally {
    child.kill();
    await closed;
  }
});
