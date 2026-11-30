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

const page = (card: "phone" | "desktop") => `<!doctype html><html><head><meta charset="utf-8"></head><body class="${card === "phone" ? "phone" : "desk-tokens"}"><script type="module">
  import "@morndo/brand/tokens.css";
  import "/src/lib/phone/phone.css";
  import "/src/lib/desktop/desk-tokens.css";
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/${card}/DecisionCard.svelte";
  const items = ${JSON.stringify({ open: OPEN, settled: SETTLED })};
  const item = items[new URLSearchParams(location.search).get("ask") ?? "open"];
  mount(DecisionCard, { target: document.body, props: ${card === "phone"
    ? `{ item, primed: true, index: 1, of: 1, now: ${NOW}, answering: null, refusal: null, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {} }`
    : `{ item, variant: "panel", now: ${NOW}, verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {} }`} });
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
