// The desktop board's card of a session permission (hub relay round 08, G1; N4 and round 07's F2 on every approval
// surface): it shows what will run, the shown input the phone card shows, whole and above Allow and Deny, in the
// Decisions panel and in the chat alike. Never only the title with the input behind Details: Allow is never one tap
// away from an input the card does not show. In headless Chromium. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

// A shown input as the hub writes it for a Bash permission (apps/hub/src/application/session-asks.ts): the command, a
// line far wider than the card, and the agent's words after it.
const WIDE = `printf '%s\\n' ${"x".repeat(180)} > notes/wide.txt`;
const CONTEXT = ["printf 'one\\n' > notes/a.txt", "printf 'two\\n' >> notes/a.txt", WIDE, "rm -f notes/b.txt", "The agent says: Write the notes"].join("\n");
const ITEM = {
  id: "q-a7", messageId: "a7",
  asker: { kind: "worker", name: "notes", workerId: "pc.session.3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" },
  need: "decision", title: "Bash: printf 'one\\n' > notes/a.txt", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  context: CONTEXT, contextKind: "screen",
  options: [{ key: "allow", label: "Allow", detail: null }, { key: "deny", label: "Deny", detail: null }],
  answerBy: "tap", recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: null,
  askedAt: Date.now() - 60_000, tracking: "source", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false, answerable: null,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null,
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body style="width: 380px"><script type="module">
  import { mount } from "svelte";
  import DecisionCard from "/src/lib/desktop/DecisionCard.svelte";
  const variant = new URLSearchParams(location.search).get("variant") ?? "panel";
  mount(DecisionCard, { target: document.body, props: {
    item: ${JSON.stringify(ITEM)}, variant, now: Date.now(), verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {}, onOpen: () => {},
  } });
  window.__ready = true;
</script></body></html>`;

// The element that shows every line of the input, whether all of it is in view (nothing scrolled away, nothing cut
// off at the side), and whether it ends above the Allow button.
type Seen = { shown: boolean; whole: boolean; aboveAllow: boolean; allow: number; errors: string[] };

describe("the desktop card of a session permission", () => {
  let web: Web;
  beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
  afterAll(async () => { await web?.close(); });

  for (const variant of ["panel", "inline"] as const) {
    it(`shows the whole command above Allow in the ${variant} card`, { timeout: 60_000 }, async () => {
      const tab = await web.browser.newPage({ viewport: { width: 380, height: 900 } });
      const errors: string[] = [];
      tab.on("pageerror", e => errors.push(e.message));
      try {
        await tab.goto(`${web.url}?variant=${variant}`);
        await tab.waitForFunction(() => (globalThis as unknown as { __ready?: boolean }).__ready === true);
        await tab.getByRole("button", { name: "Allow" }).first().waitFor({ timeout: 10_000 });
        const seen = await tab.evaluate((lines: string[]): Omit<Seen, "errors"> => {
          const allow = [...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Allow");
          const holders = [...document.querySelectorAll<HTMLElement>("body *")]
            .filter(el => lines.every(line => (el.textContent ?? "").includes(line)))
            .filter(el => ![...el.children].some(child => lines.every(line => (child.textContent ?? "").includes(line))));
          const el = holders[0];
          const button = allow[0];
          if (!el || !button) return { shown: false, whole: false, aboveAllow: false, allow: allow.length };
          const box = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return {
            shown: box.height > 0 && style.visibility !== "hidden" && style.display !== "none",
            whole: el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
            aboveAllow: box.bottom <= button.getBoundingClientRect().top + 1,
            allow: allow.length,
          };
        }, CONTEXT.split("\n"));
        expect({ ...seen, errors }, "every line of the input in view, above the one Allow").toEqual({ shown: true, whole: true, aboveAllow: true, allow: 1, errors: [] });
      } finally {
        await tab.close();
      }
    });
  }
});
