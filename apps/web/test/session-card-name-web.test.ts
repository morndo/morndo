// A simple session ask names the lane on the desktop and the phone (web slice round 09). The hub sends no laneId
// for one today: the asker is Claude and the project is the lane title. Made-up names only.
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const WORKER = "harbor.session.b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34";
const TITLE = "Harbour notes for the evening draft";
const NOW = Date.parse("2026-11-30T06:00:00.000Z");
const SIMPLE = {
  id: "q-simple", asker: { kind: "worker", name: "Claude", workerId: WORKER },
  need: "decision", title: "Which colour should the sample use?", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: TITLE,
  askedAt: NOW - 60_000, tracking: "source", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, messageId: "ask-simple",
  context: null, contextKind: "markdown", options: [{ key: "1", label: "Blue", detail: null }], answerBy: "tap", answerable: null,
};

const page = (card: "phone" | "desktop") => `<!doctype html><html><head><meta charset="utf-8"></head><body class="${card === "phone" ? "phone" : "desk-tokens"}"><script type="module">
  import "@morndo/brand/tokens.css";
  import "/src/lib/phone/phone.css";
  import "/src/lib/desktop/desk-tokens.css";
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/${card}/DecisionCard.svelte";
  const item = ${JSON.stringify(SIMPLE)};
  mount(DecisionCard, { target: document.body, props: ${card === "phone"
    ? `{ item, primed: true, index: 1, of: 1, now: ${NOW}, answering: null, refusal: null, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {} }`
    : `{ item, variant: "panel", now: ${NOW}, verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {} }`} });
  window.__ready = true;
</script></body></html>`;

let phone: Web;
let desktop: Web;
beforeAll(async () => {
  phone = await startWeb(page("phone"));
  desktop = await startWeb(page("desktop"));
}, 60_000);
afterAll(async () => { await phone?.close(); await desktop?.close(); });

it("names the lane on the desktop card, never #Claude", async () => {
  const tab = await desktop.browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await tab.goto(desktop.url);
    await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
    const byline = await tab.locator(".byline").innerText();
    expect(byline).toContain("Claude asks you");
    expect(byline).toContain(TITLE);
    expect(byline).not.toContain("#Claude");
  } finally {
    await tab.close();
  }
});

it("names the lane on the phone card without a hash", async () => {
  const tab = await phone.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await tab.goto(phone.url);
    await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
    const who = await tab.locator(".who").innerText();
    expect(who).toContain("Claude asks you");
    expect(who).toContain(TITLE);
    expect(who).not.toContain("#");
  } finally {
    await tab.close();
  }
});
