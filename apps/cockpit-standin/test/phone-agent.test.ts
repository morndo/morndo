import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { DecisionView, LaneView, SidebarView, ThreadView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../../ios/scripts/standin.mjs", import.meta.url));

async function withPhone(mode: string[], run: (root: string) => Promise<void>) {
  const child = spawn(process.execPath, [script, ...mode], { stdio: ["ignore", "pipe", "inherit"] });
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
    await run(address + "/api/cockpit");
  } finally {
    child.kill();
    await closed;
  }
}

function act(root: string, key: string, command: object) {
  return fetch(root + "/actions", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(command),
  });
}

it("accepts a written answer to a design question with options and reopens it on undo", async () => {
  await withPhone(["--design"], async root => {
    const read = async () => {
      const response = await fetch(root + "/decisions/d1");
      expect(response.status).toBe(200);
      return await response.json() as DecisionView;
    };
    const question = await read();
    expect(question.state).toBe("open");
    expect(question.options?.length).toBeGreaterThan(0);
    const change = { type: "decision.change", decisionId: question.id, text: "Try the blue page" };
    expect((await act(root, "phone-write", change)).status).toBe(200);
    expect(await read()).toMatchObject({ state: "answered", doneNote: "Sent: Written answer", canUndo: true });
    expect((await act(root, "phone-undo", { type: "decision.undo", decisionId: question.id })).status).toBe(200);
    expect(await read()).toMatchObject({ state: "open", doneNote: question.doneNote, canUndo: false, changeRequest: null });
  });
});

it.each(["--design", "--plain"])("serves the phone roster's agent and transcript in %s", async mode => {
  await withPhone([mode], async root => {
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
    const send = { type: "message.send", threadId, text: "Check the fold.", page: { kind: "lane", id: lane.id } };
    expect((await act(root, "sample-phone-send", send)).status).toBe(200);
    const after = await (await fetch(root + "/threads/" + threadId)).json() as ThreadView;
    expect(after.messages.at(-1)?.author.kind).toBe("person");

    if (mode === "--design") {
      const session = await (await fetch(root + "/lanes/help")).json() as LaneView;
      expect(session.session?.state).toBe("running");
      expect(lane.acts).toEqual(expect.arrayContaining([expect.objectContaining({ id: "stop" })]));
      const stop = await act(root, "sample-phone-stop", { type: "lane.act", act: "stop", laneId: lane.id });
      expect(stop.status).toBe(200);
      const stopped = await (await fetch(root + "/lanes/" + lane.id)).json() as LaneView;
      expect(stopped.acts).toEqual([]);
      const offline = await act(root, "sample-offline-send", send);
      expect(offline.status).toBe(200);
      expect(await offline.json()).toMatchObject({ message: { delivery: { state: "failed" } } });
    }
  });
});

it("serves both files on the interactive Offer writer's thread", async () => {
  await withPhone([], async root => {
    const thread = await fetch(root + "/threads/lane:sequence-b");
    expect(thread.status).toBe(200);
    const { messages } = await thread.json() as ThreadView;
    const attachments = messages.filter(message => message.attachment);
    expect(attachments.map(message => message.text)).toEqual([
      "offer-notes.txt — The draft for review.",
      "offer-counts.txt",
    ]);
    for (const message of attachments) {
      const file = new URL(message.attachment!.url, root);
      expect(file.pathname).toMatch(/^\/api\/files\/[a-f0-9]{32}$/);
      const downloaded = await fetch(root + file.pathname.slice("/api".length));
      expect(downloaded.status).toBe(200);
      expect((await downloaded.text()).length).toBeGreaterThan(0);
    }
  });
});
