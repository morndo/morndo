// A one-question ask writes a direction override, a zero-width character and a line break out on the board and in
// the lane (web slice W5). The characters here are the text under test, not a secret. Both layouts.
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const WORKER = `harbor.session.${SESSION}`;
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const ACTION = "ask-name";
const CLOCK = "2026-11-30T06:00:00.000Z";
const MARK = "\u202E";
const ZERO = "\u200B";
const TITLE = `Name the file${MARK}\nnext${ZERO}`;
const LABEL = `alpha${MARK}.txt\n${ZERO}`;
const workers = [
  { id: "%0", name: "manager" },
  { id: "%1", name: "woodwork" },
  { id: WORKER, name: "proofread", cockpitLaneId: LANE },
].map(w => ({ ...w, node: "harbor", location: "/work/demo", offline: false, title: null, lastMessageAt: null, needsYou: false, waitingOn: null, state: "quiet", changedAt: 0 }));
const decision = {
  id: "q-name", asker: { kind: "worker", name: "proofread", workerId: WORKER }, need: "decision", title: TITLE,
  shortTitle: null, summary: null, minutes: null, link: null, details: null, recommendation: null, ifNoAnswer: null,
  deadline: null, blocking: false, project: null, askedAt: Date.now() - 1000, tracking: "source", status: "open",
  source: "open", decision: null, resolution: null, settledAt: null, askedAgain: false, version: "v1", brief: null,
  briefVersion: 0, draftedBy: null, notice: null, laneId: LANE, messageId: ACTION, context: null, contextKind: "markdown",
  options: [{ key: "1", label: LABEL, detail: null }], answerBy: "tap", answerable: null,
};
const action = {
  actionId: ACTION, kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-name",
  requestedAt: CLOCK, input: {}, questions: [{ question: TITLE, options: [{ label: LABEL }], multiSelect: false }],
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script type="module">
  import { mount } from "svelte";
  import Desktop from "/src/lib/desktop/Desktop.svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  const Shell = matchMedia("(min-width: 900px)").matches ? Desktop : Phone;
  mount(Shell, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

async function wire(tab: Page) {
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as { t: string; n?: number };
      if (frame.t === "hello") {
        say({ t: "snapshot", epoch: "demo", seq: 0, workers });
        say({ t: "reading", reads: {}, muted: [] });
        say({ t: "manager", queue: false });
        say({ t: "decisions", items: [decision], ledger: { configured: false, ok: true, at: null } });
      }
      if (frame.t === "ping") say({ t: "pong", n: frame.n });
    });
  });
  await tab.routeWebSocket(url => url.pathname === "/api/terminal", ws => { void ws.close({ code: 4404 }); });
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => {
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id?: number; method?: string };
      if (f.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } }));
      if (f.method === "session.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 2, snapshot: {
          session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting", title: "proofread", cwd: "/work/demo", createdAt: CLOCK, lastSeq: 1, pendingActions: 1 },
          items: [], pendingActions: [action],
        },
      } }));
    });
  });
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({
    json: { id: LANE, title: "proofread", state: "warn", stateWord: "Waits for you", session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting" }, leadName: "Claude" },
  }));
}

function written(text: string) {
  expect(text).toContain("\\u{202E}");
  expect(text).toContain("\\u{200B}");
  expect(text).not.toContain(MARK);
  expect(text).not.toContain(ZERO);
}

const sizes = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;

for (const viewport of sizes) {
  const phone = viewport.width === 390;
  it(`writes invisible characters out on the board and in the lane at ${viewport.width}`, async () => {
    const context = await web.browser.newContext({ viewport });
    try {
      const tab = await context.newPage();
      await wire(tab);
      await tab.goto(web.url);
      if (phone) await tab.getByRole("button", { name: /1 decision waits for you/ }).click();
      else await tab.locator("aside.side").getByRole("button", { name: /^Decisions/ }).click();
      const card = phone ? tab.locator(".card-body") : tab.locator("[data-decision]");
      await expect.poll(() => card.count(), { timeout: 8_000 }).toBe(1);
      written(await card.evaluate(el => el.textContent ?? ""));
      if (phone) await tab.getByRole("button", { name: "Back to Today" }).click();
      const row = phone ? tab.locator('[data-chat="proofread"]') : tab.locator("button.row").getByText("proofread", { exact: true });
      await row.click();
      const lane = tab.locator(".session-lane");
      await lane.waitFor();
      await expect.poll(async () => lane.evaluate(el => el.textContent ?? ""), { timeout: 8_000 }).toContain("\\u{202E}");
      written(await lane.evaluate(el => el.textContent ?? ""));
    } finally {
      await context.close();
    }
  }, 60_000);
}
