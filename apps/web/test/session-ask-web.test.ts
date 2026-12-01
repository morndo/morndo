// An ask of several questions is answered in the lane, on a phone (web slice W4). One submit carries every answer.
// A refusal leaves the form. A resolution from somewhere else settles the lane and the board. A cut permission
// offers Allow only after the whole request has been read. Made-up names only.
import type { Page, WebSocketRoute } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const SESSION = "6f90ad42-d635-443f-aaaf-292ccc44c98c";
const WORKER = `harbor.session.${SESSION}`;
const LANE = "harbor-session-6f90ad42-d635-443f-aaaf-292ccc44c98c-4b81f1d6";
const ACTION = "ask-sample";
const CUT = "cut-sample";
const CLOCK = "2026-11-30T06:00:00.000Z";
const FILE = "Which file name should the sample use?";
const SECTIONS = "Which sections should the sample have?";
const NOTE = "What should the note say?";
const WHOLE = "WHOLE-SAMPLE-CONTENT";
const SHA = "ab".repeat(32);

const questions = [
  { question: FILE, header: "File", options: [{ label: "alpha.txt" }, { label: "beta.txt" }], multiSelect: false },
  { question: SECTIONS, header: "Sections", options: [{ label: "Intro" }, { label: "Summary" }], multiSelect: true },
  { question: NOTE, header: "Note", multiSelect: false },
];
const ask = {
  actionId: ACTION, kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-ask",
  requestedAt: CLOCK, input: { questions }, questions,
};
const cut = {
  actionId: CUT, kind: "permission", title: "Write", toolName: "Write", toolUseId: "tool-cut", requestedAt: CLOCK,
  truncated: true, input: { file_path: "/work/demo/notes.txt", content: "yy" }, inputSha256: SHA,
};
const whole = { ...cut, truncated: false, input: { file_path: "/work/demo/notes.txt", content: WHOLE }, inputSha256: SHA };
const decision = {
  id: "q-sample", asker: { kind: "worker", name: "proofread", workerId: WORKER }, need: "decision",
  title: "3 questions to answer in the lane", shortTitle: null, summary: null, minutes: null, link: null, details: null,
  recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: null, askedAt: Date.now() - 1000,
  tracking: "source", status: "open", source: "open", decision: null, resolution: null, settledAt: null, askedAgain: false,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null, laneId: LANE, messageId: ACTION,
  context: null, contextKind: "screen", options: [], answerBy: "screen", answerable: null,
};
const workers = [
  { id: "%0", name: "manager" },
  { id: WORKER, name: "proofread", cockpitLaneId: LANE },
].map(w => ({ ...w, node: "harbor", location: "/work/demo", offline: false, title: null, lastMessageAt: null, needsYou: false, waitingOn: null, state: "quiet", changedAt: 0 }));
const session = { engine: "claude", host: "harbor", sessionId: SESSION, state: "waiting" };

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script type="module">
  import { mount } from "svelte";
  import Phone from "/src/lib/phone/Phone.svelte";
  mount(Phone, { target: document.body, props: { device: "demo", office: "Test office", verifiedAt: Date.now(), policy: { stay: "7d", stepUp: "1h" }, onSignedOut: () => {} } });
</script></body></html>`;

type Mode = "ok" | "refuse" | "race";
type Control = {
  answers: unknown[];
  reads: unknown[];
  mode: Mode;
  send(frame: unknown): void;
  feed(frame: unknown): void;
};

let web: Web;
beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
afterAll(async () => { await web?.close(); });

async function open(tab: Page, pending: unknown, mode: Mode): Promise<Control> {
  const control: Control = { answers: [], reads: [], mode, send() {}, feed() {} };
  let seq = 3;
  await tab.routeWebSocket(url => url.pathname === "/api/feed", ws => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    control.feed = say;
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
  await tab.routeWebSocket(url => url.pathname === "/api/cockpit/sessions", (ws: WebSocketRoute) => {
    const say = (frame: unknown) => ws.send(JSON.stringify(frame));
    control.send = say;
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { id?: number; method?: string; params?: { answer?: unknown; actionId?: string } };
      if (f.method === "initialize") say({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "1.0.0", engines: ["claude"], server: { name: "Demo hub", version: "1.0.0" } } });
      if (f.method === "session.subscribe") say({ jsonrpc: "2.0", id: f.id, result: {
        mode: "snapshot", nextSeq: 3, snapshot: {
          session: { ...session, title: "proofread", cwd: "/work/demo", createdAt: CLOCK, lastSeq: 2, pendingActions: 1 },
          items: [], pendingActions: [pending],
        },
      } });
      if (f.method === "session.action") {
        control.reads.push(f.params);
        say({ jsonrpc: "2.0", id: f.id, result: { action: whole } });
      }
      if (f.method === "session.answer") {
        control.answers.push(f.params?.answer);
        if (control.mode === "refuse") {
          say({ jsonrpc: "2.0", id: f.id, error: { code: -32602, message: "That choice is not one of the options." } });
          return;
        }
        if (control.mode === "race") {
          say({ jsonrpc: "2.0", id: f.id, error: { code: -32010, message: "the action is already resolved, withdrawn or unknown" } });
        } else {
          say({ jsonrpc: "2.0", id: f.id, result: { ok: true } });
        }
        say({ jsonrpc: "2.0", method: "session.event", params: {
          sessionId: SESSION, seq: seq++, at: CLOCK, event: { type: "action.resolved", actionId: f.params?.actionId, by: "ada", resolution: "answered" },
        } });
      }
    });
  });
  await tab.route(`**/api/cockpit/lanes/${LANE}`, route => route.fulfill({ json: { id: LANE, title: "proofread", state: "warn", stateWord: "Waits for you", session, leadName: "Claude" } }));
  return control;
}

async function lane(tab: Page) {
  await tab.goto(web.url);
  await tab.getByRole("button", { name: /1 decision waits for you/ }).click();
  await tab.getByRole("link", { name: "Open the lane" }).click();
}

async function fill(tab: Page) {
  await tab.getByRole("radio", { name: "alpha.txt" }).check();
  await tab.getByRole("checkbox", { name: "Intro" }).check();
  await tab.getByRole("checkbox", { name: "Summary" }).check();
  await tab.getByRole("textbox", { name: NOTE }).fill("keep the sample short");
}

it("answers a single choice, several choices and free text in one submit", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask, "ok");
    await lane(tab);
    await expect.poll(() => tab.getByRole("radio", { name: "alpha.txt" }).count(), { timeout: 8_000 }).toBe(1);
    const submit = tab.getByRole("button", { name: "Submit" });
    expect(await submit.isDisabled()).toBe(true);
    await tab.getByRole("radio", { name: "alpha.txt" }).check();
    await tab.getByRole("checkbox", { name: "Intro" }).check();
    expect(await submit.isDisabled()).toBe(true);
    await tab.getByRole("checkbox", { name: "Summary" }).check();
    await tab.getByRole("textbox", { name: NOTE }).fill("   ");
    expect(await submit.isDisabled()).toBe(true);
    await tab.getByRole("textbox", { name: NOTE }).fill("keep the sample short");
    expect(await submit.isDisabled()).toBe(false);
    await submit.click();
    await expect.poll(() => control.answers).toEqual([{
      kind: "answers",
      answers: { [FILE]: "alpha.txt", [SECTIONS]: ["Intro", "Summary"], [NOTE]: "keep the sample short" },
    }]);
  } finally {
    await context.close();
  }
});

it("keeps the form when the answer is refused", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask, "refuse");
    await lane(tab);
    await expect.poll(() => tab.getByRole("radio", { name: "alpha.txt" }).count(), { timeout: 8_000 }).toBe(1);
    await fill(tab);
    await tab.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => tab.getByRole("alert").innerText(), { timeout: 8_000 }).toBe("That choice is not one of the options.");
    expect(await tab.getByRole("textbox", { name: NOTE }).inputValue()).toBe("keep the sample short");
    expect(await tab.getByRole("radio", { name: "alpha.txt" }).isChecked()).toBe(true);
    expect(control.answers).toHaveLength(1);
  } finally {
    await context.close();
  }
});

it("settles the lane and the board when the ask is answered somewhere else", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask, "ok");
    await lane(tab);
    await expect.poll(() => tab.getByText(FILE).count(), { timeout: 8_000 }).toBeGreaterThan(0);
    control.send({ jsonrpc: "2.0", method: "session.event", params: {
      sessionId: SESSION, seq: 3, at: CLOCK, event: { type: "action.resolved", actionId: ACTION, by: "ada", resolution: "answered" },
    } });
    control.feed({ t: "decisions", items: [], ledger: { configured: false, ok: true, at: null } });
    await expect.poll(() => tab.getByText("Answered by Ada.").count(), { timeout: 8_000 }).toBe(1);
    expect(await tab.getByRole("button", { name: "Submit" }).count()).toBe(0);
    expect(control.answers).toEqual([]);
    await tab.getByRole("button", { name: "Back to chats" }).click();
    expect(await tab.getByRole("button", { name: /decision waits for you/ }).count()).toBe(0);
    expect(await tab.getByRole("link", { name: "Open the lane" }).count()).toBe(0);
  } finally {
    await context.close();
  }
});

it("shows who answered when the submit races a resolution, and sends one answer", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, ask, "race");
    await lane(tab);
    await expect.poll(() => tab.getByRole("radio", { name: "alpha.txt" }).count(), { timeout: 8_000 }).toBe(1);
    await fill(tab);
    await tab.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => tab.getByText("Answered by Ada.").count(), { timeout: 8_000 }).toBe(1);
    expect(await tab.getByRole("button", { name: "Submit" }).count()).toBe(0);
    expect(control.answers).toHaveLength(1);
  } finally {
    await context.close();
  }
});

it("offers Allow for a cut permission only after the whole request is read", async () => {
  const context = await web.browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const tab = await context.newPage();
    const control = await open(tab, cut, "ok");
    await lane(tab);
    await expect.poll(async () => ({
      allow: await tab.getByRole("button", { name: "Allow" }).count(),
      whole: await tab.getByText(WHOLE).count(),
    }), { timeout: 8_000 }).toEqual({ allow: 1, whole: 1 });
    expect(control.reads).toEqual([{ sessionId: SESSION, actionId: CUT }]);
    await tab.getByRole("button", { name: "Allow" }).click();
    await expect.poll(() => control.answers).toEqual([{ kind: "allow", inputSha256: SHA }]);
  } finally {
    await context.close();
  }
});
