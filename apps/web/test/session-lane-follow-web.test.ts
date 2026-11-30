// Opening a lane at an action that is no longer pending follows the end of the conversation (web slice round 09).
// Made-up names only.
import type { WebSocketRoute } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const CLOCK = "2026-11-30T06:00:00.000Z";
const GONE = "gone-action";

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%}</style></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

const items = Array.from({ length: 40 }, (_, i) => ({
  itemId: `m${i}`, kind: "assistant", complete: true, text: `Harbour note ${i}: the evening draft keeps its place on the page.`,
}));

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

it("follows the end when the linked action is no longer pending", async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  let send: (frame: unknown) => void = () => {};
  try {
    await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as { t: string; n?: number };
      if (frame.t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "demo", seq: 0, workers: [] }));
      if (frame.t === "ping") ws.send(JSON.stringify({ t: "pong", n: frame.n }));
    }));
    await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", (ws: WebSocketRoute) => {
      send = frame => ws.send(JSON.stringify(frame));
      ws.onMessage(raw => {
        const f = JSON.parse(String(raw)) as { id?: number; method?: string };
        if (f.method === "initialize") send({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } });
        if (f.method === "session.subscribe") send({ jsonrpc: "2.0", id: f.id, result: {
          mode: "snapshot", nextSeq: 1, snapshot: {
            session: { sessionId: SESSION, title: "Harbour notes", cwd: "/work/demo/harbour", engine: "claude", state: "idle", createdAt: CLOCK, lastSeq: 0, pendingActions: 0 },
            items, pendingActions: [],
          },
        } });
      });
    });
    await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({
      json: { id: LANE, title: "Harbour notes", state: "idle", stateWord: "Idle", session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "idle" }, leadName: "Claude" },
    }));
    await tab.goto(new URL(`/?lane=${LANE}&action=${GONE}`, web.url).href);
    const thread = tab.locator(".session-lane .thread");
    await tab.getByText("Ready").waitFor({ timeout: 8_000 });
    await expect.poll(() => tab.locator("body").innerText(), { timeout: 8_000 }).toContain("Harbour note 39");
    const gap = () => thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(gap, { timeout: 8_000 }).toBeLessThan(64);
    send({ jsonrpc: "2.0", method: "session.event", params: {
      sessionId: SESSION, seq: 1, at: CLOCK, event: {
        type: "item.completed", item: { itemId: "m-late", kind: "assistant", complete: true, text: "A note that arrived after the lane opened." },
      },
    } });
    await expect.poll(() => tab.locator("body").innerText(), { timeout: 8_000 }).toContain("A note that arrived after the lane opened.");
    expect(await gap()).toBeLessThan(64);
  } finally {
    await tab.close();
  }
});
