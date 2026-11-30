// The lane's approval card, as a live request arrives (web slice round 09). A Write carries its full path, a Bash
// field that loosens a safeguard is the first line, and characters a screen would hide are written out. An 80 KiB
// Write that arrives whole still sends its fingerprint. An empty plan cannot be approved. A question with choices
// still takes the person's own words, and the ask can be declined. Made-up names only.
import type { Page, WebSocketRoute } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const CLOCK = "2026-11-30T06:00:00.000Z";
const SHA = "cd".repeat(32);
const PATH = "/work/demo/harbour/evening.txt";
const BIG = "y".repeat(80 * 1024);

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%}</style></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

type Control = {
  answers: unknown[];
  reads: unknown[];
  replays: number[];
  send(frame: unknown): void;
  drop(): Promise<void>;
  event(event: unknown): void;
};

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

function permission(actionId: string, toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    actionId, kind: "permission", title: toolName, toolName, toolUseId: `tool-${actionId}`, requestedAt: CLOCK,
    description: "Check the harbour notes", input, truncated: false, inputSha256: SHA, ...extra,
  };
}

async function open(tab: Page, pending: unknown, live?: unknown, read?: (attempt: number) => object | undefined): Promise<Control> {
  const control: Control = { answers: [], reads: [], replays: [], send() {}, async drop() {}, event() {} };
  let seq = 1;
  control.event = event => control.send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION, seq: seq++, at: CLOCK, event } });
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => ws.onMessage(raw => {
    const frame = JSON.parse(String(raw)) as { t: string; n?: number };
    if (frame.t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "demo", seq: 0, workers: [] }));
    if (frame.t === "ping") ws.send(JSON.stringify({ t: "pong", n: frame.n }));
  }));
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", (ws: WebSocketRoute) => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    control.send = say;
    control.drop = () => ws.close({ code: 1011 });
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id?: number; method?: string; params?: { fromSeq?: number; answer?: { kind?: string; inputSha256?: string } } };
      if (f.method === "initialize") say({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } });
      if (f.method === "session.subscribe" && f.params?.fromSeq !== undefined) {
        control.replays.push(f.params.fromSeq);
        say({ jsonrpc: "2.0", id: f.id, result: { mode: "replay", nextSeq: f.params.fromSeq } });
      } else if (f.method === "session.subscribe") say({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 1, snapshot: {
          session: { sessionId: SESSION, title: "Harbour notes", cwd: "/work/demo/harbour", engine: "claude", state: "waiting", createdAt: CLOCK, lastSeq: 0, pendingActions: pending ? 1 : 0 },
          items: live ? [{ itemId: "m-open", kind: "assistant", complete: true, text: "The lane is open." }] : [],
          pendingActions: pending ? [pending] : [],
        },
      } });
      if (f.method === "session.action") {
        control.reads.push(f.params);
        const reply = read?.(control.reads.length);
        if (reply) say({ jsonrpc: "2.0", id: f.id, ...reply });
      }
      if (f.method === "session.answer") {
        const answer = f.params?.answer;
        control.answers.push(answer);
        const missing = answer?.kind === "allow" && answer.inputSha256 !== SHA;
        say(missing
          ? { jsonrpc: "2.0", id: f.id, error: { code: -32012, message: "fetch the whole request (session.action) and send its inputSha256" } }
          : { jsonrpc: "2.0", id: f.id, result: { ok: true } });
      }
    });
  });
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({
    json: { id: LANE, title: "Harbour notes", state: "warn", stateWord: "Waits for you", session: { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting" }, leadName: "Claude" },
  }));
  await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
  await tab.getByRole("region", { name: "Session lane" }).waitFor({ timeout: 8_000 });
  await tab.getByText(live ? "The lane is open." : "Waiting for you").waitFor({ timeout: 8_000 });
  if (live) control.event({ type: "action.requested", action: live });
  return control;
}

it("reads a cut permission again when a dropped connection resumes with replay", { timeout: 35_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const whole = permission("write-replay", "Write", { file_path: PATH, content: "Entire harbour draft" });
    const cut = { ...whole, truncated: true, input: {} };
    const control = await open(tab, null, cut, attempt => attempt === 1 ? undefined : { result: { action: whole } });
    const params = { sessionId: SESSION, actionId: whole.actionId };
    await expect.poll(() => control.reads).toEqual([params]);
    expect(await tab.getByRole("button", { name: "Allow", exact: true }).count()).toBe(0);
    await control.drop();
    await expect.poll(() => control.replays).toEqual([2]);
    await expect.poll(() => control.reads).toEqual([params, params]);
    expect(await tab.getByLabel("Request input").innerText()).toContain("Entire harbour draft");
    await tab.getByRole("button", { name: "Allow", exact: true }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "allow", inputSha256: SHA }]);
  } finally {
    await tab.close();
  }
});

it("offers a manual retry for a failed whole-plan read", { timeout: 35_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const whole = {
      actionId: "plan-retry", kind: "plan", title: "Approve the plan?", toolName: "ExitPlanMode", toolUseId: "tool-plan-retry",
      requestedAt: CLOCK, plan: "Update the sample index.", input: {}, truncated: false, inputSha256: SHA,
    };
    const control = await open(tab, { ...whole, truncated: true, plan: "" }, undefined, attempt => attempt === 1
      ? { error: { code: -32051, message: "The session host is unavailable." } }
      : { result: { action: whole } });
    await expect.poll(() => control.reads.length).toBe(1);
    expect(await tab.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
    const retry = tab.getByRole("button", { name: "Retry reading the request" });
    await expect.poll(() => retry.isVisible()).toBe(true);
    await retry.click();
    expect(await tab.getByLabel("Request input").innerText()).toBe(whole.plan);
    await tab.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "approvePlan", inputSha256: SHA }]);
  } finally {
    await tab.close();
  }
});

it("replaces a request in the conversation with its resolution", { timeout: 35_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const first = permission("write-first", "Write", { file_path: PATH, content: "First draft" });
    const control = await open(tab, null, first);
    const request = tab.locator('[data-action-id="write-first"]');
    await request.waitFor();
    control.event({ type: "item.completed", item: { itemId: "reply", kind: "assistant", text: "The next note.", complete: true } });
    control.event({ type: "action.requested", action: permission("write-next", "Write", { file_path: PATH, content: "Next draft" }) });
    control.event({ type: "action.resolved", actionId: first.actionId, resolution: "allowed", by: "owner" });
    const note = tab.getByText("Answered by you.", { exact: true });
    await note.waitFor();
    expect(await request.count()).toBe(0);
    const reply = await tab.locator('[data-session-item="reply"]').elementHandle();
    expect(await note.evaluate((el, later) => Boolean(later && el.compareDocumentPosition(later) & 4), reply)).toBe(true);
    const next = await tab.locator('[data-action-id="write-next"]').elementHandle();
    expect(await note.evaluate((el, later) => Boolean(later && el.compareDocumentPosition(later) & 4), next)).toBe(true);
  } finally {
    await tab.close();
  }
});

it("lays out a Write's full path and writes hidden characters out of a Bash command", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const command = `echo hello\n\u202E\u200B\u001b[31mred`;
    await open(tab, permission("bash-1", "Bash", {
      command, description: "Check the harbour notes", dangerouslyDisableSandbox: true, run_in_background: true,
    }));
    const pre = tab.getByRole("region", { name: "Session lane" }).getByLabel("Request input");
    await pre.waitFor({ timeout: 8_000 });
    const text = await pre.innerText();
    const lines = text.split("\n");
    expect(lines[0]).toBe("dangerouslyDisableSandbox: true");
    expect(text).toContain("echo hello");
    expect(text).toContain("\\u{202E}");
    expect(text).toContain("\\u{200B}");
    expect(text).toContain("\\u{1B}");
    expect(text).not.toContain("\u202E");
    expect(lines).toContain("run_in_background: true");
  } finally {
    await context.close();
  }
  const write = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab2 = await write.newPage();
    await open(tab2, permission("write-1", "Write", { file_path: PATH, content: "evening draft\nsecond line" }));
    const body = await tab2.getByLabel("Request input").innerText();
    expect(body).toContain(`File: ${PATH}`);
    expect(body).toContain("evening draft\nsecond line");
    expect(body.startsWith("evening draft")).toBe(false);
  } finally {
    await write.close();
  }
});

it("allows an 80 KiB Write that arrives live and whole", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, null, permission("write-live", "Write", { file_path: PATH, content: BIG }));
    await tab.getByRole("button", { name: "Allow" }).click({ timeout: 15_000 });
    await expect.poll(() => control.answers).toEqual([{ kind: "allow", inputSha256: SHA }]);
    expect(await tab.getByRole("alert").count()).toBe(0);
  } finally {
    await context.close();
  }
}, 40_000);

it("offers no Approve for a plan with no text", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    await open(tab, {
      actionId: "plan-1", kind: "plan", title: "ExitPlanMode", toolName: "ExitPlanMode", toolUseId: "tool-plan",
      requestedAt: CLOCK, plan: "", input: {}, truncated: false,
    });
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByRole("heading", { name: "ExitPlanMode" }).waitFor({ timeout: 8_000 });
    expect(await lane.getByText("The plan is empty.").count()).toBe(1);
    expect(await lane.getByRole("button", { name: "Approve" }).count()).toBe(0);
    expect(await lane.getByRole("button", { name: "Reject" }).count()).toBe(1);
  } finally {
    await context.close();
  }
});

it("takes a question's own words and can decline the ask", async () => {
  const question = "Which colour should the sample use?";
  const ask = {
    actionId: "ask-1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-ask",
    requestedAt: CLOCK, input: {}, questions: [{ question, header: "Colour", options: [{ label: "Blue" }, { label: "Green" }], multiSelect: false }],
  };
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask);
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByRole("radio", { name: "Blue" }).waitFor({ timeout: 8_000 });
    expect(await lane.getByRole("textbox", { name: "Other" }).count()).toBe(1);
    expect(await lane.getByRole("button", { name: "Decline" }).count()).toBe(1);
    await lane.getByRole("textbox", { name: "Other" }).fill("amber");
    await lane.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "answers", answers: { [question]: "amber" } }]);
  } finally {
    await context.close();
  }
  const decline = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab2 = await decline.newPage();
    const control2 = await open(tab2, ask);
    await tab2.getByRole("button", { name: "Decline" }).click({ timeout: 8_000 });
    await expect.poll(() => control2.answers).toEqual([{ kind: "deny", message: "Declined from the lane." }]);
  } finally {
    await decline.close();
  }
});

it("sends ticked choices and the typed words together", async () => {
  const question = "Which sections should the sample keep?";
  const ask = {
    actionId: "ask-many", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-many",
    requestedAt: CLOCK, input: {}, questions: [{ question, header: "Sections", options: [{ label: "Blue" }, { label: "Green" }, { label: "Gold" }], multiSelect: true }],
  };
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask);
    const lane = tab.getByRole("region", { name: "Session lane" });
    await lane.getByRole("checkbox", { name: "Blue" }).check();
    await lane.getByRole("checkbox", { name: "Green" }).check();
    await lane.getByRole("textbox", { name: "Other" }).fill("and amber");
    expect(await lane.getByRole("checkbox", { name: "Blue" }).isChecked()).toBe(true);
    expect(await lane.getByRole("checkbox", { name: "Green" }).isChecked()).toBe(true);
    await lane.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "answers", answers: { [question]: ["Blue", "Green", "and amber"] } }]);
  } finally {
    await context.close();
  }
});

it("clears a single choice when Other is typed, and sends the typed words", async () => {
  const question = "Which colour should the sample use?";
  const ask = {
    actionId: "ask-one", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-one",
    requestedAt: CLOCK, input: {}, questions: [{ question, header: "Colour", options: [{ label: "Blue" }, { label: "Green" }], multiSelect: false }],
  };
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask);
    const lane = tab.getByRole("region", { name: "Session lane" });
    const blue = lane.getByRole("radio", { name: "Blue" });
    await blue.check();
    expect(await blue.isChecked()).toBe(true);
    await lane.getByRole("textbox", { name: "Other" }).fill("amber");
    expect(await blue.isChecked(), "the form shows the words that will be sent").toBe(false);
    await lane.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "answers", answers: { [question]: "amber" } }]);
  } finally {
    await context.close();
  }
});
