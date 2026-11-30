// On a phone, "Open the lane" is a link with the same full-width class as "Next card". Its right edge stays
// inside the card, level with that button (web slice round 07). Made-up names only.
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const LANE = "harbor-session-b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34-c0ffee01";
const NOW = Date.parse("2026-11-30T06:00:00.000Z");
const SETTLED = {
  id: "q-settled", asker: { kind: "worker", name: "Claude", workerId: "harbor.session.b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34" },
  need: "decision", title: "2 questions to answer in the lane", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: "Harbour notes for the evening draft",
  askedAt: NOW - 1000, tracking: "source", status: "settled", source: "open", decision: null, resolution: "answered", settledAt: NOW, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, laneId: LANE, messageId: "a1",
  context: "- Which colour?\n- Which sections?", contextKind: "screen", options: [], answerBy: "screen", answerable: null,
};
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body class="phone"><script type="module">
  import "@morndo/brand/tokens.css";
  import "/src/lib/phone/phone.css";
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/phone/DecisionCard.svelte";
  mount(DecisionCard, { target: document.body, props: { item: ${JSON.stringify(SETTLED)}, primed: true, index: 1, of: 1, now: ${NOW}, answering: null, refusal: null, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {} } });
  window.__ready = true;
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

it("keeps Open the lane inside the card, as wide as Next card", async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await tab.goto(web.url);
    await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
    const box = await tab.evaluate(() => {
      const card = document.querySelector(".card-body");
      const open = document.querySelector("a.block");
      const next = document.querySelector("button.block");
      if (!(card instanceof HTMLElement) || !(open instanceof HTMLElement) || !(next instanceof HTMLElement)) return null;
      const cardBox = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      const contentRight = cardBox.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
      return {
        openRight: open.getBoundingClientRect().right,
        nextRight: next.getBoundingClientRect().right,
        contentRight,
        cardRight: cardBox.right,
      };
    });
    expect(box).not.toBeNull();
    if (!box) return;
    expect(box.openRight).toBeLessThanOrEqual(box.cardRight);
    expect(box.openRight).toBeLessThanOrEqual(box.contentRight + 0.5);
    expect(Math.abs(box.openRight - box.nextRight)).toBeLessThanOrEqual(0.5);
  } finally {
    await tab.close();
  }
});
