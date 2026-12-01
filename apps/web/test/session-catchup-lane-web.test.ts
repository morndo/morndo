// Catch-up's "Open the chat" on a session ask opens that session lane (web slice round 09). Made-up names only.
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const WORKER = `harbor.session.${SESSION}`;
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const CLOCK = "2026-11-30T06:00:00.000Z";
const decision = {
  id: "q-catch", asker: { kind: "worker", name: "Claude", workerId: WORKER }, need: "decision",
  title: "Which colour should the sample use?", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: "Harbour notes", askedAt: Date.now() - 1000,
  tracking: "source", status: "open", source: "open", decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, messageId: "ask-catch",
  context: null, contextKind: "markdown", options: [{ key: "1", label: "Blue", detail: null }], answerBy: "tap", answerable: null,
};
const workers = [{
  id: WORKER, name: "Harbour notes", cockpitLaneId: LANE, node: "harbor", location: "/work/demo", offline: false,
  title: null, lastMessageAt: null, needsYou: true, waitingOn: null, state: "quiet", changedAt: 0,
}];

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

async function catchUp(tab: Page) {
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => ws.onMessage(raw => {
    const frame = JSON.parse(String(raw)) as { t: string; n?: number };
    if (frame.t === "hello") {
      ws.send(JSON.stringify({ t: "snapshot", epoch: "demo", seq: 0, workers }));
      ws.send(JSON.stringify({ t: "reading", reads: {}, muted: [] }));
      ws.send(JSON.stringify({ t: "manager", queue: false }));
      ws.send(JSON.stringify({ t: "decisions", items: [decision], ledger: { configured: false, ok: true, at: null } }));
    }
    if (frame.t === "ping") ws.send(JSON.stringify({ t: "pong", n: frame.n }));
    if (frame.t === "watch") ws.send(JSON.stringify({ t: "watch.unavailable", worker: WORKER }));
  }));
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => ws.onMessage(raw => {
    const f = JSON.parse(String(raw)) as { id?: number; method?: string };
    if (f.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } }));
    if (f.method === "session.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {
      mode: "snapshot", nextSeq: 1, snapshot: {
        session: { sessionId: SESSION, title: "Harbour notes", cwd: "/work/demo", engine: "claude", state: "waiting", createdAt: CLOCK, lastSeq: 0, pendingActions: 0 },
        items: [{ itemId: "m1", kind: "assistant", complete: true, text: "The harbour note is open." }], pendingActions: [],
      },
    } }));
  }));
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({
    json: { id: LANE, title: "Harbour notes", state: "warn", stateWord: "Waits for you", session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting" }, leadName: "Claude" },
  }));
  await tab.goto(web.url);
  await tab.getByRole("button", { name: /1 decision waits for you/ }).click();
}

it("opens the session lane instead of the pane chat", async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await catchUp(tab);
    await tab.getByRole("button", { name: "Open the chat" }).click();
    await expect.poll(async () => ({
      lane: await tab.getByRole("region", { name: "Session lane" }).count(),
      loading: await tab.getByText("Loading the conversation…").count(),
    }), { timeout: 8_000 }).toEqual({ lane: 1, loading: 0 });
    await tab.getByText("The harbour note is open.").waitFor();
  } finally {
    await tab.close();
  }
});
