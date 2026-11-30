// The board's ask card for an ask answered in its session lane (hub relay round 07, F2 and F3): when the ask names a
// lane (`laneId`), the card offers "Open the lane", a morndo://lane link the Mac app opens; an ask of several
// questions offers no terminal to answer in, and a permission too long for the board offers Deny and the lane, no
// Allow. Both layouts of the card, in headless Chromium. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const LANE = "pc-session-3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f-1a2b3c4d";
const base = {
  asker: { kind: "worker", name: "notes", workerId: "pc.session.3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" },
  need: "decision", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: null,
  askedAt: Date.now() - 60_000, tracking: "source", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, laneId: LANE,
};
const QUESTIONS = {
  ...base, id: "q-a1", messageId: "a1", title: "2 questions to answer in the lane",
  context: "- Which name should the file have?\n- Which sections should it have?", contextKind: "screen",
  options: [], answerBy: "screen", answerable: "on_screen",
};
const TOO_LONG = {
  ...base, id: "q-a2", messageId: "a2", title: "Bash: echo step 1",
  context: "echo step 1\n… 20 more lines not shown.\nToo long to allow from here: open the lane to see all of it.", contextKind: "screen",
  options: [{ key: "deny", label: "Deny", detail: null }], answerBy: "tap", answerable: null,
};

const page = (card: "desktop" | "phone", items: Record<string, unknown>) => `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/${card}/DecisionCard.svelte";
  const items = ${JSON.stringify(items)};
  const item = items[new URLSearchParams(location.search).get("ask") ?? ""];
  mount(DecisionCard, { target: document.body, props: ${card === "desktop"
    ? `{ item, variant: "inline", now: Date.now(), verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {} }`
    : `{ item, primed: true, index: 1, of: 1, now: Date.now(), answering: null, refusal: null, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {} }`} });
  window.__ready = true;
</script></body></html>`;

describe("the board's ask card for an ask answered in its lane", () => {
  const webs: Partial<Record<"desktop" | "phone", Web>> = {};
  beforeAll(async () => {
    webs.desktop = await startWeb(page("desktop", { questions: QUESTIONS, long: TOO_LONG }));
    webs.phone = await startWeb(page("phone", { questions: QUESTIONS, long: TOO_LONG }));
  }, 60_000);
  afterAll(async () => { await webs.desktop?.close(); await webs.phone?.close(); });

  for (const card of ["desktop", "phone"] as const) {
    it(`on the ${card} card, opens the lane for an ask of several questions and for a permission too long to allow`, { timeout: 60_000 }, async () => {
      const web = webs[card];
      if (!web) throw new Error("the page did not start");
      const seen: Record<string, unknown> = {};
      for (const ask of ["questions", "long"]) {
        const tab = await web.browser.newPage();
        const errors: string[] = [];
        tab.on("pageerror", e => errors.push(e.message));
        try {
          await tab.goto(`${web.url}?ask=${ask}`);
          await tab.waitForFunction(() => (globalThis as unknown as { __ready?: boolean }).__ready === true);
          const link = tab.getByRole("link", { name: "Open the lane" });
          await link.first().waitFor({ timeout: 10_000 }).catch(() => {});
          seen[ask] = {
            links: await link.count(),
            href: (await link.count()) > 0 ? await link.first().getAttribute("href") : null,
            allow: await tab.getByRole("button", { name: "Allow" }).count(),
            terminal: await tab.getByRole("button", { name: /terminal|on its screen/ }).count(),
            errors,
          };
        } finally {
          await tab.close();
        }
      }
      const opened = { links: 1, href: `/?lane=${LANE}&action=a1`, allow: 0, terminal: 0, errors: [] };
      expect(seen).toEqual({ questions: opened, long: { ...opened, href: `/?lane=${LANE}&action=a2` } });
    });
  }
});
