// The brief and the Decide queue (H4.5, H4.6).
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@morndo/domain";
import type { BriefView, DecisionQueueView } from "@morndo/cockpit-api";
import { expectApiError, expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

const LEDE_NONE = "Nothing waits for you.";
const EMPTY_ART = { src: "", glass: "", position: "", index: 0, total: 0, title: "", manner: "", alt: "", credit: "" };

function question(n: number): Message {
  return {
    id: `q-${n}`, at: Date.now() - n, author: { kind: "agent", name: "manager" }, kind: "question", text: `Question ${n}?`,
    questionId: `qid-${n}`,
    questions: [{ question: `Question ${n}?`, header: "Ask", options: [{ label: "Yes", description: null }], multiSelect: false }],
  };
}

async function briefOf(started: InProcessHub): Promise<BriefView> {
  const cookie = await signedCookie(started);
  const got = await readCockpit(started, "/api/cockpit/brief", cookie);
  return expectContract<BriefView>("BriefView", got.status, got.body);
}

function expectEmptyBrief(view: BriefView, lede: string): void {
  expect(view.lede).toBe(lede);
  expect(view.decisions).toEqual([]);
  expect(view.openCount).toBe(0);
  expect(view.minutes).toBe(0);
  expect(view.topics).toEqual([]);
  expect(view.overnight).toEqual([]);
  expect(view.burns).toEqual([]);
  expect(view.settledBurns).toEqual([]);
  expect(view.sharedTopics).toEqual([]);
  expect(view.spend).toBeNull();
  expect(view.edition).toBeNull();
  expect(view.inWorks).toBeNull();
  expect(view.burnsSub).toBeNull();
  expect(view.drafts).toEqual({ count: 0, text: "", detail: "" });
  expect(view.title).toBe("");
  expect(view.cadence).toBe("");
  // The hub has no hero catalog, so the brief carries no picture.
  expect(view.artwork).toEqual(EMPTY_ART);
}

describe("cockpit brief", () => {
  it("lists the open decisions and says how many questions wait", async () => {
    const questions = [question(1), question(2), question(3)];
    const started = await startInProcessHub({
      watch: {
        workers: () => [{ id: "%0", name: "manager" }],
        history: () => [],
        openQuestions: id => id === "%0" ? questions : [],
        screen: () => undefined,
      },
    });
    close = () => started.close();
    started.escalations.poll();
    const open = started.escalations.board().items.filter(item => item.status === "open");
    expect(open).toHaveLength(3);
    const brief = await briefOf(started);
    expect(brief.decisions.map(item => item.title).sort()).toEqual(["Question 1?", "Question 2?", "Question 3?"]);
    expect(brief.openCount).toBe(3);
    expectEmptyBrief({ ...brief, decisions: [], openCount: 0 }, "3 questions wait for you.");
  });

  it("says nothing waits when no ask is open", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    expect(started.escalations.board().items.filter(item => item.status === "open")).toHaveLength(0);
    expectEmptyBrief(await briefOf(started), LEDE_NONE);
  });

  it("serves an empty decide queue", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/decisions", cookie);
    const view = expectContract<DecisionQueueView>("DecisionQueueView", got.status, got.body);
    expect(view).toEqual({ items: [], open: 0, total: 0 });
  });

  it("answers 404 for a decision id", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/decisions/not-a-decision", cookie);
    expect(got.status).toBe(404);
    expectApiError(404, got.body);
  });
});
