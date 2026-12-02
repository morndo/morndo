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
      page, target: { kind: "section", sectionId: "lanes", label: "Lanes" }, recipientId: "shipment-filters", text: "Check the lanes.",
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

it("sends a comment on an item to the agent working on it, and to the Manager only when none does", async () => {
  const server = await start("gtm", 0);
  try {
    const base = `http://127.0.0.1:${server.port}/api/cockpit`;
    const page = { kind: "topic", id: "partnerships" };
    const recipientOf = async (key: string, item: { kind: string; id: string; label: string }) => {
      const response = await fetch(base + "/actions", {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ type: "comment.create", page, target: { kind: "item", item }, text: "Who owns this?" }),
      });
      expect(response.status, key).toBe(200);
      return (await response.json() as { comment: { recipient: { name: string } } }).comment.recipient.name;
    };
    // The lane is led by a person; Call prep is the agent the page shows working on it.
    expect(await recipientOf("deal-brightmoor", { kind: "deal", id: "Brightmoor Retail", label: "Brightmoor Retail" })).toBe("Call prep");
    // An agent leads this lane.
    expect(await recipientOf("lane-brand-list", { kind: "lane", id: "brand-list", label: "200 brands that fit" })).toBe("Brand scout");
    // A person leads this lane and no agent works on it.
    expect(await recipientOf("lane-partner-stack", { kind: "lane", id: "partner-stack", label: "Tools for partner outreach" })).toBe("Manager");
  } finally {
    await server.close();
  }
});

it("takes the same recipients as the hub: the Manager, or a lane's cockpit id, and names the lane's agent", async () => {
  const server = await start("gtm", 0);
  try {
    const base = `http://127.0.0.1:${server.port}/api/cockpit`;
    const page = { kind: "topic", id: "partnerships" };
    const target = { kind: "item", item: { kind: "deal", id: "Brightmoor Retail", label: "Brightmoor Retail" } };
    const send = async (key: string, recipientId?: string) => {
      const response = await fetch(base + "/actions", {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ type: "comment.create", page, target, text: "Who owns this?", ...(recipientId ? { recipientId } : {}) }),
      });
      return { status: response.status, body: await response.json() as { comment?: { recipient: { id: string; name: string } } } };
    };
    // The default: the lane the item sits on, its agent named, its id the lane's.
    expect((await send("default")).body.comment?.recipient).toMatchObject({ id: "partner-calls", name: "Call prep" });
    // The Manager by its word.
    expect((await send("manager", "manager")).body.comment?.recipient).toMatchObject({ id: "manager", name: "Manager" });
    // Another lane of the page, by its id: its agent answers.
    expect((await send("lane", "outreach-wave-1")).body.comment?.recipient).toMatchObject({ id: "outreach-wave-1", name: "Sender" });
    // An agent's own id is not a recipient: the hub names lanes, not agents.
    expect((await send("agent", "sender")).status).toBe(404);
    expect((await send("nobody", "no-such-lane")).status).toBe(404);
  } finally {
    await server.close();
  }
});

it("answers with the lane's id, as the hub does, when the item has an owner who is an agent", async () => {
  const server = await start("gtm", 0);
  try {
    const base = `http://127.0.0.1:${server.port}/api/cockpit`;
    const page = { kind: "lane", id: "brand-list" };
    // The lane's own lead is an agent, so a step's owner is that agent.
    const response = await fetch(base + "/actions", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "step-owner" },
      body: JSON.stringify({ type: "comment.create", page, target: { kind: "item", item: { kind: "step", id: "step-1", label: "A step" } }, text: "Who checks this?" }),
    });
    expect(response.status).toBe(200);
    const { comment } = await response.json() as { comment: { recipient: { id: string; name: string } } };
    expect(comment.recipient.id, "the lane's id, never the agent's own").toBe("brand-list");
    expect(comment.recipient.name).toBe("Brand scout");
  } finally {
    await server.close();
  }
});

it("keeps an agent's answer that comes after the thread was resolved, as the hub does", async () => {
  const server = await start("dev", 0);
  try {
    const base = `http://127.0.0.1:${server.port}/api/cockpit`;
    const act = async (type: string, key: string, fields: object) => {
      const response = await fetch(base + "/actions", {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ type, ...fields }),
      });
      expect(response.status, type).toBe(200);
      return await response.json() as { comment: { id: string } };
    };
    const created = await act("comment.create", "create-late", {
      page: { kind: "topic", id: "web" }, target: { kind: "section", sectionId: "lanes", label: "Lanes" },
      text: "Could you check the lanes?",
    });
    // The thread is resolved before the agent's answer is due; the answer is kept on it all the same.
    await act("comment.resolve", "resolve-late", { commentId: created.comment.id });
    await expect.poll(async () => {
      const thread = await (await fetch(base + "/comments/" + created.comment.id)).json() as { state: string; messages: { author: { kind: string } }[] };
      return { state: thread.state, authors: thread.messages.map(message => message.author.kind) };
    }, { timeout: 4000 }).toEqual({ state: "resolved", authors: ["person", "agent"] });
  } finally {
    await server.close();
  }
});
