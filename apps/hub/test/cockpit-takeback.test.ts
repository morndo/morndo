import { expect, it } from "vitest";
import type { CommandResult, DecisionQueueView } from "@morndo/cockpit-api";
import type { LedgerItem } from "../src/adapters/ledger.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

const MANAGER = "sample.session.2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const item: LedgerItem = {
  id: "ny-poster", need: "decision", title: "Print the sample poster?", shortTitle: null, summary: null, minutes: 1,
  options: [{ key: "print", label: "Print it" }, { key: "hold", label: "Hold it" }],
  link: null, details: null, ifNoAnswer: null, recommendation: "print", deadline: null, blocking: false,
  project: null, addedAt: Date.now() - 60_000, open: true, resolution: null, closedAt: null,
};

it("a repeated decision.undo with the same key answers the same and types nothing twice", async () => {
  const sent: string[] = [];
  const hub = await startInProcessHub({
    ledger: () => ({ ok: true, items: [item], at: Date.now() }),
    watch: { workers: () => [{ id: MANAGER, name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
    send: async (_lane, text) => { sent.push(text); return { problem: null, typedAt: Date.now() }; },
  });
  try {
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    const decisionId = expectContract<DecisionQueueView>("DecisionQueueView", queue.status, queue.body).items[0]!.id;
    const post = async (body: object, key: string) => {
      const got = await readCockpit(hub, "/api/cockpit/actions", cookie, {
        method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
      });
      return expectContract<CommandResult>("CommandResult", got.status, got.body);
    };
    await post({ type: "decision.choose", decisionId, option: "hold" }, "sample-choose");
    const first = await post({ type: "decision.undo", decisionId }, "sample-undo");
    expect(first.events).toContainEqual(expect.objectContaining({ type: "decision.changed", decisionId, state: "open" }));
    expect(await post({ type: "decision.undo", decisionId }, "sample-undo")).toEqual(first);
    expect(sent.map(line => line.split(" ")[0])).toEqual(["[tap", "[untap"]);
  } finally { await hub.close(); }
});

it.each([null, "Ready to print.", "Check the margins."])("keeps the summary and only adds distinct details (%s)", async details => {
  const hub = await startInProcessHub({
    ledger: () => ({ ok: true, items: [{ ...item, summary: "Ready to print.", details }], at: Date.now() }),
    watch: { workers: () => [{ id: MANAGER, name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
  });
  try {
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    const id = expectContract<DecisionQueueView>("DecisionQueueView", queue.status, queue.body).items[0]!.id;
    const view = await readCockpit(hub, "/api/cockpit/decisions/" + id, cookie);
    expect(view.body).toMatchObject({ context: "Ready to print.",
      sections: details === "Check the margins." ? [{ title: "Details", text: details }] : [] });
  } finally { await hub.close(); }
});
