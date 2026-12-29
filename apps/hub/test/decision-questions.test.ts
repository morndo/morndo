import { expect, it } from "vitest";
import type { CommandResult, CommentsView, DecisionQueueView } from "@morndo/cockpit-api";
import type { LedgerItem } from "../src/adapters/ledger.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

const item: LedgerItem = {
  id: "ny-cover", need: "decision", title: "Which cover goes to print?", shortTitle: "Cover for print",
  summary: "Two covers are ready.", minutes: 2,
  options: [{ key: "a", label: "The blue one" }, { key: "b", label: "The green one" }],
  link: null, details: null, ifNoAnswer: "Nothing is printed.", recommendation: "a", deadline: Date.now() + 3_600_000,
  blocking: false, project: "Sample print room", addedAt: Date.now() - 60_000, open: true, resolution: null, closedAt: null,
};

it("a question under a decision leaves it open, reaches the asker, and shows the answer in the same place after a restatement", async () => {
  const items = [item];
  const typed: { id: string; text: string }[] = [];
  const observation = new ObservationService({
    listWorkers: async () => [{ id: "%6", name: "manager", location: "sample", node: "sample-node", offline: false }],
    captureMany: async () => new Map(),
  }, 1000);
  const hub = await startInProcessHub({
    observation,
    ledger: () => ({ ok: true, items, at: Date.now() }),
    steering: store => new SteeringService(store, { send: async (id, text) => {
      typed.push({ id, text }); return { problem: null, typedAt: Date.now() };
    } }),
  });
  try {
    await observation.poll();
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const decisionId = async () => {
      const got = await readCockpit(hub, "/api/cockpit/decisions", cookie);
      const view = expectContract<DecisionQueueView>("DecisionQueueView", got.status, got.body);
      return view.items[0]!.id;
    };
    const thread = async (id: string) => {
      const got = await readCockpit(hub, `/api/cockpit/comments?kind=decision&id=${id}`, cookie);
      return expectContract<CommentsView>("CommentsView", got.status, got.body).items;
    };
    const id = await decisionId();
    const asked = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "sample-question" },
      body: JSON.stringify({
        type: "comment.create", page: { kind: "decision", id },
        target: { kind: "item", item: { kind: "decision", id, label: "Cover for print" } }, text: "What does the green one cost?",
      }),
    });
    const comment = expectContract<CommandResult>("CommandResult", asked.status, asked.body).comment!;
    expect(comment.recipient.id).toBe("manager");
    await expect.poll(() => typed).toEqual([{ id: "%6", text: expect.stringContaining("What does the green one cost?") }]);
    expect(typed[0]!.text).toContain("This is a question about an open decision, not an answer to it.");
    expect(hub.escalations.board().items.find(ask => ask.id === "ny-cover")).toMatchObject({ status: "open", decision: null });

    const token = hub.agents.issue("sample-manager", "manager").secret;
    const reply = await hub.post("/api/agent/comments", { text: `[reply ${comment.id}] The same as the blue one.` },
      { authorization: `Bearer ${token}` });
    expect(reply.status).toBeLessThan(300);
    expect((await thread(id))[0]!.messages.map(message => message.text))
      .toEqual(["What does the green one cost?", "The same as the blue one."]);

    items[0] = { ...item, summary: "Two covers are ready. Both cost the same." };
    hub.escalations.poll();
    const restated = await decisionId();
    expect(restated).not.toBe(id);
    expect((await thread(restated)).map(entry => entry.id)).toEqual([comment.id]);
  } finally { await hub.close(); }
});
