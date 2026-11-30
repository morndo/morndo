import { expect, it } from "vitest";
import { start } from "../src/main.ts";

it("answers comments and follow-ups in order and lists open comments first", async () => {
  const server = await start("dev", 0);
  try {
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
    const { comment } = await act("comment.create", "create-1", {
      page, target: { kind: "item", item: { kind: "task", id: "shipment-filters", label: "Shipment filters" } },
      text: "Could you check the sample?",
    });
    expect(comment.recipient.name).toBe("Reviewer");
    await expect.poll(async () => (await thread(comment.id)).messages).toMatchObject([
      { text: "Could you check the sample?" }, { author: { name: "Reviewer", kind: "agent" } },
    ]);
    await act("comment.reply", "reply-1", { commentId: comment.id, text: "Also check the empty case." });
    await expect.poll(async () => (await thread(comment.id)).messages).toMatchObject([
      { text: "Could you check the sample?" }, { author: { name: "Reviewer" } },
      { text: "Also check the empty case." }, { author: { name: "Reviewer" } },
    ]);
    const next = await act("comment.create", "create-2", {
      page, target: { kind: "section", sectionId: "lanes", label: "Lanes" }, text: "Check the lanes.",
    });
    await act("comment.resolve", "resolve-1", { commentId: next.comment.id });
    const list = await fetch(base + "/comments?kind=topic&id=web");
    expect(await list.json()).toMatchObject({ items: [
      { id: comment.id, state: "open" }, { id: next.comment.id, state: "resolved" },
    ] });
  } finally {
    await server.close();
  }
});
