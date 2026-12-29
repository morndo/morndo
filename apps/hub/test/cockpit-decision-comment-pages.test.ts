import { expect, it } from "vitest";
import type { CommandResult, CommentsView, DecisionQueueView, FeedEvent } from "@morndo/cockpit-api";
import { validate } from "@morndo/cockpit-api";
import type { LedgerItem } from "../src/adapters/ledger.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

const item: LedgerItem = {
  id: "ny-banner", need: "decision", title: "Which banner goes up?", shortTitle: null, summary: "Two banners are ready.", minutes: 1,
  options: [{ key: "a", label: "The red one" }, { key: "b", label: "The grey one" }],
  link: null, details: null, ifNoAnswer: null, recommendation: "a", deadline: null, blocking: false,
  project: null, addedAt: Date.now() - 60_000, open: true, resolution: null, closedAt: null,
};

it("a comment made before a restatement refreshes and is listed under the decision's current id", async () => {
  const items = [item];
  const typed: string[] = [];
  const observation = new ObservationService({
    listWorkers: async () => [{ id: "%6", name: "manager", location: "sample", node: "sample-node", offline: false }],
    captureMany: async () => new Map(),
  }, 1000);
  const hub = await startInProcessHub({
    observation,
    ledger: () => ({ ok: true, items, at: Date.now() }),
    steering: store => new SteeringService(store, { send: async (_id, text) => { typed.push(text); return { problem: null, typedAt: Date.now() }; } }),
  });
  try {
    await observation.poll();
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const decisionId = async () => {
      const got = await readCockpit(hub, "/api/cockpit/decisions", cookie);
      return expectContract<DecisionQueueView>("DecisionQueueView", got.status, got.body).items[0]!.id;
    };
    const id = await decisionId();
    const asked = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "sample-question" },
      body: JSON.stringify({
        type: "comment.create", page: { kind: "decision", id },
        target: { kind: "item", item: { kind: "decision", id, label: "Banner" } }, text: "Which is wider?",
      }),
    });
    const comment = expectContract<CommandResult>("CommandResult", asked.status, asked.body).comment!;
    items[0] = { ...item, summary: "Two banners are ready. Both are wide." };
    hub.escalations.poll();
    const restated = await decisionId();
    expect(restated).not.toBe(id);

    const feed = await openFeed(hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await expect.poll(() => feed.messages.length).toBe(1);
      const token = hub.agents.issue("sample-manager", "manager").secret;
      await hub.post("/api/agent/comments", { text: `[reply ${comment.id}] The grey one.` }, { authorization: `Bearer ${token}` });
      const changed = () => feed.messages.flatMap(raw => {
        const parsed = validate<FeedEvent>("FeedEvent", JSON.parse(raw));
        return parsed.ok && parsed.value.type === "comment.changed" ? [parsed.value.page] : [];
      });
      await expect.poll(changed).toContainEqual({ kind: "decision", id: restated });
      expect(changed()).not.toContainEqual({ kind: "decision", id });
    } finally { feed.ws.terminate(); }
    const listed = await readCockpit(hub, `/api/cockpit/comments?kind=decision&id=${restated}`, cookie);
    const thread = expectContract<CommentsView>("CommentsView", listed.status, listed.body);
    expect(thread.items.map(entry => [entry.id, entry.page])).toEqual([[comment.id, { kind: "decision", id: restated }]]);
    expect(thread.items[0]!.messages).toHaveLength(2);
    // Clients match a comment on its page and on its item: both name the decision as it is now.
    expect(thread.items[0]!.target).toEqual({ kind: "item", item: { kind: "decision", id: restated, label: "Banner" } });

    const replied = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "sample-follow-up" },
      body: JSON.stringify({ type: "comment.reply", commentId: comment.id, text: "And the red one?" }),
    });
    const after = expectContract<CommandResult>("CommandResult", replied.status, replied.body).comment!;
    expect([after.page, after.target.kind === "item" ? after.target.item.id : null]).toEqual([{ kind: "decision", id: restated }, restated]);
    await expect.poll(() => typed.at(-1)).toContain("And the red one?");
    expect(typed.at(-1)).toContain("This is a question about an open decision, not an answer to it.");
  } finally { await hub.close(); }
});
