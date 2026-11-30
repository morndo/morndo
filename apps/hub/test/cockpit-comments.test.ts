import { expect, it } from "vitest";
import { ManagerQueue } from "../src/application/manager-queue.ts";

import { openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

it("persists one comment and feeds its changes for retried commands", async () => {
  const hub = await startInProcessHub();
  try {
    const cookie = await signedCookie(hub);
    const read = (path: string) => readCockpit(hub, "/api/cockpit" + path, cookie);
    const act = (type: string, key: string, fields: object) => readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ type, ...fields }),
    });
    const feed = await openFeed(hub, "/api/cockpit/feed", cookie);
    try {
      const target = { kind: "section", sectionId: "outcomes", label: "Outcomes" };
      const fields = { page: { kind: "brief" }, target, text: "Please check the sample." };
      const created = await act("comment.create", "create-1", fields);
      expect(created.status, "comment.create must be supported").toBe(200);
      const { comment } = created.body as { comment: { id: string } };
      expect(await act("comment.create", "create-1", fields)).toEqual(created);
      expect((await act("comment.resolve", "resolve-1", { commentId: comment.id })).status).toBe(200);
      expect((await read("/comments?kind=brief")).body).toMatchObject({
        items: [{ id: comment.id, state: "resolved", recipient: { id: "manager" }, target }],
      });
      expect((await act("comment.reopen", "reopen-1", { commentId: comment.id })).status).toBe(200);
      expect((await read(`/comments/${comment.id}`)).body).toMatchObject({ id: comment.id, state: "open" });
      await expect.poll(() => feed.messages.map(frame => JSON.parse(frame) as { type: string }).filter(frame => frame.type === "comment.changed")).toHaveLength(3);
    } finally {
      feed.ws.terminate();
    }
  } finally {
    await hub.close();
  }
});

it("delivers to the Manager's queue once and ignores repeated, foreign, and resolved agent replies", async () => {
  const submitted: { id: string; text: string }[] = [];
  const hub = await startInProcessHub({
    queue: store => new ManagerQueue({
      store, lane: "manager", on: true,
      deliveries: {
        async deliver({ id, lane, text }) {
          submitted.push({ id, text });
          return { ok: true, delivery: { id, node: "sample-node", target: { lane }, state: "queued", queuedAt: 1, notAfter: 2 } };
        },
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe() { return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  try {
    const cookie = await signedCookie(hub);
    const act = (type: string, key: string, fields: object) => readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ type, ...fields }),
    });
    const fields = { page: { kind: "brief" }, target: { kind: "section", sectionId: "sample", label: "Sample section" }, text: "Check the sample." };
    const [first, repeat] = await Promise.all([act("comment.create", "new", fields), act("comment.create", "new", fields)]);
    expect(first.status, "comment.create must accept a Manager delivery").toBe(200);
    expect(repeat).toEqual(first);
    const { comment: { id } } = first.body as { comment: { id: string } };
    await expect.poll(() => submitted).toMatchObject([{ text: expect.stringContaining('"Sample section"') }]);
    expect(submitted[0]?.text).toContain(`\n[reply ${id}]`);

    const reply = (secret: string, text: string, lane?: string) => fetch(hub.base + "/api/agent/comments", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...(lane ? { "x-morndo-lane": lane } : {}) },
      body: JSON.stringify({ text }),
    });
    const manager = hub.agents.issue("sample-manager", "manager").secret;
    const worker = hub.agents.issue("sample-worker", "worker").secret;
    expect((await reply(worker, `[reply ${id}] Foreign answer.`, "sample-worker")).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Checked.\n[reply unknown-comment] Ignore this.`)).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Checked.`)).status).toBe(200);

    const followup = { commentId: id, text: "Check another example." };
    expect((await act("comment.reply", "follow-up", followup)).status).toBe(200);
    expect((await act("comment.reply", "follow-up", followup)).status).toBe(200);
    await expect.poll(() => submitted).toHaveLength(2);
    expect(submitted[1]?.text).toContain("Check another example.");

    expect((await act("comment.resolve", "resolve", { commentId: id })).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Too late.`)).status).toBe(200);
    expect((await act("comment.reopen", "reopen", { commentId: id })).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Too late.`)).status).toBe(200);
    const thread = await readCockpit(hub, `/api/cockpit/comments/${id}`, cookie);
    expect(thread.body).toMatchObject({ messages: [
      { text: "Check the sample." }, { text: "Checked.", author: { id: "manager" } }, { text: followup.text },
    ] });
  } finally {
    await hub.close();
  }
});
