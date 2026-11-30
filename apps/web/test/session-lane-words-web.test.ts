// Tool rows, thinking, the stop control and the lane title (web slice round 06). A phone lane says what
// happened, keeps a long title to two lines, and stops a turn with a button. Made-up names only.
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34";
const LANE = "harbor-session-b7e1c4a0-2d3f-4b5a-9c6d-7e8f9012ab34-c0ffee01";
const TITLE = "Before the draft is filed, ask which harbour colour the notes should keep and which sections belong in the evening notes";
const CWD = "/work/harbour";
const CLOCK = "2026-11-30T06:00:00.000Z";
const LATER = "2026-11-30T06:00:04.000Z";

const questions = [
  { question: "Which colour?", header: "Colour", options: [{ label: "Blue" }, { label: "Red" }], multiSelect: false },
  { question: "Which sections?", header: "Sections", options: [{ label: "Intro" }, { label: "FAQ" }], multiSelect: true },
];
const call = (itemId: string, toolName: string, input: unknown) => ({
  itemId, kind: "toolUse", toolName, toolUseId: `call-${itemId}`, input,
});
const items = [
  { itemId: "user", kind: "user", text: "Check the harbour notes." },
  { itemId: "thought", kind: "thinking", complete: true, text: "The notes need a colour." },
  call("ran", "Bash", { command: "npm test" }),
  call("read", "Read", { file_path: `${CWD}/notes/plan.md` }),
  call("wrote", "Write", { file_path: `${CWD}/answers.txt` }),
  call("edit", "Edit", { file_path: `${CWD}/notes/plan.md`, old_string: "a\nb", new_string: "a\nc\nd" }),
  call("grep", "Grep", { pattern: "Halden" }),
  call("glob", "Glob", { pattern: "*.md" }),
  call("web", "WebFetch", { url: "https://example.com/partners" }),
  call("ask", "AskUserQuestion", { questions }),
  call("todos", "TodoWrite", { todos: [
    { content: "Colour", status: "completed" },
    { content: "Sections", status: "completed" },
    { content: "Draft", status: "pending" },
    { content: "File", status: "pending" },
  ] }),
  call("plan", "ExitPlanMode", { plan: "File the notes." }),
  call("other", "Sketch", { subject: "the quay" }),
];
const pending = [
  {
    actionId: "ask-1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "call-ask",
    requestedAt: CLOCK, input: { questions }, questions,
  },
  {
    actionId: "perm-1", kind: "permission", title: "Write", toolName: "Write", toolUseId: "call-wrote",
    requestedAt: CLOCK, input: { file_path: `${CWD}/answers.txt`, content: "Blue\nIntro\n" },
  },
];

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

async function openLane(tab: Page): Promise<{ send: (frame: unknown) => void }> {
  let send: (frame: unknown) => void = () => {};
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({ json: {
    id: LANE, title: TITLE, state: "warn", stateWord: "Working", leadName: "Claude",
    session: { sessionId: SESSION, engine: "claude", state: "running", host: "harbor" },
  } }));
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => ws.onMessage(raw => {
    const frame = JSON.parse(String(raw)) as { t: string; n?: number };
    if (frame.t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "demo", seq: 0, workers: [] }));
    if (frame.t === "ping") ws.send(JSON.stringify({ t: "pong", n: frame.n }));
  }));
  await tab.routeWebSocket(url => url.pathname === "/api/terminal", ws => { void ws.close({ code: 4404 }); });
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", ws => {
    send = frame => ws.send(JSON.stringify(frame));
    let seq = 4;
    ws.onMessage(raw => {
      const call = JSON.parse(String(raw)) as { id?: number; method?: string };
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      if (call.method === "initialize") reply({ protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } });
      if (call.method === "session.subscribe") reply({
        mode: "snapshot", nextSeq: seq, snapshot: {
          session: { sessionId: SESSION, title: TITLE, cwd: CWD, engine: "claude", state: "running", createdAt: CLOCK, lastSeq: 3, pendingActions: pending.length },
          items, pendingActions: pending, olderItems: false,
        },
      });
      if (call.method === "session.interrupt") {
        reply({ ok: true });
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: {
          sessionId: SESSION, seq: seq++, at: LATER, event: { type: "state", state: "idle" },
        } }));
      }
    });
  });
  await tab.setViewportSize({ width: 390, height: 844 });
  await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
  return { send: frame => send(frame) };
}

it("names tool rows by what happened, and keeps an unknown tool's name", { timeout: 40_000 }, async () => {
  const tab = await web.browser.newPage();
  try {
    await openLane(tab);
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByText("Check the harbour notes.").waitFor({ timeout: 8_000 });
    const rows = await lane.locator("summary").evaluateAll(nodes => nodes.map(node => (node.querySelector(".phrase")?.textContent ?? node.textContent ?? "").replace(/\s+/g, " ").trim()));
    expect(rows).toEqual([
      "Thought",
      "Ran npm test",
      "Read notes/plan.md",
      "Wrote answers.txt",
      "Edited notes/plan.md +2 \u22121",
      "Searched for \u201CHalden\u201D",
      "Found files matching *.md",
      "Read example.com/partners",
      "Asked 2 questions",
      "Updated the to-do list, 2 of 4 done",
      "Proposed a plan",
      "Sketch",
    ]);
    await lane.getByText("Wrote answers.txt", { exact: true }).click();
    await lane.locator("pre", { hasText: "answers.txt" }).waitFor();
  } finally {
    await tab.close();
  }
});

it("draws thinking as one quiet line, with the seconds when both times are known", { timeout: 40_000 }, async () => {
  const tab = await web.browser.newPage();
  try {
    const { send } = await openLane(tab);
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByText("Check the harbour notes.").waitFor({ timeout: 8_000 });
    const before = await lane.locator("summary").evaluateAll(nodes => nodes.map(node => (node.querySelector(".phrase")?.textContent ?? node.textContent ?? "").replace(/\s+/g, " ").trim()));
    expect(before).not.toContain("Thinking");
    expect(before[0]).toBe("Thought");
    send({ jsonrpc: "2.0", method: "session.event", params: {
      sessionId: SESSION, seq: 4, at: CLOCK, event: { type: "item.started", itemId: "timed", kind: "thinking" },
    } });
    send({ jsonrpc: "2.0", method: "session.event", params: {
      sessionId: SESSION, seq: 5, at: LATER, event: {
        type: "item.completed", item: { itemId: "timed", kind: "thinking", complete: true, text: "Four seconds on the colour." },
      },
    } });
    await expect.poll(async () => lane.innerText(), { timeout: 8_000 }).toContain("Thought for 4 s");
    await lane.getByText("Thought", { exact: true }).click();
    await lane.getByText("The notes need a colour.").waitFor();
  } finally {
    await tab.close();
  }
});

it("stops a running turn with a filled button, and hides it once the turn is idle", { timeout: 40_000 }, async () => {
  const tab = await web.browser.newPage();
  try {
    await openLane(tab);
    const stop = tab.getByRole("button", { name: "Stop turn" });
    await stop.waitFor({ timeout: 8_000 });
    expect(await tab.getByRole("checkbox", { name: "Stop turn" }).count()).toBe(0);
    const mark = await stop.evaluate(button => {
      const square = button.querySelector(".stop");
      const style = square ? getComputedStyle(square) : null;
      return {
        svg: button.querySelectorAll("svg").length,
        filled: style !== null && style.backgroundColor !== "rgba(0, 0, 0, 0)",
      };
    });
    expect(mark).toEqual({ svg: 0, filled: true });
    await stop.click();
    await expect.poll(() => tab.getByRole("button", { name: "Stop turn" }).count(), { timeout: 8_000 }).toBe(0);
  } finally {
    await tab.close();
  }
});

it("keeps a long lane title to two lines, and a tap shows the whole title", { timeout: 40_000 }, async () => {
  const tab = await web.browser.newPage();
  try {
    await openLane(tab);
    const heading = tab.getByRole("region", { name: "Session lane" }).locator("h1");
    await expect.poll(async () => heading.innerText(), { timeout: 8_000 }).toContain("harbour colour");
    const before = await heading.evaluate(el => {
      const node = el.querySelector("button") ?? el;
      const style = getComputedStyle(node);
      return {
        clamp: style.getPropertyValue("-webkit-line-clamp"),
        lines: node.getBoundingClientRect().height / parseFloat(style.lineHeight),
        name: node.getAttribute("aria-label") ?? node.textContent,
      };
    });
    expect(before.clamp).toBe("2");
    expect(before.lines).toBeLessThanOrEqual(2.05);
    expect(before.name).toBe(TITLE);
    await heading.click();
    const after = await heading.evaluate(el => {
      const node = el.querySelector("button") ?? el;
      const style = getComputedStyle(node);
      return node.getBoundingClientRect().height / parseFloat(style.lineHeight);
    });
    expect(after).toBeGreaterThan(2.05);
    expect(await heading.innerText()).toBe(TITLE);
  } finally {
    await tab.close();
  }
});
