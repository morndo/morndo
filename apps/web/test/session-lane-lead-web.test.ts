// The lane header shows the lead the hub named (web slice W7): Claude for a Claude Code lane, You for a PTY lane.
// Both layouts. Made-up roster only.
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";
const PTY_SESSION = "22222222-2222-4222-8222-222222222222";
const CLAUDE = "harbor-session-11111111-1111-4111-8111-111111111111-aaaaaaaa";
const PTY = "harbor-session-22222222-2222-4222-8222-222222222222-bbbbbbbb";
const CLOCK = "2026-11-30T06:00:00.000Z";
const workers = [
  { id: "%0", name: "manager", cockpitLaneId: "manager" },
  { id: "harbor.session.11111111-1111-4111-8111-111111111111", name: "notes", cockpitLaneId: CLAUDE },
  { id: "harbor.session.22222222-2222-4222-8222-222222222222", name: "shell", cockpitLaneId: PTY },
].map(w => ({ ...w, node: "harbor", location: "/work/demo", offline: false, title: null, lastMessageAt: null, needsYou: false, waitingOn: null, state: "quiet", changedAt: 0 }));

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

function laneBody(id: string) {
  const claude = id.endsWith(CLAUDE) || id.includes(CLAUDE);
  return {
    id: claude ? CLAUDE : PTY,
    title: claude ? "notes" : "shell",
    leadName: claude ? "Claude" : "You",
    state: "ok",
    stateWord: "Ready",
    session: {
      engine: claude ? "claude" : "pty",
      host: "harbor",
      sessionId: claude ? CLAUDE_SESSION : PTY_SESSION,
      state: "idle",
    },
  };
}

async function wire(tab: Page) {
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as { t: string; n?: number };
      if (frame.t === "hello") {
        say({ t: "snapshot", epoch: "demo", seq: 0, workers });
        say({ t: "reading", reads: {}, muted: [] });
        say({ t: "manager", queue: false });
        say({ t: "decisions", items: [], ledger: { configured: false, ok: true, at: null } });
      }
      if (frame.t === "ping") say({ t: "pong", n: frame.n });
    });
  });
  await tab.routeWebSocket(url => url.pathname === "/api/terminal", ws => { void ws.close({ code: 4404 }); });
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => {
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id?: number; method?: string; params?: { sessionId?: string } };
      const claude = f.params?.sessionId === CLAUDE_SESSION;
      if (f.method === "initialize") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude", "pty"], server: { name: "Demo hub", version: "1.0.0" } } }));
      if (f.method === "session.subscribe") ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 1, snapshot: {
          session: { engine: claude ? "claude" : "pty", host: "harbor", sessionId: f.params?.sessionId, state: "idle", title: claude ? "notes" : "shell", cwd: "/work/demo", createdAt: CLOCK, lastSeq: 0, pendingActions: 0 },
          items: [], pendingActions: [],
        },
      } }));
    });
  });
  await tab.route("**/api/cockpit/lanes/*", route => route.fulfill({ json: laneBody(route.request().url()) }));
}

const sizes = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;

for (const viewport of sizes) {
  const phone = viewport.width === 390;
  const pick = (tab: Page, name: string) => phone ? tab.locator(`[data-chat="${name}"]`) : tab.locator("button.row").getByText(name, { exact: true });
  it(`shows the lane's lead at ${viewport.width}`, async () => {
    const context = await web.browser.newContext({ viewport });
    try {
      const tab = await context.newPage();
      await wire(tab);
      await tab.goto(web.url);
      await pick(tab, "notes").click();
      const heading = tab.locator(".lane-heading");
      await expect.poll(() => heading.innerText(), { timeout: 8_000 }).toContain("Claude");
      if (phone) await tab.getByRole("button", { name: "Back to chats" }).click();
      await pick(tab, "shell").click();
      await expect.poll(() => heading.innerText(), { timeout: 8_000 }).toContain("You");
    } finally {
      await context.close();
    }
  });
}
