// On an open session ask the board can answer, "Open the lane" stays secondary. The options stay the primary
// buttons, on the phone and the desktop. Made-up names only.
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const LANE = "harbor-session-b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34-c0ffee01";
const NOW = Date.parse("2026-11-30T06:00:00.000Z");
const SIMPLE = {
  id: "q-simple", asker: { kind: "worker", name: "Claude", workerId: "harbor.session.b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34" },
  need: "decision", title: "Which colour should the sample use?", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: "Harbour notes",
  askedAt: NOW - 60_000, tracking: "source", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, messageId: "ask-simple", laneId: LANE,
  context: null, contextKind: "markdown", options: [{ key: "1", label: "Blue", detail: null }, { key: "2", label: "Green", detail: null }],
  answerBy: "tap", answerable: null,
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

async function roles(web: Web, width: number) {
  const tab = await web.browser.newPage({ viewport: { width, height: width < 500 ? 844 : 800 } });
  await tab.goto(web.url);
  await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
  const option = tab.getByRole("button", { name: /Blue/ });
  const lane = tab.getByRole("link", { name: "Open the lane" });
  const primary = (locator: typeof option) => locator.evaluate(el => el.classList.contains("primary"));
  return { tab, option: await primary(option), lane: await primary(lane) };
}

it("keeps the answer primary and Open the lane secondary on the phone", async () => {
  const seen = await roles(phone, 390);
  try {
    expect(seen.option).toBe(true);
    expect(seen.lane).toBe(false);
  } finally {
    await seen.tab.close();
  }
});

it("keeps the answer primary and Open the lane secondary on the desktop", async () => {
  const seen = await roles(desktop, 1280);
  try {
    expect(seen.option).toBe(true);
    expect(seen.lane).toBe(false);
  } finally {
    await seen.tab.close();
  }
});
