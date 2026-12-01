// The board card for a session lane's ask (web slice round 06). The agent asks, the lane title is where,
// and a settled card keeps its text and "Open the lane" at full contrast. Made-up names only.
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const LANE = "harbor-session-b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34-c0ffee01";
const TITLE = "Harbour notes for the evening draft";
const NOW = Date.parse("2026-11-30T06:00:00.000Z");
const base = {
  asker: { kind: "worker", name: "Claude", workerId: "harbor.session.b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34" },
  need: "decision", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: TITLE,
  askedAt: NOW - 1000, tracking: "source", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, laneId: LANE,
  context: "- Which colour?\n- Which sections?", contextKind: "screen", options: [], answerBy: "screen", answerable: "on_screen",
};
const OPEN = { ...base, id: "q-open", messageId: "a1", title: "2 questions to answer in the lane", status: "open" };
const SETTLED = { ...base, id: "q-settled", messageId: "a1", title: "2 questions to answer in the lane", status: "settled", resolution: "answered", settledAt: NOW };
const EMOJI = "⚠️ Ask the operator 👩‍💻 to deploy the sample?";
const PANE = { ...OPEN, id: "q-pane", laneId: null, asker: { kind: "worker", name: "Harbour", workerId: "%1" }, title: EMOJI, context: null };
const COMMENT = "<!-- Also update the sample index. -->";
const TAG = '<span data-plan-marker="demo">Review the sample.</span>';
const PLAN = {
  ...OPEN, id: "q-plan", title: "Approve the plan?", context: `1. Update the sample.\n\n${COMMENT}\n\n${TAG}`,
  contextKind: "markdown", answerBy: "tap", answerable: null,
  options: [{ key: "approve", label: "Approve", detail: null }, { key: "reject", label: "Reject", detail: null }],
};

const page = (card: "phone" | "desktop") => `<!doctype html><html><head><meta charset="utf-8"></head><body class="${card === "phone" ? "phone" : "desk-tokens"}"><script type="module">
  import "@morndo/brand/tokens.css";
  import "/src/lib/phone/phone.css";
  import "/src/lib/desktop/desk-tokens.css";
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/${card}/DecisionCard.svelte";
  import Brief from "/src/lib/${card}/${card === "phone" ? "BriefSheet" : "BriefModal"}.svelte";
  import { AnswerSession } from "/src/lib/desktop/answer-session.svelte.ts";
  const search = new URLSearchParams(location.search);
  const items = ${JSON.stringify({ open: OPEN, settled: SETTLED, pane: PANE, plan: PLAN })};
  const item = items[search.get("ask") ?? "open"];
  const props = ${card === "phone"
    ? `{ item, primed: true, index: 1, of: 1, now: ${NOW}, answering: null, refusal: null, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {} }`
    : `{ item, variant: "panel", now: ${NOW}, verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {} }`};
  if (search.has("brief")) mount(Brief, { target: document.body, props: {
    ...props, session: new AnswerSession(item), clock: ${NOW}, runAnswered: false, onAskBrief: async () => ({}), onClose() {},
  } });
  else mount(DecisionCard, { target: document.body, props });
  window.__ready = true;
</script></body></html>`;

async function look(tab: import("playwright").Page) {
  const link = tab.getByRole("link", { name: "Open the lane" });
  return {
    asks: await tab.getByText("Claude asks you").count(),
    where: await tab.locator(".who span, .byline").first().innerText(),
    links: await link.count(),
    button: (await link.count()) === 0 ? null : await link.first().evaluate(el => {
      const style = getComputedStyle(el);
      return { primary: el.classList.contains("primary"), opacity: style.opacity, background: style.backgroundColor };
    }),
    title: await tab.locator("h2, h3").first().evaluate(el => getComputedStyle(el).opacity),
  };
}

describeBoard("phone");
describeBoard("desktop");

function describeBoard(card: "phone" | "desktop") {
  let web: Web;
  beforeAll(async () => { web = await startWeb(page(card)); }, 60_000);
  afterAll(async () => { await web?.close(); });

  it(`preserves emoji in a non-session ${card} ask`, async () => {
    const tab = await web.browser.newPage();
    try {
      await tab.goto(`${web.url}?ask=pane`);
      await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
      expect(await tab.locator(card === "phone" ? "h2.q" : "button.headline").innerText()).toBe(EMOJI);
      if (card === "desktop") expect(await tab.locator("article[data-decision]").getAttribute("aria-label")).toBe(`Decision: ${EMOJI}`);
    } finally {
      await tab.close();
    }
  });

  for (const brief of [false, true]) {
    it(`shows the literal session plan before Approve on the ${card} ${brief ? "brief" : "card"}`, async () => {
      const tab = await web.browser.newPage({ viewport: card === "phone" ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
      try {
        await tab.goto(`${web.url}?ask=plan${brief ? "&brief" : ""}`);
        await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
        const approve = tab.getByRole("button", { name: /^Approve(?: Recommended)?$/ }).first();
        const comment = tab.getByText(COMMENT, { exact: true });
        expect(await approve.isVisible()).toBe(true);
        expect(await comment.isVisible()).toBe(true);
        expect(await tab.getByText(TAG, { exact: true }).isVisible()).toBe(true);
        expect(await tab.locator("[data-plan-marker]").count()).toBe(0);
        const button = await approve.elementHandle();
        expect(await comment.evaluate((el, next) => Boolean(next && el.compareDocumentPosition(next) & 4), button)).toBe(true);
      } finally {
        await tab.close();
      }
    }, 40_000);
  }

  it(`on the ${card} card, names the agent and the lane, with a filled Open the lane`, { timeout: 40_000 }, async () => {
    const tab = await web.browser.newPage({ viewport: card === "phone" ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
    try {
      await tab.goto(`${web.url}?ask=open`);
      await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
      const seen = await look(tab);
      expect(seen.asks).toBeGreaterThan(0);
      expect(seen.where).toContain(TITLE);
      expect(seen.where.startsWith("#")).toBe(false);
      expect(seen.button).toMatchObject({ primary: true, opacity: "1" });
      expect(seen.button?.background).not.toBe("rgba(0, 0, 0, 0)");
      expect(seen.title).toBe("1");
    } finally {
      await tab.close();
    }
  });

  it(`on the settled ${card} card, keeps the text and Open the lane at full contrast`, { timeout: 40_000 }, async () => {
    const tab = await web.browser.newPage({ viewport: card === "phone" ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
    try {
      await tab.goto(`${web.url}?ask=settled`);
      await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
      const seen = await look(tab);
      expect(seen.asks).toBeGreaterThan(0);
      expect(seen.links).toBe(1);
      expect(seen.button).toMatchObject({ primary: true, opacity: "1" });
      expect(seen.button?.background).not.toBe("rgba(0, 0, 0, 0)");
      expect(seen.title).toBe("1");
      expect(await tab.getByText("2 questions to answer in the lane").count()).toBeGreaterThan(0);
    } finally {
      await tab.close();
    }
  });
}
