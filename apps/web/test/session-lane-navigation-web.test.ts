import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const WORKER = `harbor.session.${SESSION}`;
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const ACTION = "ask-review";
const MESSAGE = "The sample file is ready to review.";
const ASK = "Review the sample checklist";
const CLOCK = "2026-03-01T10:00:00.000Z";
const laneUrl = `/?lane=${LANE}`;
const actionUrl = `${laneUrl}&action=${ACTION}`;
const session = { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting" };
const workers = [
  { id: "%0", name: "manager" },
  { id: "%1", name: "woodwork" },
  { id: WORKER, name: "proofread", cockpitLaneId: LANE },
].map(w => ({ ...w, node: "harbor", location: "/work/demo", offline: false, title: null, lastMessageAt: null, needsYou: false, waitingOn: null, state: "quiet", changedAt: 0 }));
const action = { actionId: ACTION, kind: "permission", title: ASK, toolName: "Read", toolUseId: "tool-review", requestedAt: CLOCK, input: { file_path: "/work/demo/checklist.txt" } };
const decision = {
  id: "q-review", asker: { kind: "worker", name: "proofread", workerId: WORKER }, need: "decision", title: ASK,
  shortTitle: null, summary: null, minutes: null, link: null, details: null, recommendation: null, ifNoAnswer: null,
  deadline: null, blocking: false, project: null, askedAt: Date.now() - 1000, tracking: "source", status: "open",
  source: "open", decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, laneId: LANE, messageId: ACTION,
  context: "Review the checklist", contextKind: "screen", options: [], answerBy: "screen", answerable: "on_screen",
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
  const trail = { watch: [] as (string | null)[], send: [] as string[], terminal: 0, closed1003: 0 };
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as { t: string; worker?: string | null; n?: number };
      if (frame.t === "hello") {
        say({ t: "snapshot", epoch: "demo", seq: 0, workers });
        say({ t: "reading", reads: {}, muted: [] });
        say({ t: "manager", queue: false });
        say({ t: "decisions", items: [decision], ledger: { configured: false, ok: true, at: null } });
      }
      if (frame.t === "ping") say({ t: "pong", n: frame.n });
      if (frame.t === "watch") {
        trail.watch.push(frame.worker ?? null);
        if (frame.worker === WORKER) {
          trail.closed1003 += 1;
          void ws.close({ code: 1003, reason: "bad message" });
        } else if (frame.worker) say({ t: "history", worker: frame.worker, messages: [], session: null });
      }
    });
  });
  await tab.routeWebSocket(url => url.pathname === "/api/terminal", ws => {
    trail.terminal += 1;
    void ws.close({ code: 4404 });
  });
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => {
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id: string; method: string };
      if (f.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } }));
      if (f.method === "session.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 3, snapshot: {
          session: { ...session, title: "proofread", cwd: "/work/demo", createdAt: CLOCK, lastSeq: 2, pendingActions: 1 },
          items: [{ kind: "assistant", itemId: "reviewed", text: MESSAGE, complete: true }],
          pendingActions: [action],
        },
      } }));
    });
  });
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({ json: { id: LANE, title: "proofread", state: "warn", stateWord: "Waits for you", session } }));
  await tab.route(/\/api\/workers\/[^/]+\/send$/, route => {
    trail.send.push(decodeURIComponent(new URL(route.request().url()).pathname));
    return route.fulfill({ json: { ok: true, at: Date.now() } });
  });
  return trail;
}

const sizes = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;

it("the lane's own Back after a reload pops its entry, so Forward opens the lane again", { timeout: 60_000 }, async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    await wire(tab);
    await tab.goto(web.url);
    await tab.locator('[data-chat="proofread"]').click();
    const transcript = tab.getByText(MESSAGE);
    await transcript.waitFor();
    await tab.reload();
    await transcript.waitFor();
    await tab.getByRole("button", { name: "Back to chats" }).click();
    await tab.locator('[data-chat="woodwork"]').waitFor();
    await tab.goForward();
    await transcript.waitFor({ timeout: 5_000 });
    expect(new URL(tab.url()).search).toBe(laneUrl.slice(1));
  } finally {
    await context.close();
  }
});

for (const viewport of sizes) {
  const phone = viewport.width === 390;
  const pick = (tab: Page, name: string) => phone ? tab.locator(`[data-chat="${name.toLowerCase()}"]`) : tab.locator("button.row").getByText(name, { exact: true });
  it(`opens the roster's session lane at ${viewport.width} without closing the feed and leaves legacy sending available`, { timeout: 60_000 }, async () => {
    const context = await web.browser.newContext({ viewport });
    try {
      const tab = await context.newPage();
      const trail = await wire(tab);
      await tab.goto(web.url);
      await pick(tab, "proofread").click();
      const transcript = tab.getByText(MESSAGE);
      await expect.poll(async () => ({ ready: await transcript.isVisible(), legacyWatchCloses: trail.closed1003 }), { timeout: 5000 })
        .toEqual({ ready: true, legacyWatchCloses: 0 });
      expect(new URL(tab.url()).search).toBe(laneUrl.slice(1));
      await tab.reload();
      await transcript.waitFor();
      await tab.goBack();
      await pick(tab, "woodwork").waitFor();
      expect(await transcript.count()).toBe(0);
      for (const [name, id] of [["woodwork", "%1"], ["Manager", "%0"]] as const) {
        await pick(tab, name).click();
        const box = tab.getByRole("textbox", { name: `Message ${name}` });
        await box.fill(`Hello, ${name}`);
        await box.press("Enter");
        await expect.poll(() => trail.send.includes(`/api/workers/${id}/send`)).toBe(true);
        if (phone) await tab.getByRole("button", { name: "Back to chats" }).click();
      }
      expect(trail.watch.filter(id => id === WORKER)).toEqual([]);
      expect(trail.terminal).toBe(0);
      expect(trail.send).toEqual(["/api/workers/%1/send", "/api/workers/%0/send"]);
    } finally {
      await context.close();
    }
  });

  it(`opens the board ask in its browser lane at ${viewport.width}`, { timeout: 60_000 }, async () => {
    const context = await web.browser.newContext({ viewport });
    try {
      const tab = await context.newPage();
      const trail = await wire(tab);
      await tab.goto(web.url);
      if (phone) await tab.getByRole("button", { name: /1 decision waits for you/ }).click();
      else await tab.locator("aside.side").getByRole("button", { name: /^Decisions/ }).click();
      const link = tab.getByRole("link", { name: "Open the lane" });
      await link.waitFor();
      expect(await link.getAttribute("href")).toBe(actionUrl);
      await link.click();
      expect(new URL(tab.url()).search).toBe(actionUrl.slice(1));
      const card = tab.locator(`[data-action-id="${ACTION}"]`);
      await card.getByText(ASK).waitFor();
      await expect.poll(() => card.evaluate(el => el.contains(el.ownerDocument.activeElement))).toBe(true);
      expect(trail.closed1003).toBe(0);
      expect(trail.terminal).toBe(0);
      expect(trail.send).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
