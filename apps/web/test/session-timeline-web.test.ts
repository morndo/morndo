import { afterAll, beforeAll, expect, it } from "vitest";
import type { Item, SessionSnapshot } from "../../../packages/session-api/src/index.ts";
import { startWeb, type Web } from "./harness.ts";

const LANE = "notes-session-1";
const SESSION = "c8e8d615-1fdb-4d52-8be3-51600f02f376";
const AT = "2026-01-01T08:30:00.000Z";
const long = "W".repeat(1100);
const code = `const note = "${long}";`;
const image = '<img src="bad.png" onerror="globalThis.executed = true">';
const items: Item[] = [
  { itemId: "thought", kind: "thinking", complete: true, text: "Check the note." },
  { itemId: "chat", kind: "assistant", complete: true, text: `The note is ready.\n\n${image}\n\n\`\`\`js\n${code}\n\`\`\`` },
  { itemId: "edit", kind: "toolUse", toolName: "Edit", toolUseId: "edit-1", input: { file_path: "note.txt", old_string: "old text", new_string: long } },
  { itemId: "result", kind: "toolResult", toolUseId: "edit-1", isError: false, text: "Tool output: saved." },
  { itemId: "cut", kind: "assistant", complete: true, truncated: true, text: "Short preview." },
];
const snapshot: SessionSnapshot = {
  session: { sessionId: SESSION, title: "Notes session", cwd: "/project/notes", engine: "claude", state: "waiting", createdAt: AT, lastSeq: 23, pendingActions: 1 },
  pendingActions: [{ actionId: "q-review", title: "Review note", kind: "permission", toolUseId: "edit-1", toolName: "Edit", requestedAt: AT, input: { new_string: long } }],
  items, olderItems: true,
};

const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%}</style></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "dev-1", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
  window.__ready = true;
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(page); }, 60_000);
afterAll(async () => { await web?.close(); });

it("draws one readable phone conversation with inert HTML, tool details, code and paging", { timeout: 40_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await tab.route("**/api/cockpit/lanes/*", route => route.fulfill({ json: { id: LANE, title: "Notes session", session: { sessionId: SESSION, engine: "claude", state: "waiting", host: "notes-node" } } }));
    await tab.routeWebSocket("**/api/feed", ws => ws.onMessage(raw => {
      if (JSON.parse(String(raw)).t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "e1", seq: 0, workers: [] }));
    }));
    await tab.routeWebSocket("**/api/cockpit/sessions", ws => ws.onMessage(raw => {
      const m = JSON.parse(String(raw)) as { method: string; id: string; params: Record<string, unknown> };
      // Tool input is a JSON value on the wire, including null.
      const lookup = { itemId: "lookup", kind: "toolUse", toolUseId: "lookup-1", toolName: "Lookup", input: null };
      const result = ({
        initialize: { protocolVersion: "1.0", server: { name: "hub", version: "1.0" }, engines: ["claude", "pty"] },
        "session.subscribe": { mode: "snapshot", snapshot: { ...snapshot, items: [...snapshot.items, lookup] }, nextSeq: 24 },
        "session.history": { items: [{ itemId: "older", kind: "user", text: "Earlier note." }], more: false },
        "session.item": { item: { itemId: "cut", kind: "assistant", complete: true, text: "The full entry was loaded." } },
      } as Record<string, unknown>)[m.method];
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    }));
    await tab.goto(new URL(`/?lane=${LANE}&action=q-review`, web.url).href);
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByText("The note is ready.").waitFor({ timeout: 5000 });
    await lane.getByText("Thought", { exact: true }).waitFor();
    expect(await lane.getByText(image, { exact: true }).count()).toBe(1);
    expect(await lane.locator("img").count()).toBe(0);
    expect(await tab.evaluate(() => "executed" in globalThis)).toBe(false);
    await tab.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await lane.getByRole("button", { name: "Copy code" }).click();
    await expect.poll(() => tab.evaluate(() => navigator.clipboard.readText())).toBe(`${code}\n`);
    await lane.getByText("Edited note.txt +1 \u22121", { exact: true }).click();
    await lane.getByText("\u2212 old text", { exact: true }).waitFor();
    await lane.getByText("Tool output: saved.").waitFor();
    await lane.getByText("Lookup", { exact: true }).click();
    await lane.getByText("null", { exact: true }).waitFor();
    await lane.locator('[data-action-id="q-review"]').getByText("Review note").waitFor();
    expect(await tab.evaluate(() => globalThis.document.documentElement.scrollWidth)).toBe(390);
    const wrapped = await lane.locator("pre").evaluateAll(blocks => blocks.length >= 2 && blocks.every(block => block.scrollWidth <= block.clientWidth + 1));
    expect(wrapped).toBe(true);
    await lane.getByRole("button", { name: "Load earlier messages" }).click();
    await lane.getByText("Earlier note.").waitFor();
    await lane.getByRole("button", { name: "Load full entry" }).click();
    await lane.getByText("The full entry was loaded.").waitFor();
    const keyboardTop = await tab.evaluate(() => {
      const viewport = window.visualViewport!;
      const height = window.innerHeight - 280;
      Object.defineProperties(viewport, { height: { value: height }, offsetTop: { value: 0 } });
      viewport.dispatchEvent(new Event("resize"));
      return height;
    });
    const composer = lane.getByRole("textbox", { name: "Message this lane" });
    await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(keyboardTop);
  } finally {
    await tab.close();
  }
});

it("labels session messages by their sender, including system batches", { timeout: 30_000 }, async () => {
  const messages: Item[] = [
    { itemId: "owner-note", kind: "user", by: "owner", text: "Please compile the notes." },
    { itemId: "system-note", kind: "user", by: "system", text: "The indexer sent a batch." },
    { itemId: "named-note", kind: "user", by: "reviewer-1", text: "Review the next draft." },
    { itemId: "initial-note", kind: "user", text: "Start the sample." },
  ];
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await tab.route("**/api/cockpit/lanes/*", route => route.fulfill({ json: {
      id: LANE, title: "Notes session", session: { sessionId: SESSION, engine: "claude", state: "waiting", host: "notes-node" },
      crew: [{ id: "reviewer-1", name: "Demo reviewer", kind: "agent" }],
    } }));
    await tab.routeWebSocket("**/api/feed", ws => ws.onMessage(raw => {
      if (JSON.parse(String(raw)).t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "e1", seq: 0, workers: [] }));
    }));
    await tab.routeWebSocket("**/api/cockpit/sessions", ws => ws.onMessage(raw => {
      const { method, id } = JSON.parse(String(raw)) as { method: string; id: number };
      const result = method === "initialize" ? { protocolVersion: "1.0", server: { name: "hub", version: "1.0" }, engines: ["claude"] }
        : { mode: "snapshot", snapshot: { ...snapshot, items: messages }, nextSeq: 24 };
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }));
    await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
    const owner = tab.locator('[data-session-item="owner-note"]');
    const system = tab.locator('[data-session-item="system-note"]');
    const named = tab.locator('[data-session-item="named-note"]');
    expect(await owner.locator("header strong").innerText()).toBe("You");
    expect(await owner.locator(".av.principal").count()).toBe(1);
    expect(await system.locator("header strong").innerText()).toBe("System");
    expect(await system.locator(".av.system").count()).toBe(1);
    expect(await named.locator("header strong").innerText()).toBe("Demo reviewer");
    expect(await named.locator(".av.agent").count()).toBe(1);
    expect(await tab.locator('[data-session-item="initial-note"] header strong').innerText()).toBe("You");
  } finally {
    await tab.close();
  }
});

it("renders a PTY snapshot and its output through the existing terminal viewport", { timeout: 30_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  let output: (() => void) | undefined;
  const resized: Record<string, unknown>[] = [];
  try {
    await tab.route("**/api/cockpit/lanes/*", route => route.fulfill({ json: { id: LANE, title: "Notes terminal", session: { sessionId: SESSION, engine: "pty", state: "running", host: "notes-node" } } }));
    await tab.routeWebSocket("**/api/feed", ws => ws.onMessage(raw => {
      if (JSON.parse(String(raw)).t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "e1", seq: 0, workers: [] }));
    }));
    const paneUrls: string[] = [];
    tab.on("websocket", ws => { if (new URL(ws.url()).pathname === "/api/terminal") paneUrls.push(ws.url()); });
    await tab.routeWebSocket("**/api/cockpit/sessions", ws => ws.onMessage(raw => {
      const m = JSON.parse(String(raw)) as { method: string; id: string; params: Record<string, unknown> };
      const session = { ...snapshot.session, title: "Notes terminal", engine: "pty", state: "running", pendingActions: 0 };
      const screen = { cols: 80, rows: 20, alternate: false, cursor: { row: 0, col: 0 }, text: "", vt: Buffer.from("notes ready\r\n").toString("base64") };
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: "1.0", server: { name: "hub", version: "1.0" }, engines: ["claude", "pty"] },
        "session.subscribe": { mode: "snapshot", snapshot: { session, screen, items: [], pendingActions: [] }, nextSeq: 24 },
        "session.resize": { ok: true },
      };
      if (m.method === "session.subscribe") output = () => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION, at: AT, seq: 24, event: { type: "output", data: Buffer.from("notes live\r\n").toString("base64") } } }));
      };
      if (m.method === "session.resize") resized.push(m.params);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: results[m.method] }));
    }));
    await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
    const terminal = tab.getByRole("region", { name: "Terminal of #Notes terminal" });
    await terminal.locator(".xterm-rows", { hasText: "notes ready" }).waitFor({ timeout: 5000 });
    output?.();
    await terminal.locator(".xterm-rows", { hasText: "notes live" }).waitFor();
    await expect.poll(() => resized.length).toBeGreaterThan(0);
    expect(resized[0]).toMatchObject({ sessionId: SESSION, cols: expect.any(Number), rows: expect.any(Number) });
    expect(paneUrls).toEqual([]);
  } finally {
    await tab.close();
  }
});
