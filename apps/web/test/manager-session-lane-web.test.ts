// Opening the app lands on Home. The Manager's structured lane opens when the person picks the Manager,
// and when a pane they picked follows onto that session. A decision, status, or usage push does not open it.
// Back after opening it returns where the person was.
import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "a1b2c3d4-e5f6-4789-8012-3456789abcde";
const WORKER = `harbor.session.${SESSION}`;
const LANE = laneOf(WORKER);
const PANE = "%3";
const CLOCK = "2026-03-01T10:00:00.000Z";
const MESSAGE = "The morning note is ready.";

function laneOf(workerId: string): string {
  const slug = workerId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  const hash = createHash("sha256").update(workerId).digest("hex").slice(0, 8);
  const tail = `-${hash}`;
  return `${(slug.length > 0 ? slug : "l").slice(0, 200 - tail.length)}${tail}`;
}

const row = (w: { id: string; name: string; cockpitLaneId?: string }) => ({
  ...w, node: "harbor", location: "/work/lane", offline: false, title: null, lastMessageAt: null,
  needsYou: false, waitingOn: null, state: "quiet", changedAt: 0,
});
const sessionManager = row({ id: WORKER, name: "manager", cockpitLaneId: LANE });
const paneManager = row({ id: PANE, name: "manager" });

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

async function open(width: number, workers: ReturnType<typeof row>[], search = "") {
  const context = await web.browser.newContext({ viewport: { width, height: 860 } });
  const tab = await context.newPage();
  let say: (frame: unknown) => void = () => {};
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => {
    const send = (frame: unknown) => ws.send(JSON.stringify(frame));
    say = send;
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as { t: string; n?: number; worker?: string | null };
      if (frame.t === "hello") {
        send({ t: "snapshot", epoch: "demo", seq: 0, workers });
        send({ t: "reading", reads: {}, muted: [] });
        send({ t: "manager", queue: true });
      }
      if (frame.t === "ping") send({ t: "pong", n: frame.n });
      if (frame.t === "watch" && frame.worker) send({ t: "history", worker: frame.worker, messages: [], session: null });
    });
  });
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => {
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id: string; method: string };
      if (f.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } }));
      if (f.method === "session.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 2, snapshot: {
          session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "idle", title: "manager", cwd: "/work/lane", createdAt: CLOCK, lastSeq: 1, pendingActions: 0 },
          items: [{ kind: "assistant", itemId: "note", text: MESSAGE, complete: true }],
          pendingActions: [],
        },
      } }));
    });
  });
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({
    json: { id: LANE, title: "manager", session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "idle" } },
  }));
  await tab.goto(search ? new URL(search, web.url).href : web.url);
  return {
    tab,
    follow() {
      say({ t: "events", events: [
        { epoch: "demo", seq: 1, at: 1, body: { type: "WorkerGone", workerId: PANE } },
        { epoch: "demo", seq: 2, at: 2, body: {
          type: "WorkerAppeared", worker: { id: WORKER, name: "manager", location: "/work/lane", node: "harbor", cockpitLaneId: LANE },
          state: "quiet", changedAt: 2, offline: false,
        } },
      ] });
    },
    async close() { await context.close(); },
  };
}

async function showsLane(tab: Page) {
  await tab.locator("section.session-lane").waitFor({ timeout: 8_000 });
  await tab.getByText(MESSAGE).waitFor({ timeout: 8_000 });
  expect(await tab.getByText("This session lane is unavailable.").count()).toBe(0);
  expect(await tab.getByRole("tab", { name: "Terminal" }).count()).toBe(0);
  expect(await tab.getByText("a menu is open in the manager's terminal").count()).toBe(0);
}

async function staysPut(tab: Page, heading: string) {
  await tab.getByRole("heading", { name: heading, level: 1 }).waitFor({ timeout: 8_000 });
  expect(await tab.locator("section.session-lane").count()).toBe(0);
  expect(await tab.getByText("This session lane is unavailable.").count()).toBe(0);
  expect(await tab.getByText(MESSAGE).count()).toBe(0);
}

for (const width of [1400, 390]) {
  const phone = width === 390;
  it(`lands on ${phone ? "Chats" : "Home"} and does not open the Manager lane at ${phone ? "phone" : "desktop"} width`, { timeout: 40_000 }, async () => {
    const page = await open(width, [sessionManager]);
    try { await staysPut(page.tab, phone ? "Chats" : "Home"); }
    finally { await page.close(); }
  });

  it(`follows the Manager's name onto the session lane at ${phone ? "phone" : "desktop"} width`, { timeout: 40_000 }, async () => {
    const page = await open(width, [paneManager]);
    try {
      if (phone) {
        await page.tab.locator("[data-chat='manager']").click();
        await page.tab.getByRole("textbox", { name: "Message Manager" }).waitFor({ timeout: 8_000 });
      } else {
        await page.tab.locator("button.row", { hasText: "Manager" }).first().click();
        await page.tab.getByRole("tab", { name: "Terminal" }).waitFor({ timeout: 8_000 });
      }
      page.follow();
      await showsLane(page.tab);
    } finally { await page.close(); }
  });

  it(`Back after opening the Manager lane returns without the unavailable sentence at ${phone ? "phone" : "desktop"} width`, { timeout: 40_000 }, async () => {
    const page = await open(width, [paneManager]);
    try {
      if (phone) {
        await page.tab.locator("[data-chat='manager']").click();
        await page.tab.getByRole("textbox", { name: "Message Manager" }).waitFor({ timeout: 8_000 });
      } else {
        await page.tab.locator("button.row", { hasText: "Manager" }).first().click();
        await page.tab.getByRole("tab", { name: "Terminal" }).waitFor({ timeout: 8_000 });
      }
      page.follow();
      await showsLane(page.tab);
      if (phone) await page.tab.getByRole("button", { name: "Back to chats" }).click();
      else await page.tab.goBack();
      await staysPut(page.tab, phone ? "Chats" : "Home");
    } finally { await page.close(); }
  });

  it(`Chats with the Manager session selected opens its lane at ${phone ? "phone" : "desktop"} width`, { timeout: 40_000 }, async () => {
    const page = await open(width, [sessionManager]);
    try {
      await staysPut(page.tab, phone ? "Chats" : "Home");
      if (phone) await page.tab.getByRole("button", { name: "Home" }).click();
      await page.tab.getByRole("button", { name: "Chats" }).click();
      await showsLane(page.tab);
      if (phone) await page.tab.getByRole("button", { name: "Back to chats" }).click();
      else await page.tab.goBack();
      await staysPut(page.tab, phone ? "Chats" : "Home");
    } finally { await page.close(); }
  });
}

it("a usage push, an activity push and an alert push do not open the Manager lane", { timeout: 40_000 }, async () => {
  for (const search of ["/?view=dashboard", "/?view=activity", "/?view=alerts"]) {
    const page = await open(1400, [sessionManager], search);
    try { await staysPut(page.tab, search === "/?view=dashboard" ? "Home" : "Activity"); }
    finally { await page.close(); }
  }
});

it("a decision push, a decision link, a status push and a usage push do not open the Manager lane on the phone", { timeout: 40_000 }, async () => {
  const page = await open(390, [sessionManager], "/?view=decisions");
  try {
    await page.tab.getByRole("heading", { name: "You're caught up." }).waitFor({ timeout: 8_000 });
    expect(await page.tab.locator("section.session-lane").count()).toBe(0);
  } finally { await page.close(); }
  const linked = await open(390, [sessionManager], "/?decision=brief-1");
  try {
    await linked.tab.getByRole("heading", { name: "You're caught up." }).waitFor({ timeout: 8_000 });
    expect(await linked.tab.locator("section.session-lane").count()).toBe(0);
  } finally { await linked.close(); }
  const status = await open(390, [sessionManager], "/?view=alerts");
  try { await staysPut(status.tab, "Status"); }
  finally { await status.close(); }
  const usage = await open(390, [sessionManager], "/?view=dashboard");
  try { await staysPut(usage.tab, "Home"); }
  finally { await usage.close(); }
});
