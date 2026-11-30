// A session ask does not offer "Ask for a brief". The lane already shows the ask, and a restate sent while it is
// open cannot arrive until the ask is answered. A tmux ask still offers it. Made-up names only.
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const NOW = Date.parse("2026-11-30T06:00:00.000Z");
const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const base = {
  need: "decision", title: "Which colour should the sample use?", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: "Harbour notes",
  askedAt: NOW - 60_000, tracking: "source", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, messageId: "ask-1",
  context: null, contextKind: "markdown", options: [{ key: "1", label: "Blue", detail: null }], answerBy: "tap", answerable: null, laneId: null,
};
const ITEMS = {
  session: { ...base, id: "q-session", asker: { kind: "worker", name: "Claude", workerId: `harbor.session.${SESSION}` } },
  tmux: { ...base, id: "q-tmux", asker: { kind: "worker", name: "Quarry", workerId: "%2" } },
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body class="phone desk-tokens"><script type="module">
  import "@morndo/brand/tokens.css";
  import "/src/lib/phone/phone.css";
  import "/src/lib/desktop/desk-tokens.css";
  import { mount } from "svelte";
  import { AnswerSession } from "/src/lib/desktop/answer-session.svelte.ts";
  import BriefSheet from "/src/lib/phone/BriefSheet.svelte";
  import BriefModal from "/src/lib/desktop/BriefModal.svelte";
  const items = ${JSON.stringify(ITEMS)};
  const params = new URLSearchParams(location.search);
  const item = items[params.get("ask") ?? "session"];
  const quiet = async () => ({ ok: true });
  if (params.get("surface") === "desktop") {
    mount(BriefModal, { target: document.body, props: { item, now: ${NOW}, verifiedFresh: true, onAnswer: async () => null, onOpenScreen() {}, onAskBrief: quiet, onClose() {} } });
  } else {
    mount(BriefSheet, { target: document.body, props: { item, now: ${NOW}, clock: ${NOW}, session: new AnswerSession(item), answering: null, refusal: null, runAnswered: false, note: null, onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onAskBrief: quiet } });
  }
  window.__ready = true;
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

async function offers(surface: "phone" | "desktop", ask: "session" | "tmux"): Promise<number> {
  const tab = await web.browser.newPage({ viewport: surface === "phone" ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
  try {
    await tab.goto(`${web.url}?surface=${surface}&ask=${ask}`);
    await tab.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
    await tab.getByText("Filed without a brief").waitFor();
    return await tab.getByRole("button", { name: "Ask for a brief" }).count();
  } finally {
    await tab.close();
  }
}

it("offers no brief on a session ask, on the phone or the desktop", async () => {
  expect(await offers("phone", "session")).toBe(0);
  expect(await offers("desktop", "session")).toBe(0);
});

it("still offers a brief on a tmux ask", async () => {
  expect(await offers("phone", "tmux")).toBe(1);
  expect(await offers("desktop", "tmux")).toBe(1);
});
