import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { start } from "../src/main.ts";

it("answers comments and follow-ups in order and lists open comments first", async () => {
  const server = await start("dev", 0);
  const feed = new WebSocket(`ws://127.0.0.1:${server.port}/api/cockpit/feed`);
  const changes: { commentId: string; seq: number }[] = [];
  feed.on("message", frame => {
    const bytes = Array.isArray(frame) ? Buffer.concat(frame) : Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
    const event = JSON.parse(bytes.toString("utf8")) as { type: string; commentId: string; seq: number };
    if (event.type === "comment.changed") changes.push(event);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      feed.once("open", resolve);
      feed.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.port}/api/cockpit`;
    const act = async (type: string, key: string, fields: object) => {
      const response = await fetch(base + "/actions", {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ type, ...fields }),
      });
      expect(response.status, type).toBe(200);
      return await response.json() as { comment: { id: string; recipient: { name: string } } };
    };
    const thread = async (id: string) => await (await fetch(base + "/comments/" + id)).json() as {
      messages: { text: string; author: { name: string; kind: string } }[];
    };
    const page = { kind: "topic", id: "web" };
    const fields = {
      page, target: { kind: "item", item: { kind: "task", id: "shipment-filters", label: "Shipment filters" } },
      text: "Could you check the sample?",
    };
    const created = await act("comment.create", "create-1", fields);
    const { comment } = created;
    expect(comment.recipient.name).toBe("Reviewer");
    await expect.poll(async () => (await thread(comment.id)).messages).toMatchObject([
      { text: "Could you check the sample?" }, { author: { name: "Reviewer", kind: "agent" } },
    ]);
    expect(await act("comment.create", "create-1", fields)).toEqual(created);
    await act("comment.reply", "reply-1", { commentId: comment.id, text: "Also check the empty case." });
    await expect.poll(async () => (await thread(comment.id)).messages).toMatchObject([
      { text: "Could you check the sample?" }, { author: { name: "Reviewer" } },
      { text: "Also check the empty case." }, { author: { name: "Reviewer" } },
    ]);
    const next = await act("comment.create", "create-2", {
      page, target: { kind: "section", sectionId: "lanes", label: "Lanes" }, recipientId: "reviewer", text: "Check the lanes.",
    });
    expect(next.comment.recipient.name).toBe("Reviewer");
    await act("comment.resolve", "resolve-1", { commentId: next.comment.id });
    const list = await fetch(base + "/comments?kind=topic&id=web");
    expect(await list.json()).toMatchObject({ items: [
      { id: comment.id, state: "open" }, { id: next.comment.id, state: "resolved" },
    ] });
    await act("comment.reopen", "reopen-1", { commentId: next.comment.id });
    await expect.poll(() => changes.filter(event => event.commentId === comment.id)).toHaveLength(4);
    expect(changes.every((event, index) => index === 0 || event.seq > changes[index - 1]!.seq)).toBe(true);
  } finally {
    feed.terminate();
    await server.close();
  }
});
