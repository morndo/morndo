import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, copyFileSync, readFileSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BriefView, CommandResult, DecisionQueueView, DecisionView, FeedEvent, SidebarView } from "@morndo/cockpit-api";
import { validate } from "@morndo/cockpit-api";
import { DecisionItemSchema } from "@morndo/protocol";
import { STEP_UP_CHOICES, type Message } from "@morndo/domain";
import { ApiError } from "../../web/src/lib/api.ts";
import { postAnswer } from "../../web/src/lib/catchup/answer.ts";
import { log } from "../src/adapters/log.ts";
import type { LedgerItem } from "../src/adapters/ledger.ts";
import { BriefService } from "../src/application/brief-service.ts";
import { EscalationService } from "../src/application/escalation-service.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import type { SessionAsk } from "../src/application/session-asks.ts";
import { signinAsk } from "../src/application/signin-asks.ts";
import { expectApiError, expectContract, openFeed, readCockpit, signedCookie, type OpenFeed } from "./helpers/cockpit.ts";
import { machineZone } from "./helpers/time-zone.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const NOW = Date.parse("2026-10-01T10:00:00Z");
const DUE = Date.parse("2026-10-01T14:00:00Z");
const MANAGER = "sample.session.2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const WORKER = "sample.session.4c5d6e7f-8a9b-4c0d-8e1f-2a3b4c5d6e7f";
const SCREEN = "q-sample-print-settings";
const CONTEXT = "The checkout preview is ready for one last look.";

const pricing: LedgerItem = {
  id: "ny-pricing", need: "decision", title: "Ship the pricing page today?", shortTitle: "Pricing page launch",
  summary: "Choose when to publish the new pricing page.", minutes: 3,
  options: [{ key: "ship", label: "Yes, ship it" }, { key: "wait", label: "Wait a day" }],
  link: null, details: null, ifNoAnswer: "Keep the draft unpublished.", recommendation: "wait", deadline: DUE,
  blocking: true, project: "Sample storefront", addedAt: NOW - 60_000, open: true, resolution: null, closedAt: null,
};
const colour: LedgerItem = {
  ...pricing, id: "ny-colour", title: "Which colour should the sample cover use?", shortTitle: null,
  options: [{ key: "blue", label: "Use blue" }, { key: "green", label: "Use green" }, { key: "grey", label: "Use grey" }],
  recommendation: null, deadline: DUE + 60_000, blocking: false,
};
const screenAsk: SessionAsk = {
  actionId: "sample-print-settings", kind: "question", title: "Choose print settings", toolName: "AskUserQuestion",
  description: null, reason: null, plan: null, input: {}, truncated: false, requestedAt: NOW,
  questions: [
    { question: "Which paper size?", header: "Paper", options: [{ label: "A4", description: null }], multiSelect: false },
    { question: "Which finish?", header: "Finish", options: [{ label: "Matte", description: null }], multiSelect: false },
  ],
};

let hub: InProcessHub | undefined;
const feeds: OpenFeed[] = [];
afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.ws.terminate();
  await hub?.close();
  hub = undefined;
});

async function start({ items = [pricing, colour], screen = false, signIn = false, prompt = screenAsk, at = NOW, seed, laterTimers, firstHistory, laneHistory = [], signInId = "signin-sample-claude-print" }: {
  laneHistory?: Message[]; signInId?: string;
  items?: LedgerItem[]; screen?: boolean; signIn?: boolean; prompt?: SessionAsk; at?: number; seed?: (dir: string) => void; firstHistory?: Message[]; laterTimers?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
} = {}) {
  let now = at;
  const history: Message[] = firstHistory ?? [{
    id: "sample-pricing-message", at: pricing.addedAt!, author: { kind: "agent", name: "manager" }, kind: "text",
    text: `${CONTEXT}\n\n[buttons ny-pricing] ship=Yes, ship it | wait=Wait a day`,
  }];
  const sent: { lane: string; text: string }[] = [];
  const workers = [{ id: MANAGER, name: "manager" }];
  if (screen || laneHistory.length) workers.push({ id: WORKER, name: "Sample print lane" });
  const started = hub = await startInProcessHub({
    ...(seed && { seed }), ...(laterTimers && { laterTimers }), now: () => now, officeName: "Sample Print Room",
    ...(signIn ? { signInAsks: {
      asks: () => [signinAsk({ id: signInId, target: { node: "sample", runtime: "claude", account: "print" },
        create: false, why: null, askedAt: NOW })],
      settled: () => [],
    } } : {}),
    ledger: () => ({ ok: true, items, at: now }),
    watch: {
      workers: () => workers, history: id => id === MANAGER ? history : laneHistory,
      openQuestions: () => [], screen: () => undefined,
    },
    send: async (lane, text) => { sent.push({ lane, text }); return { problem: null, typedAt: now }; },
  });
  started.escalations.bindSessions({ asks: id => screen && id === WORKER ? [prompt] : [], answerAsk: vi.fn() });
  started.escalations.poll();
  const owner = await signedCookie(started);
  const read = (path: string, cookie = owner) => readCockpit(started, `/api/cockpit/${path}`, cookie);
  const post = (body: unknown, key: string) => readCockpit(started, "/api/cockpit/actions", owner, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
  const ask = (id: string) => started.escalations.board().items.find(item => item.id === id);
  const queue = async () => {
    const got = await read("decisions");
    return expectContract<DecisionQueueView>("DecisionQueueView", got.status, got.body);
  };
  const quickLabels = async (id: string) => {
    const [got, decisions] = await Promise.all([read("brief"), queue()]);
    const brief = expectContract<BriefView>("BriefView", got.status, got.body);
    return [brief.decisions.find(row => row.id === id)?.approveLabel,
      decisions.items.find(row => row.id === id)?.approveLabel];
  };
  const idFor = async (title: string) => {
    const item = (await queue()).items.find(entry => entry.title === title);
    if (!item) expect.fail(`No queued decision titled ${title}`);
    expect(item.target).toEqual({ kind: "decision", id: item.id });
    return item.id;
  };
  const detail = async (id: string) => {
    const got = await read(`decisions/${id}`);
    return expectContract<DecisionView>("DecisionView", got.status, got.body);
  };
  return { started, owner, read, post, ask, queue, quickLabels, idFor, detail, sent, history, advance: (ms: number) => { now += ms; } };
}

function guideBrief() {
  const guide = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
  return guide.split("## An example")[1]!.split("```markdown\n")[1]!.split("\n```")[0]!;
}

function accepted(got: Awaited<ReturnType<typeof readCockpit>>): void {
  expect(expectContract<CommandResult>("CommandResult", got.status, got.body).ok).toBe(true);
}

function refused(got: Awaited<ReturnType<typeof readCockpit>>, detail: string): void {
  expect(got.status).toBeGreaterThanOrEqual(400);
  expect(got.status).toBeLessThan(500);
  expectApiError(got.status, got.body);
  expect(got.body).toMatchObject({ detail });
}

function changes(feed: OpenFeed): FeedEvent[] {
  return feed.messages.flatMap(raw => {
    const parsed = validate<FeedEvent>("FeedEvent", JSON.parse(raw));
    if (parsed.ok && (parsed.value.type === "decision.changed" || parsed.value.type === "brief.changed")) return [parsed.value];
    return [];
  });
}

describe("cockpit decisions from the escalation board", () => {
  it("projects useful option details as redacted one-line text", async () => {
    const assignment = ["SAMPLE", "TOKEN"].join("_") + "=" + "fixture-value";
    const prompt: SessionAsk = {
      ...screenAsk,
      questions: [{
        question: "Which label should the workshop use?", header: "Labels", multiSelect: false,
        options: [
          { label: "Trial", description: "Use one sheet.\n\t" + assignment },
          { label: "Keep", description: null },
          { label: "Replace", description: "  \n\t " },
        ],
      }],
    };
    const s = await start({ items: [], screen: true, prompt });
    const view = await s.detail(await s.idFor(prompt.questions[0]!.question));
    expect(view.options).toEqual([
      { key: "1", label: "Trial", recommended: true, detail: "Use one sheet. SAMPLE_TOKEN=[redacted]" },
      { key: "2", label: "Keep", recommended: false },
      { key: "3", label: "Replace", recommended: false },
    ]);
  });

  it("hides a key crossing the option detail cutoff", async () => {
    const prefix = "Sample ".repeat(55);
    const key = "sk-" + "x".repeat(36);
    const prompt: SessionAsk = {
      ...screenAsk,
      questions: [{
        question: "Which label should the workshop use?", header: "Labels", multiSelect: false,
        options: [{ label: "Trial", description: prefix + key }, { label: "Keep", description: null }],
      }],
    };
    const s = await start({ items: [], screen: true, prompt });
    const view = await s.detail(await s.idFor(prompt.questions[0]!.question));
    expect(view.options?.[0]?.detail).toBe(prefix + "[redacted]");
  });

  it("the queue lists every open ask for the owner and nothing for anyone else", async () => {
    const settled = { ...colour, id: "ny-old-cover", open: false, closedAt: NOW - 60_000, resolution: "Use blue" };
    const s = await start({ items: [pricing, colour, settled], screen: true });
    const { cookie: member } = await makeFixtureMember(s.started, "active");
    expect(s.ask(settled.id)?.status).toBe("settled");
    expect(s.ask(SCREEN)?.status).toBe("open");

    const privateQueue = await s.read("decisions", member);
    expect(expectContract<DecisionQueueView>("DecisionQueueView", privateQueue.status, privateQueue.body)).toEqual({ items: [], open: 0, total: 0 });
    const privateDecision = await s.read(`decisions/${await s.idFor(pricing.shortTitle!)}`, member);
    expect(privateDecision.status).toBe(404);
    expectApiError(404, privateDecision.body);

    const got = await s.read("decisions");
    const queue = expectContract<DecisionQueueView>("DecisionQueueView", got.status, got.body);
    expect(queue.items.map(item => [item.title, item.state])).toEqual(expect.arrayContaining([
      [colour.title, "open"], [pricing.shortTitle, "open"], [s.ask(SCREEN)?.title, "open"],
    ]));
    expect(queue.items).toHaveLength(3);
    expect(queue).toMatchObject({ open: 3, total: 3 });
  });

  it("a decision reads the ask: title, words, due time, lane and the recommended option as the approve label", async () => {
    const s = await start();
    expect(s.ask(pricing.id)).toMatchObject({ status: "open", context: CONTEXT, laneId: cockpitLaneId(MANAGER) });
    const id = await s.idFor(pricing.shortTitle!);
    const decision = await s.detail(id);
    expect(decision).toMatchObject({
      id, title: pricing.shortTitle, context: CONTEXT, cardContext: pricing.summary,
      ifNoAnswer: pricing.ifNoAnswer, minutes: pricing.minutes, laneId: cockpitLaneId(MANAGER),
      approveLabel: "Wait a day", canDecide: true, state: "open",
    });
    expect(Date.parse(decision.dueAt)).toBe(DUE);
    expect(await s.quickLabels(id)).toEqual(["Wait a day", "Wait a day"]);
    const fallback = await s.idFor(colour.title);
    expect(await s.detail(fallback)).toMatchObject({
      id: fallback, title: colour.title, approveLabel: "Use blue",
    });
  });

  async function openBrief(contractorTime: string, extra = "") {
    const s = await start({ items: [], firstHistory: [] });
    const text = guideBrief().replace(/\$[\d,]+/g, "two credits").replace("contractor time", contractorTime) + extra;
    const result = s.started.briefs.file({ kind: "markdown", text },
      { kind: "manager", name: "manager", token: "sample-manager" }, false);
    expect(result.ok).toBe("filed");
    s.started.escalations.poll();
    return { s, decision: await s.detail(await s.idFor("Support inbox triage")) };
  }

  it.each([
    ["no spend", "contractor time", "", "Extend the triage script"],
    ["money", "contractor time ($42)", "", ""],
    ["an example", "contractor time", "\n## Examples\nExample: Sample ticket\n```\nRoute to support.\n```", ""],
  ])("offers inline approval only for a quick answer on a brief with %s", async (_, amount, extra, label) => {
    const { s, decision } = await openBrief(amount, extra);
    expect(decision.options).toEqual([
      { key: "b", label: "Extend the triage script", recommended: true },
      { key: "a", label: "Keep manual triage", recommended: false },
      { key: "c", label: "Buy a hosted add-on", recommended: false },
    ]);
    expect(decision.approveLabel).toBe(label);
    expect(await s.quickLabels(decision.id)).toEqual([label, label]);
  });

  it("accepts approval after opening a brief with money", async () => {
    const { s, decision } = await openBrief("contractor time ($42)");
    accepted(await s.post({ type: "decision.approve", decisionId: decision.id }, "sample-approve-quote"));
  });

  it.each(["title", "summary", "details", "shortTitle"] as const)("requires reading a plain ask with money in its %s", async field => {
    const item = { ...pricing, [field]: "The sample quote is $42." };
    const s = await start({ items: [item], firstHistory: [] });
    const decision = await s.detail(await s.idFor(item.shortTitle!));
    expect(decision.approveLabel).toBe("");
  });

  it("requires reading a button message with a price below its headline", async () => {
    const s = await start({ items: [], firstHistory: [{
      id: "sample-quote-message", at: NOW - 60_000, author: { kind: "agent", name: "manager" }, kind: "text",
      text: "Send the sample?\nThe quote is $42.\n\n[buttons sample-quote] send=Send | wait=Wait",
    }] });
    const decision = await s.detail(await s.idFor("Send the sample?"));
    expect(decision.context).toContain("$42");
    expect(decision.approveLabel).toBe("");
  });

  it("approve answers with the recommended option", async () => {
    const s = await start();
    expect(s.ask(pricing.id)).toMatchObject({ status: "open", recommendation: "wait", options: pricing.options.map(option => ({ ...option, detail: null })) });
    const command = { type: "decision.approve", decisionId: await s.idFor(pricing.shortTitle!) };
    accepted(await s.post(command, "sample-approve"));
    accepted(await s.post(command, "sample-approve"));
    expect(s.sent).toEqual([{ lane: MANAGER, text: "[tap ny-pricing] wait (Wait a day)" }]);
    expect(s.ask(pricing.id)).toMatchObject({ status: "answered", decision: { choice: { kind: "option", key: "wait" } } });
  });

  it("change answers with the owner's words", async () => {
    const s = await start();
    const words = "Ship it after the counters are checked.";
    const command = { type: "decision.change", decisionId: await s.idFor(pricing.shortTitle!), text: words };
    s.advance(STEP_UP_CHOICES["1h"]);
    const stale = await s.post(command, "sample-change-stale");
    expect(stale.status).toBe(403);
    expectApiError(403, stale.body);
    expect(stale.body).toMatchObject({ code: "step_up_required" });
    expect(s.sent).toEqual([]);
    s.advance(-STEP_UP_CHOICES["1h"]);

    accepted(await s.post(command, "sample-change"));
    expect(s.sent).toEqual([{ lane: MANAGER, text: `About ny-pricing: ${words}` }]);
    expect(s.ask(pricing.id)).toMatchObject({ status: "answered", decision: { choice: { kind: "words" } } });
  });

  it("decline is refused with words regardless of how many options the ask has", async () => {
    const s = await start();
    for (const [title, key] of [[pricing.shortTitle!, "sample-decline-two"], [colour.title, "sample-decline-three"]] as const) {
      const got = await s.post({ type: "decision.decline", decisionId: await s.idFor(title) }, key);
      refused(got, "Answer it with Approve or in your own words.");
    }
    expect(s.sent).toEqual([]);
    expect(s.ask(pricing.id)).toMatchObject({ status: "open", decision: null });
    expect(s.ask(colour.id)).toMatchObject({ status: "open", decision: null });
  });

  it("carries a permission command literally even when its words look like markdown", async () => {
    const command = "rm -rf **/build/** ./__pycache__\n`echo dry` \\*\n# Check the path";
    const prompt: SessionAsk = { ...screenAsk, kind: "permission", title: "Bash", toolName: "Bash",
      input: { command }, questions: [] };
    const s = await start({ screen: true, prompt });
    const id = await s.idFor(s.ask(SCREEN)!.title);
    expect(await s.detail(id)).toMatchObject({ contextKind: "screen", context: command, sections: [] });
  });

  it("an ask answered on its own screen cannot be decided here and names its lane", async () => {
    const s = await start({ screen: true });
    expect(s.ask(SCREEN)).toMatchObject({ status: "open", answerBy: "screen", laneId: cockpitLaneId(WORKER) });
    const id = await s.idFor(s.ask(SCREEN)!.title);
    expect(await s.detail(id)).toMatchObject({
      id, state: "open", canDecide: false, laneId: cockpitLaneId(WORKER),
    });
    const listed = await s.read("decisions");
    expect(expectContract<DecisionQueueView>("DecisionQueueView", listed.status, listed.body).items).toContainEqual(
      expect.objectContaining({ id, canDecide: false }),
    );
  });

  it("the brief shows the same open decisions and their count", async () => {
    const nonBlocking = { ...pricing, id: "ny-format", shortTitle: "Invoice format", blocking: false, addedAt: NOW - 120_000 };
    const older = { ...pricing, id: "ny-copy", shortTitle: "Help text", addedAt: NOW - 120_000 };
    const s = await start({ items: [pricing, nonBlocking, colour, older] });
    const listed = await s.read("decisions");
    const got = await s.read("brief");
    const queue = expectContract<DecisionQueueView>("DecisionQueueView", listed.status, listed.body);
    const brief = expectContract<BriefView>("BriefView", got.status, got.body);
    expect(brief.decisions.map(item => item.title)).toEqual([older.shortTitle, pricing.shortTitle, nonBlocking.shortTitle, colour.title]);
    expect(brief.lede).toBe("4 questions wait for you.");
    const card = (item: { id: string; title: string; state: string; canDecide: boolean }) =>
      ({ id: item.id, title: item.title, state: item.state, canDecide: item.canDecide });
    expect(brief.decisions.map(card)).toEqual(queue.items.map(card));
    expect(brief.openCount).toBe(4);
    expect(brief.openCount).toBe(queue.open);
  });

  it("a change on the board sends decision.changed to the owner", async () => {
    const s = await start();
    const { cookie: member } = await makeFixtureMember(s.started, "active");
    const ownerFeed = await openFeed(s.started, "/api/cockpit/feed?after=999999", s.owner);
    feeds.push(ownerFeed);
    const memberFeed = await openFeed(s.started, "/api/cockpit/feed?after=999999", member);
    feeds.push(memberFeed);
    await expect.poll(() => [ownerFeed.messages.length, memberFeed.messages.length]).toEqual([1, 1]);

    s.history.push({
      id: "sample-invitation-message", at: NOW, author: { kind: "agent", name: "manager" }, kind: "text",
      text: "Send the sample invitations?\n\n[buttons sample-invitations] send=Send them | wait=Wait a day",
    });
    s.started.escalations.poll();
    expect(s.ask("sample-invitations")?.status).toBe("open");
    const id = await s.idFor("Send the sample invitations?");

    await expect.poll(() => changes(ownerFeed), { timeout: 1_000 }).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "decision.changed", decisionId: id, state: "open" }),
      expect.objectContaining({ type: "brief.changed" }),
    ]));
    // The pong follows any pending frames already sent to the member on this socket.
    const pong = once(memberFeed.ws, "pong", { signal: AbortSignal.timeout(1_000) });
    memberFeed.ws.ping("sample-feed-barrier");
    await pong;
    expect(changes(memberFeed)).toEqual([]);
    expect(ownerFeed.invalid).toEqual([]);
    expect(memberFeed.invalid).toEqual([]);
  });

  it("undo with no answer given is refused with words", async () => {
    const s = await start();
    const got = await s.post({ type: "decision.undo", decisionId: await s.idFor(pricing.shortTitle!) }, "sample-undo");
    refused(got, "There is no answer to take back.");
    expect(s.ask(pricing.id)).toMatchObject({ status: "open", decision: null });
    expect(s.sent).toEqual([]);
  });

  it.each(["decision.approve", "decision.change", "decision.decline"])("%s refuses the version the owner saw after a restatement", async type => {
    const items = [pricing];
    const s = await start({ items });
    const old = await s.detail(await s.idFor(pricing.shortTitle!));
    expect(old.approveLabel).toBe("Wait a day");
    items[0] = { ...pricing, recommendation: "ship" };
    s.started.escalations.poll();
    const newId = await s.idFor(pricing.shortTitle!);
    const got = await s.post({ type, decisionId: old.id, ...(type === "decision.change" ? { text: "Send it next week." } : {}) }, "stale-answer");
    expect(got.status).toBe(409);
    expectApiError(409, got.body);
    expect(got.body).toMatchObject({ code: "conflict", detail: "That question changed. Read it again." });
    expect(s.sent).toEqual([]);
    expect(newId).not.toBe(old.id);
    expect((await s.detail(newId)).approveLabel).toBe("Yes, ship it");
  });

  it("refuses an answer when the escalation service is the first to see the restatement", async () => {
    const items = [pricing];
    const s = await start({ items });
    const id = await s.idFor(pricing.shortTitle!);
    items[0] = { ...pricing, recommendation: "ship" };

    const got = await s.post({ type: "decision.approve", decisionId: id }, "restated-before-answer");
    expect(got.status).toBe(409);
    expectApiError(409, got.body);
    expect(got.body).toMatchObject({ detail: "That question changed. Read it again." });
    expect(s.sent).toEqual([]);
    const missingVersion = await s.post({ type: "decision.approve", decisionId: pricing.id }, "answer-without-version");
    expect(missingVersion.status).toBe(404);
    expectApiError(404, missingVersion.body);
    expect(s.sent).toEqual([]);
  });

  it("excludes sign-in asks from Decide and the brief", async () => {
    const s = await start({ items: [pricing], signIn: true });
    const signInId = "signin-sample-claude-print";
    const signIn = s.ask(signInId);
    expect(signIn?.status).toBe("open");
    expect((await s.queue()).items.map(item => item.title)).toEqual([pricing.shortTitle]);
    for (const id of [signInId, `${signInId}--${signIn?.version}`]) {
      const got = await s.read(`decisions/${id}`);
      expect(got.status).toBe(404);
      expectApiError(404, got.body);
    }
    const brief = await s.read("brief");
    expect(expectContract<BriefView>("BriefView", brief.status, brief.body)).toMatchObject({
      openCount: 1, lede: "1 question waits for you.", decisions: [{ title: pricing.shortTitle }],
    });
  });

  it("shows the sent option on the same detail page for one day", async () => {
    const s = await start();
    const id = await s.idFor(pricing.shortTitle!);
    accepted(await s.post({ type: "decision.approve", decisionId: id }, "send-then-read"));
    expect(await s.detail(id)).toMatchObject({ id, state: "answered", canDecide: false, doneNote: "Sent: Wait a day" });
    expect((await s.queue()).items.map(item => item.id)).not.toContain(id);
    s.advance(24 * 60 * 60 * 1000 - 1);
    expect((await s.detail(id)).doneNote).toBe("Sent: Wait a day");
    s.advance(1);
    const gone = await s.read(`decisions/${id}`);
    expect(gone.status).toBe(404);
    expectApiError(404, gone.body);
  });

  it("preserves the answer to an older version when the asker asks again", async () => {
    const s = await start();
    const id = await s.idFor(pricing.shortTitle!);
    accepted(await s.post({ type: "decision.approve", decisionId: id }, "answer-first-version"));
    s.advance(1_000);
    s.history.push({
      id: "sample-pricing-follow-up", at: NOW + 1_000, author: { kind: "agent", name: "manager" }, kind: "text",
      text: "The preview has changed.\n\n[buttons ny-pricing] ship=Publish the preview | wait=Leave the preview private",
    });
    s.started.escalations.poll();

    const next = await s.detail(await s.idFor(pricing.shortTitle!));
    expect(next).toMatchObject({ state: "open", approveLabel: "Leave the preview private" });
    expect(next.id).not.toBe(id);
    expect(await s.detail(id)).toMatchObject({ state: "answered", doneNote: "Sent: Wait a day", context: CONTEXT });
  });

  it("shows the open-decision badge only to the owner", async () => {
    const s = await start();
    const { cookie: member } = await makeFixtureMember(s.started, "active");
    const badge = async (cookie: string) => {
      const response = await s.read("sidebar", cookie);
      const view = expectContract<SidebarView>("SidebarView", response.status, response.body);
      return view.pins.find(pin => pin.id === "t-decide");
    };
    expect(await badge(s.owner)).toMatchObject({ badge: true, badgeCount: 2 });
    expect(await badge(member)).toMatchObject({ badge: false, badgeCount: 0 });
    const id = await s.idFor(pricing.shortTitle!);
    accepted(await s.post({ type: "decision.approve", decisionId: id }, "answer-before-badge-read"));
    expect(await badge(s.owner)).toMatchObject({ badge: true, badgeCount: 1 });
    expect(await badge(member)).toMatchObject({ badge: false, badgeCount: 0 });
  });
});

describe("every option is an answer, and an answer can be taken back", () => {
  it("a decision carries every option, the recommended one first and marked", async () => {
    const { idFor, detail } = await start();
    const view = await detail(await idFor("Pricing page launch"));
    expect(view.options).toEqual([
      { key: "wait", label: "Wait a day", recommended: true },
      { key: "ship", label: "Yes, ship it", recommended: false },
    ]);
    expect(view.canUndo).toBe(false);
  });

  it("choosing an option that is not the recommended one sends that option", async () => {
    const { idFor, post, ask, sent, detail } = await start();
    const id = await idFor("Pricing page launch");
    accepted(await post({ type: "decision.choose", decisionId: id, option: "ship" }, "sample-choose-ship"));
    expect(sent).toEqual([{ lane: MANAGER, text: "[tap ny-pricing] ship (Yes, ship it)" }]);
    expect(ask("ny-pricing")?.decision?.choice).toEqual({ kind: "option", key: "ship", label: "Yes, ship it" });
    const view = await detail(id);
    expect(view).toMatchObject({ state: "answered", canUndo: true });
  });

  it("an option the ask does not have is refused and nothing is sent", async () => {
    const { idFor, post, ask, sent } = await start();
    const id = await idFor("Pricing page launch");
    refused(await post({ type: "decision.choose", decisionId: id, option: "later" }, "sample-choose-unknown"),
      "This question has no such option. Read it again.");
    expect(sent).toEqual([]);
    expect(ask("ny-pricing")?.status).toBe("open");
  });

  it("an answer taken back opens the question again, tells the asker, and the same option can be sent again", async () => {
    const { started, idFor, post, ask, sent, history, advance } = await start();
    const id = await idFor("Pricing page launch");
    accepted(await post({ type: "decision.choose", decisionId: id, option: "ship" }, "sample-first"));
    // The asker's window shows the hub's own tap line. It must not answer the question again after the take-back.
    history.push({ id: "sample-tap-echo", at: NOW + 1000, author: { kind: "principal" }, kind: "text",
      text: "[tap ny-pricing] ship (Yes, ship it)" } as Message);
    advance(5000);
    started.escalations.poll();
    accepted(await post({ type: "decision.undo", decisionId: id }, "sample-undo"));
    expect(sent.at(-1)).toEqual({ lane: MANAGER,
      text: "[untap ny-pricing] The answer \"ship (Yes, ship it)\" is taken back. Do not act on it; the question is open again. If you already acted on it, say so now." });
    started.escalations.poll();
    expect(ask("ny-pricing")).toMatchObject({ status: "open", decision: null });
    const again = await idFor("Pricing page launch");
    accepted(await post({ type: "decision.choose", decisionId: again, option: "ship" }, "sample-second"));
    expect(sent.filter(line => line.text === "[tap ny-pricing] ship (Yes, ship it)")).toHaveLength(2);
    expect(ask("ny-pricing")?.decision?.choice).toEqual({ kind: "option", key: "ship", label: "Yes, ship it" });
  });

  it("an answer cannot be taken back once the asker has acted on it", async () => {
    const items = [{ ...pricing }, colour];
    const { started, idFor, post, sent, detail, advance } = await start({ items });
    const id = await idFor("Pricing page launch");
    accepted(await post({ type: "decision.choose", decisionId: id, option: "ship" }, "sample-choose"));
    items[0] = { ...pricing, open: false, resolution: "Shipped", closedAt: NOW + 1000 };
    advance(2000);
    started.escalations.poll();
    refused(await post({ type: "decision.undo", decisionId: id }, "sample-late-undo"),
      "The asker has already acted on this answer, so it can't be taken back.");
    expect(sent).toHaveLength(1);
    expect((await detail(id)).canUndo).toBe(false);
  });
});

const HOUR = 60 * 60_000;
const task: LedgerItem = {
  ...colour, id: "ny-print", need: "time", title: "Call the sample print shop", options: [], deadline: null,
  ifNoAnswer: "The print slot goes to the next customer.",
};

it.each([
  ["Print", "Wait"],
  ["Print for $42", ""],
])("checks the other task option %s before offering the first", async (second, expected) => {
  const item = { ...task, options: [{ key: "wait", label: "Wait" }, { key: "print", label: second }] };
  const s = await start({ items: [item], firstHistory: [] });
  const detail = await s.detail(await s.idFor(task.title));
  expect(detail.options).toHaveLength(2);
  expect(detail.approveLabel).toBe(expected);
  expect(await s.quickLabels(detail.id)).toEqual([expected, expected]);
});

it("keeps Done on an owner task with money in the instructions", async () => {
  const s = await start({ items: [{ ...task, details: "Bring the $42 receipt." }], firstHistory: [] });
  const id = await s.idFor(task.title);
  expect((await s.detail(id)).doneLabel).toBe("Done");
  expect(await s.quickLabels(id)).toEqual(["Done", "Done"]);
});

const later = (decisionId: string, choice: unknown = { kind: "hour" }) => ({ type: "decision.later", decisionId, choice });
const bringBack = (decisionId: string) => ({ type: "decision.bringBack", decisionId });

describe("shared Later", () => {
  for (const restart of [false, true]) {
    it(`returns by the clock alone on two feeds, queue, brief and badge (${restart ? "after restart" : "same hub"})`, async () => {
      let onClock: (() => void) | undefined;
      let delay: number | undefined;
      const laterTimers = {
        setTimeout: ((callback: () => void, ms: number) => {
          onClock = callback;
          delay = ms;
          return { unref() {} };
        }) as typeof setTimeout,
        clearTimeout: () => { onClock = undefined; },
      };
      const items = [{ ...colour }, { ...task }];
      let s = await start({ items, laterTimers });
      const id = await s.idFor(colour.title);
      accepted(await s.post(later(id), "sample-later"));
      if (restart) {
        const saved = mkdtempSync(join(tmpdir(), "sample-later-"));
        try {
          await s.started.store.db.backup(join(saved, "morndo.db"));
          await s.started.close();
          hub = undefined;
          const partial = [items[1]!];
          s = await start({ items: partial, laterTimers, at: NOW + HOUR - 1, seed: dir => {
            const path = join(dir, "morndo.db");
            copyFileSync(join(saved, "morndo.db"), path);
            // The harness issues the same fake credential IDs on every launch.
            const db = new Database(path);
            try { db.exec("UPDATE endpoints SET credential_id = 'old-' || credential_id"); }
            finally { db.close(); }
          } });
          // A different source can report first after a restart. It says nothing about the missing ask.
          partial.push(items[0]!);
          s.started.escalations.poll();
        } finally { rmSync(saved, { recursive: true, force: true }); }
      }
      const second = await signedCookie(s.started);
      const readers = await Promise.all([s.owner, second].map(cookie => openFeed(s.started, "/api/cockpit/feed?after=999999", cookie)));
      feeds.push(...readers);
      expect(await s.queue()).toMatchObject({ open: 1, total: 2, items: [
        { need: "task", title: task.title, doneLabel: "Done" },
        { id, need: "decision", laterUntil: new Date(NOW + HOUR).toISOString() },
      ] });
      expect((await s.read("brief")).body).toMatchObject({ openCount: 1, minutes: task.minutes, decisions: [{ need: "task" }] });
      const badge = async () => {
        const got = await s.read("sidebar");
        const sidebar = expectContract<SidebarView>("SidebarView", got.status, got.body);
        return sidebar.pins.find(pin => pin.id === "t-decide")?.badgeCount;
      };
      expect(await badge()).toBe(1);
      const elapsed = restart ? 1 : HOUR;
      expect(delay).toBe(elapsed);
      s.advance(elapsed);
      expect(onClock).toBeDefined();
      onClock?.();
      await vi.waitFor(() => {
        for (const feed of readers) expect(changes(feed).map(event => event.type)).toEqual(["decision.changed", "brief.changed"]);
      });
      expect(await s.queue()).toMatchObject({ open: 2, items: [{ id, laterUntil: null }, { title: task.title }] });
      expect((await s.read("brief")).body).toMatchObject({ openCount: 2, minutes: colour.minutes! + task.minutes! });
      expect(await badge()).toBe(2);
      expect(s.ask(colour.id)).toMatchObject({ status: "open", deadline: colour.deadline, decision: null });
      expect(s.sent).toEqual([]);
      expect(s.started.store.db.prepare("SELECT count(*) AS n FROM decision_later").get()).toEqual({ n: 0 });
    });
  }

  it.each(["ledger", "ref", "missing"] as const)("keeps Later across a partial first poll (%s)", async mode => {
    let wake: (() => void) | undefined;
    const laterTimers = {
      setTimeout: ((callback: () => void) => { wake = callback; return { unref() {} }; }) as typeof setTimeout,
      clearTimeout: () => { wake = undefined; },
    };
    const first = await start({ firstHistory: [{
      id: "sample-late-buttons", at: NOW - 30_000, author: { kind: "agent", name: "manager" }, kind: "text",
      text: `${CONTEXT}\n\n[buttons ny-pricing] ship=Yes, ship it | wait=Wait a day`,
    }] });
    if (mode === "ref") {
      const result = first.started.briefs.file({ kind: "markdown", text: guideBrief().replace("project: support", "project: support\nref: ny-pricing") },
        { kind: "manager", name: "manager", token: "sample-manager" }, false);
      expect(result.ok).toBe("filed");
    }
    const titled = mode === "ref" ? "Support inbox triage" : pricing.shortTitle!;
    const id = await first.idFor(titled);
    accepted(await first.post(later(id), "sample-restart-later"));
    const saved = mkdtempSync(join(tmpdir(), "sample-partial-later-"));
    try {
      await first.started.store.db.backup(join(saved, "morndo.db"));
      await first.started.close();
      hub = undefined;
      const after = await start({ firstHistory: [], at: NOW + HOUR - 1, laterTimers, seed: dir => {
        const path = join(dir, "morndo.db");
        copyFileSync(join(saved, "morndo.db"), path);
        const db = new Database(path);
        try { db.exec("UPDATE endpoints SET credential_id = 'old-' || credential_id"); }
        finally { db.close(); }
      } });
      const restarted = await after.idFor(titled);
      if (mode === "ref") expect(restarted).toBe(id);
      else expect(restarted).not.toBe(id);
      expect(after.started.store.db.prepare("SELECT count(*) AS n FROM decision_later").get()).toEqual({ n: 1 });
      if (mode !== "missing") {
        after.history.push(...first.history);
        after.started.escalations.poll();
        expect((await after.detail(id)).laterUntil).toBe(new Date(NOW + HOUR).toISOString());
      }
      const feed = await openFeed(after.started, "/api/cockpit/feed?after=999999", after.owner);
      feeds.push(feed);
      after.advance(1);
      expect(wake).toBeDefined();
      wake?.();
      expect(after.started.store.db.prepare("SELECT count(*) AS n FROM decision_later").get()).toEqual({ n: 0 });
      if (mode === "missing") {
        // An event published by the timer would arrive before this visible change.
        after.history.push(...first.history);
        after.started.escalations.poll();
        await vi.waitFor(() => expect(changes(feed).some(event => event.type === "brief.changed")).toBe(true));
        expect(changes(feed).filter(event => event.type === "brief.changed")).toHaveLength(1);
      } else {
        await vi.waitFor(() => expect(changes(feed).map(event => event.type)).toEqual(["decision.changed", "brief.changed"]));
      }
    } finally { rmSync(saved, { recursive: true, force: true }); }
  });

  it("keeps a board wait open while its ledger card is put off", async () => {
    const card = { ...pricing, id: "ny-530" };
    const s = await start({ items: [card] });
    const id = await s.idFor(card.shortTitle!);
    const manager = { kind: "manager" as const, name: "sample-manager", token: "sample-agent" };
    const made = s.started.board.create({ title: "Print mock covers", assignee: "sample-worker" }, manager);
    expect(made.ok).toBe(true);
    expect(s.started.board.act("T-1", {
      action: "move", to: "blocked", reason: "Wait for the owner", waits: [card.id],
    }, manager).ok).toBe(true);
    accepted(await s.post(later(id), "sample-board-wait"));
    await s.started.waits.tick();
    expect(s.started.waits.readings("T-1")).toEqual([{ state: "open", label: "ny-530 still open" }]);
    expect(s.started.store.task("T-1")?.status).toBe("blocked");
  });

  it("replays the key, replaces with a fresh key, and brings it back", async () => {
    const s = await start();
    const id = await s.idFor(pricing.shortTitle!);
    const first = await s.post(later(id), "sample-later");
    accepted(first);
    s.advance(60_000);
    expect((await s.post(later(id), "sample-later")).body).toEqual(first.body);
    expect((await s.detail(id))).toMatchObject({ laterUntil: new Date(NOW + HOUR).toISOString() });
    accepted(await s.post(later(id), "sample-replace"));
    expect((await s.detail(id))).toMatchObject({ laterUntil: new Date(NOW + HOUR + 60_000).toISOString() });
    accepted(await s.post(bringBack(id), "sample-back"));
    expect((await s.detail(id))).toMatchObject({ laterUntil: null });
    expect(s.sent).toEqual([]);
  });

  it("refuses a teammate without showing the row or publishing its events", async () => {
    const s = await start();
    const id = await s.idFor(pricing.shortTitle!);
    const { cookie } = await makeFixtureMember(s.started, "active");
    const got = await s.read("actions", cookie);
    expect(got.status).toBe(405);
    const attempted = await readCockpit(s.started, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "sample-member" },
      body: JSON.stringify(later(id)),
    });
    expect(attempted.status).toBe(404);
    accepted(await s.post(later(id), "sample-owner"));
    expect((await s.read("decisions", cookie)).body).toEqual({ items: [], open: 0, total: 0 });
    expect((await s.read(`decisions/${id}`, cookie)).status).toBe(404);
  });

  for (const exit of ["restated", "answered", "settled", "expired"] as const) {
    it(`deletes Later when the ask is ${exit}`, async () => {
      const row = { ...pricing };
      const s = await start({ items: [row] });
      const id = await s.idFor(row.shortTitle!);
      accepted(await s.post(later(id), "sample-later"));
      if (exit === "restated") {
        row.summary = "Review the next sample.";
        s.started.escalations.poll();
        refused(await s.post(later(id), "sample-old"), "That question changed. Read it again.");
        expect(await s.queue()).toMatchObject({ open: 1, items: [{ laterUntil: null }] });
      } else if (exit === "answered") {
        accepted(await s.post({ type: "decision.change", decisionId: id, text: "Keep it in draft." }, "sample-answer"));
        expect(s.sent).toHaveLength(1);
      } else if (exit === "settled") {
        row.open = false;
        row.closedAt = NOW;
        s.started.escalations.poll();
      } else {
        // An age-tracked prompt has no due date, but its own 24-hour expiry still applies.
        await s.started.close();
        hub = undefined;
        const age = await start({ items: [], at: NOW });
        age.history.push({ id: "sample-ask", at: NOW - 24 * HOUR + 10 * 60_000, author: { kind: "agent", name: "manager" },
          kind: "text", text: "Send the sample?\n\n[buttons sample-send] yes=Send | no=Hold" });
        age.started.escalations.poll();
        const ageId = await age.idFor("Send the sample?");
        accepted(await age.post(later(ageId), "sample-age"));
        age.advance(10 * 60_000);
        age.started.escalations.poll();
        expect(age.ask("sample-send")?.status).toBe("expired");
        expect(age.started.store.db.prepare("SELECT count(*) AS n FROM decision_later").get()).toEqual({ n: 0 });
        expect(age.sent).toEqual([]);
        return;
      }
      expect(s.started.store.db.prepare("SELECT count(*) AS n FROM decision_later").get()).toEqual({ n: 0 });
    });
  }

  it("offers and saves tomorrow morning in the machine zone when no zone is set", async () => {
    const machine = machineZone("Asia/Tokyo");
    try {
      const s = await start({ items: [task, pricing] });
      const id = await s.idFor(task.title);
      expect((await s.detail(await s.idFor(pricing.shortTitle!))).contextLine).toContain("23:00");
      const morning = "2026-10-02T00:00:00.000Z";
      expect((await s.detail(id)).laterChoices).toContainEqual(expect.objectContaining({ choice: { kind: "morning" }, until: morning }));
      accepted(await s.post(later(id, { kind: "morning" }), "sample-morning"));
      expect(await s.detail(id)).toMatchObject({ laterUntil: morning });
    } finally { machine.mockRestore(); }
  });

  it.each([
    ["2026-10-01T15:50:00Z", "2026-10-01T16:00:00.000Z", "2026-10-02T07:00:00.000Z"],
    ["2026-10-01T16:10:00Z", null, "2026-10-02T07:00:00.000Z"],
    ["2026-10-01T21:30:00Z", null, "2026-10-02T07:00:00.000Z"],
    ["2026-03-28T22:30:00Z", null, "2026-03-29T07:00:00.000Z"],
    ["2026-10-24T21:30:00Z", null, "2026-10-25T08:00:00.000Z"],
    ["2026-03-29T00:50:00Z", "2026-03-29T16:00:00.000Z", "2026-03-30T07:00:00.000Z"],
    ["2026-10-25T00:50:00Z", "2026-10-25T17:00:00.000Z", "2026-10-26T08:00:00.000Z"],
  ])("offers local choices and date bounds at %s", async (at, evening, morning) => {
    const s = await start({ at: Date.parse(at), items: [{ ...task, addedAt: Date.parse(at) }] });
    s.started.store.saveSetting("time_zone", "Europe/Berlin");
    const id = await s.idFor(task.title);
    const detail = await s.detail(id) as { laterChoices?: { choice: { kind: string }; until: string }[]; laterDates?: { first: string; last: string } | null };
    expect(detail.laterChoices?.find(option => option.choice.kind === "hour")?.until).toBe(new Date(Date.parse(at) + HOUR).toISOString());
    expect(detail.laterChoices?.find(option => option.choice.kind === "evening")?.until ?? null).toBe(evening);
    expect(detail.laterChoices?.find(option => option.choice.kind === "morning")?.until).toBe(morning);
    expect(detail.laterDates?.first).toBe(morning.slice(0, 10));
    const first = Date.parse(morning.slice(0, 10));
    expect(detail.laterDates?.last).toBe(new Date(first + 89 * 24 * HOUR).toISOString().slice(0, 10));
    expect((await s.post(later(id, { kind: "date", date: new Date(first - 24 * HOUR).toISOString().slice(0, 10) }), "sample-past")).status).toBe(409);
    accepted(await s.post(later(id, { kind: "date", date: morning.slice(0, 10) }), "sample-date"));
    expect(await s.detail(id)).toMatchObject({ laterUntil: morning });
  });

  it("offers a cut instant once and names it for the deadline", async () => {
    const s = await start({ items: [{ ...task, deadline: NOW + 35 * 60_000, minutes: 25 }] });
    const id = await s.idFor(task.title);
    expect(await s.detail(id)).toMatchObject({
      laterChoices: [{ choice: { kind: "hour" }, label: "Before it is due", until: "2026-10-01T10:10:00.000Z" }],
      laterDates: null,
    });
    expect((await s.post(later(id, { kind: "date", date: "2026-10-02" }), "sample-outside-cut")).status).toBe(409);
  });

  it.each([
    ["2026-10-25T08:15:00Z", "2026-10-25"],
    ["2026-10-25T08:14:00Z", "2026-10-24"],
  ])("ends the date picker at the last available local 09:00 for %s", async (due, last) => {
    const at = Date.parse("2026-10-23T09:00:00Z");
    const s = await start({ at, items: [{ ...task, addedAt: at, deadline: Date.parse(due) }] });
    s.started.store.saveSetting("time_zone", "Europe/Berlin");
    const id = await s.idFor(task.title);
    expect(await s.detail(id)).toMatchObject({ laterDates: { first: "2026-10-24", last } });
    accepted(await s.post(later(id, { kind: "date", date: last }), "sample-last-date"));
    expect(await s.detail(id)).toMatchObject({
      laterUntil: last === "2026-10-25" ? "2026-10-25T08:00:00.000Z" : "2026-10-24T07:00:00.000Z",
    });
    expect((await s.post(later(id, { kind: "date", date: "2026-10-26" }), "sample-next-date")).status).toBe(409);
  });

  it("keeps the first name when the uncut hour and the cutoff coincide", async () => {
    const s = await start({ items: [{ ...task, deadline: NOW + HOUR + 15 * 60_000 }] });
    const id = await s.idFor(task.title);
    expect(await s.detail(id)).toMatchObject({
      laterChoices: [{ choice: { kind: "hour" }, label: "In an hour", until: "2026-10-01T11:00:00.000Z" }],
      laterDates: null,
    });
  });

  it("keeps a task's tap options without offering its completion word", async () => {
    const withOptions = { ...task, doneLabel: "I called", options: [{ key: "small", label: "Small" }, { key: "large", label: "Large" }] };
    const s = await start({ items: [withOptions] });
    const id = await s.idFor(task.title);
    expect(await s.detail(id)).toMatchObject({
      need: "task", doneLabel: null, options: [{ key: "small" }, { key: "large" }],
    });
    expect(await s.queue()).toMatchObject({ items: [{ id, doneLabel: null }] });
    expect((await s.read("brief")).body).toMatchObject({ decisions: [{ id, doneLabel: null }] });
    accepted(await s.post({ type: "decision.choose", decisionId: id, option: "large" }, "sample-task-option"));
    expect(s.sent).toEqual([{ lane: MANAGER, text: "[tap ny-print] large (Large)" }]);
  });

  it("cuts at due minus the estimate and refuses inside the five-minute minimum", async () => {
    const s = await start({ items: [{ ...task, deadline: NOW + 35 * 60_000, minutes: 25 }] });
    const id = await s.idFor(task.title);
    accepted(await s.post(later(id, { kind: "morning" }), "sample-cut"));
    expect(await s.detail(id)).toMatchObject({ laterUntil: new Date(NOW + 10 * 60_000).toISOString() });
    s.advance(6 * 60_000);
    expect(await s.detail(id)).toMatchObject({ laterChoices: [], laterDates: null });
    expect((await s.post(later(id), "sample-close")).status).toBe(409);
  });
});

it("files an illustrated owner task to both readers, restates it, and answers in words with take-back", async () => {
  const s = await start();
  const token = s.started.agents.issue("manager", "manager").secret;
  const title = "Call the sample print shop";
  const markdown = `---
kind: task
topic: Sample cover pickup
due: 2026-10-02T18:00:00Z
minutes: 3
done: I called
ref: ny-pricing
---
# ${title}

## Why only you
The shop needs the person who placed the order.

## Steps
1. Call the shop.
2. Read the pickup note.

## If you do nothing
The shop gives the slot away.

## Examples
Copy: Pickup note
\`\`\`
Please hold the sample cover.
\`\`\`

Picture: sample.png | Order slip | One mark
`;
  const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const file = (path = "", method = "POST", text = markdown, attachments: Record<string, string> = { "sample.png": picture }) =>
    fetch(s.started.base + "/api/agent/decisions" + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/vnd.morndo.brief+json" },
      body: JSON.stringify({ brief: { markdown: text }, pictures: attachments }),
    });
  expect((await file("?dry=1")).status).toBe(200);
  expect(s.started.store.currentBriefs()).toEqual([]);
  const filed = await file();
  expect(filed.status, await filed.clone().text()).toBe(201);
  const oldSightings = s.started.store.db.prepare(
    "SELECT id FROM decision_briefs WHERE state = 'open' OR (asker_kind = 'manager' AND state IN ('withdrawn', 'settled'))",
  ).all();
  expect(oldSightings).toEqual([]);
  expect(await s.queue()).toMatchObject({ open: 2, total: 2, items: [
    { title: colour.title }, { title, need: "task", doneLabel: "I called", minutes: 3, ifNoAnswer: "The shop gives the slot away." },
  ] });
  const first = await s.idFor(title);
  const sections = [{ title: "Why only you", text: "The shop needs the person who placed the order." },
    { title: "Steps", text: "1. Call the shop.\n2. Read the pickup note." },
    { title: "If you do nothing", text: "The shop gives the slot away." }];
  const firstDetail = await s.detail(first);
  expect(firstDetail).toMatchObject({
    need: "task", doneLabel: "I called", options: [], sections,
    blocks: [{ kind: "copy", text: "Please hold the sample cover." }, { kind: "picture", caption: "Order slip" }],
  });
  const originalPicture = firstDetail.blocks?.find(block => block.kind === "picture");
  if (originalPicture?.kind !== "picture") expect.fail("Owner task has no picture");
  const readPicture = (id: string, pictureId: string) => fetch(s.started.base + `/api/cockpit/decisions/${id}/pictures/${pictureId}`, {
    headers: { cookie: `__Host-morndo=${s.owner}` },
  });
  expect((await readPicture(first, originalPicture.id)).status).toBe(200);
  const legacy = await readCockpit(s.started, "/api/escalations", s.owner);
  const card = (legacy.body as { items: { id: string }[] }).items.find(item => item.id === "ny-pricing");
  expect(DecisionItemSchema.parse(card)).toMatchObject({ need: "time", title, details: sections[1]!.text, options: [], brief: null });

  accepted(await s.post(later(first), "sample-task-later"));
  expect(s.sent).toEqual([]);
  s.advance(1000);
  expect((await file("/ny-pricing", "PUT", markdown, {})).status).toBe(422);
  expect((await s.detail(first)).laterUntil).toBeTruthy();
  expect((await file("/ny-pricing", "PUT", markdown.replace("Read the pickup note.", "Read the new pickup note."))).status).toBe(201);
  const id = await s.idFor(title);
  expect(id).not.toBe(first);
  refused(await s.post(later(first), "sample-task-old-version"), "That question changed. Read it again.");
  const detail = await s.detail(id);
  expect(detail).toMatchObject({ laterUntil: null, sections: [sections[0], { text: "1. Call the shop.\n2. Read the new pickup note." }, sections[2]] });
  const replacement = detail.blocks?.find(block => block.kind === "picture");
  if (replacement?.kind !== "picture") expect.fail("Restated task has no picture");
  expect(replacement.id).not.toBe(originalPicture.id);
  expect((await readPicture(id, originalPicture.id)).status).toBe(404);
  expect((await readPicture(id, replacement.id)).status).toBe(200);

  const question = await s.post({
    type: "comment.create", page: { kind: "decision", id },
    target: { kind: "section", sectionId: "questions", label: "Your questions" },
    text: "Which order number should I use?",
  }, "sample-task-question");
  expect(question.body).toMatchObject({ ok: true, comment: { recipient: { id: "manager" } } });
  expect(s.ask("ny-pricing")).toMatchObject({ status: "open", decision: null });

  const answer = { type: "decision.change", decisionId: id, text: "I called" };
  accepted(await s.post(answer, "sample-task-done"));
  accepted(await s.post(answer, "sample-task-done"));
  accepted(await s.post({ type: "decision.undo", decisionId: id }, "sample-task-undo"));
  accepted(await s.post({ ...answer, decisionId: await s.idFor(title) }, "sample-task-done-again"));
  expect(s.sent.map(line => line.text)).toEqual([
    "About ny-pricing: I called",
    expect.stringMatching(/^\[untap ny-pricing\]/),
    "About ny-pricing: I called",
  ]);
});

it("drops a withdrawn owner task's done word when its list item is shown again", async () => {
  const item: LedgerItem = { ...pricing, need: "time", options: [], recommendation: null };
  const s = await start({ items: [item], firstHistory: [] });
  const actor = { kind: "manager" as const, name: "manager", token: "sample-manager" };
  expect(s.started.briefs.file({ kind: "markdown", text: `---
kind: task
topic: Sample cover pickup
due: 2026-10-02
minutes: 3
done: I called
ref: ny-pricing
---
# Call the sample print shop

## Why only you
You placed the order.

## Steps
1. Call the shop.

## If you do nothing
The shop gives the slot away.
` }, actor, false).ok).toBe("filed");
  expect(s.ask(item.id)?.doneLabel).toBe("I called");
  expect(s.started.briefs.withdraw(actor, item.id, "The list has the current instructions.").ok).toBe(true);
  expect(s.ask(item.id)).toMatchObject({ title: item.title, status: "open" });
  expect(s.ask(item.id)?.doneLabel).toBeUndefined();
  const id = await s.idFor(item.shortTitle!);
  expect((await s.detail(id)).doneLabel).toBe("Done");
});

const filedBy = { kind: "manager", name: "manager", token: "sample-filer" } as const;
const filedText = (ref?: string) => ({
  kind: "markdown" as const,
  text: guideBrief().replace(/\$[\d,]+/g, "two credits").replace("project: support", ref ? `project: support\nref: ${ref}` : "project: support"),
});
const buttonMessage = (id: string, at = NOW): Message => ({
  id: `sample-buttons-${id}-${at}`, at, author: { kind: "agent", name: "sample-agent" }, kind: "text",
  text: `A different question.\n\n[buttons ${id}] a=Keep the old bins | b=Bring new bins`,
});

async function restart(first: Awaited<ReturnType<typeof start>>, options: Parameters<typeof start>[0]) {
  const saved = mkdtempSync(join(tmpdir(), "sample-filed-restart-"));
  try {
    await first.started.store.db.backup(join(saved, "morndo.db"));
    await first.started.close();
    hub = undefined;
    return await start({ ...options, seed: dir => {
      const path = join(dir, "morndo.db");
      copyFileSync(join(saved, "morndo.db"), path);
      const db = new Database(path);
      try { db.exec("UPDATE endpoints SET credential_id = 'old-' || credential_id"); }
      finally { db.close(); }
    } });
  } finally { rmSync(saved, { recursive: true, force: true }); }
}

it.each(["d-1", pricing.id])("keeps the filed wording and version authoritative for %s", async id => {
  const ref = id === pricing.id ? id : undefined;
  const items = [{ ...pricing, id, link: "https://sample.example.test/list" }];
  const firstHistory = [buttonMessage(id, NOW - 1)];
  const laneHistory = [buttonMessage(id, NOW - 2)];
  const options = { items, firstHistory, laneHistory, signInId: id };
  const s = await start(options);
  expect(s.started.briefs.file(filedText(ref), filedBy, false)).toMatchObject({ ok: "filed", id });
  const first = s.ask(id)!;
  const oldId = await s.idFor("Support inbox triage");
  const detail = await s.detail(oldId);
  expect.soft(first).toMatchObject({
    title: "Approve option B: extend the in-house triage script", context: null, link: null,
    options: [{ key: "b", label: "Extend the triage script" }, { key: "a", label: "Keep manual triage" }, { key: "c", label: "Buy a hosted add-on" }],
  });
  expect.soft(detail.approveLabel).toBe("Extend the triage script");
  expect.soft(JSON.stringify(detail)).toContain("https://example.com/triage-sample");

  s.advance(1);
  firstHistory.push(buttonMessage(id, NOW + 1));
  laneHistory.push(buttonMessage(id, NOW + 2));
  items[0] = { ...items[0]!, title: "Replacement list title", summary: "Replacement list text", deadline: DUE, link: "https://sample.example.test/new-list" };
  s.started.escalations.poll();
  expect.soft(s.ask(id)).toEqual(first);
  const after = await restart(s, { ...options, signIn: true, at: NOW + 2 });
  expect(after.ask(id)).toEqual(first);
  expect(await after.detail(oldId)).toEqual({ ...detail, laterChoices: expect.any(Array) });
  accepted(await after.post({ type: "decision.choose", decisionId: oldId, option: "b" }, "sample-filed-choice"));
  expect(after.started.briefs.show(filedBy, id)).toMatchObject({
    ok: true, request: { answer: { key: "b", label: "Extend the triage script", version: 1 } },
  });
  expect(after.started.briefs.settle(filedBy, id, "The sample was handled.").ok).toBe(true);
  after.advance(4 * 24 * HOUR);
  expect(after.started.briefs.show(filedBy, id)).toMatchObject({
    ok: true, request: { answer: { key: "b", label: "Extend the triage script", version: 1 } },
  });
  if (ref) {
    expect(after.ask(id)).toMatchObject({ status: "answered", decision: { briefVersion: 1 } });
    const reopened = await restart(after, { ...options, at: NOW + 4 * 24 * HOUR + 2 });
    expect(reopened.ask(id)).toMatchObject({ status: "answered", decision: { briefVersion: 1 } });
  }
});

it("reserves numbered brief ids and keeps ordinary Manager buttons", async () => {
  const warn = vi.spyOn(log, "warn");
  try {
    const ordinary = buttonMessage("sample-bins");
    ordinary.text = ordinary.text.replace("A different question.", "Which bins should we bring?");
    const s = await start({ items: [], firstHistory: [buttonMessage("d-7"), ordinary],
      laneHistory: [buttonMessage("d-7"), buttonMessage("d-8")] });
    s.started.escalations.poll();
    s.started.escalations.poll();
    expect.soft(s.ask("d-7")).toBeUndefined();
    expect.soft(s.ask("d-8")).toBeUndefined();
    expect.soft(warn.mock.calls).toEqual([
      ["Buttons use a reserved brief id d-7"],
      ["Buttons use a reserved brief id d-8"],
    ]);
    const id = await s.idFor("Which bins should we bring?");
    accepted(await s.post({ type: "decision.choose", decisionId: id, option: "b" }, "sample-bins-choice"));
    expect(s.sent).toMatchObject([{ text: "[tap sample-bins] b (Bring new bins)" }]);
  } finally { warn.mockRestore(); }
});

it("refuses an older brief version on the cockpit, web route and phone catch-up", async () => {
  const s = await start({ items: [], firstHistory: [] });
  const id = "d-1";
  expect(s.started.briefs.file(filedText(), filedBy, false)).toMatchObject({ ok: "filed", id });
  const oldId = await s.idFor("Support inbox triage");
  const seen = s.ask(id)!.version;
  const newer = filedText();
  newer.text = newer.text.replace("C · Buy", "D · Buy").replace("- [c] Buy", "- [d] Buy");
  expect(s.started.briefs.restate(id, newer, filedBy, false)).toMatchObject({ ok: "filed", version: 2 });
  const cockpit = await s.post({ type: "decision.choose", decisionId: oldId, option: "c" }, "sample-stale-cockpit");
  expect(cockpit).toMatchObject({ status: 409, body: { detail: "That question changed. Read it again." } });
  const answer = (path: string, body: unknown) => readCockpit(s.started, path, s.owner, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const web = await answer(`/api/escalations/${id}/answer`, { key: "c", requestId: randomUUID(), seen });
  expect.soft(web).toMatchObject({ status: 409, body: { error: "changed" } });
  const phone = await postAnswer(id, { key: "c" }, seen, randomUUID(), async (path, body) => {
    const r = await answer(path, body);
    if (r.status >= 400) throw new ApiError(r.status, (r.body as { error: string }).error);
    return r.body;
  });
  expect.soft(phone).toEqual({ ok: false, code: "changed", text: "The question changed while your answer waited: read it again, then answer." });
  expect(s.sent).toEqual([]);
  expect(s.ask(id)).toMatchObject({ status: "open", decision: null });
});

it.each(["D-12", "d-0012", "d-0"])("keeps button-only questions outside the allocator's namespace (%s)", async id => {
  const s = await start({ items: [], firstHistory: [buttonMessage(id)] });
  expect(s.ask(id)).toMatchObject({ status: "open", title: "A different question." });
  accepted(await s.post({ type: "decision.choose", decisionId: await s.idFor("A different question."), option: "b" }, "sample-button-choice"));
  expect(s.sent).toMatchObject([{ text: `[tap ${id}] b (Bring new bins)` }]);
});

it("logs a collision with a filed id only once across polls and settlement", async () => {
  const s = await start({ items: [], firstHistory: [] });
  expect(s.started.briefs.file(filedText(), filedBy, false)).toMatchObject({ ok: "filed", id: "d-1" });
  const warn = vi.spyOn(log, "warn");
  try {
    s.history.push(buttonMessage("d-1"));
    s.started.escalations.poll();
    s.started.escalations.poll();
    expect(s.started.briefs.settle(filedBy, "d-1", null).ok).toBe(true);
    s.advance(4 * 24 * HOUR);
    s.started.escalations.poll();
    expect(warn.mock.calls).toEqual([["Buttons use a reserved brief id d-1"]]);
  } finally { warn.mockRestore(); }
});

it.each(["settlement", "take-back"])("retries the owner's queued brief answer after %s", async outcome => {
  const { started } = await start({ items: [], firstHistory: [] });
  const queued = (id: string) => ({
    id, node: "sample-node", target: { lane: "manager" }, state: "queued" as const, queuedAt: NOW, notAfter: DUE,
  });
  const queue = new ManagerQueue({
    store: started.store, on: true, lane: "manager", now: () => NOW,
    deliveries: {
      deliver: async ({ id }) => ({ ok: true, delivery: queued(id) }),
      cancel: async id => ({ ok: true, delivery: { ...queued(id), state: "given_up", why: "cancelled" } }),
      get: async () => null, subscribe: () => () => {}, stickyLanes: async () => [], laneNodeOnline: async () => true,
    },
  });
  const escalations: EscalationService = new EscalationService({
    watch: { workers: () => [{ id: MANAGER, name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
    ledger: null, store: started.store, managerName: "manager", queue, now: () => NOW,
    send: async () => ({ problem: null, typedAt: NOW }), briefs: () => briefs.sightings(),
  });
  const briefs: BriefService = new BriefService({ store: started.store, escalations, managerName: "manager", managerWorkerId: () => MANAGER, now: () => NOW });
  const manager = { kind: "manager" as const, name: "manager", token: "sample-manager" };
  const filed = briefs.file({ kind: "markdown", text: guideBrief() }, manager, false);
  if (filed.ok !== "filed") throw new Error("sample brief was refused");
  const owner = started.access.authenticate(await started.cookie(), false);
  expect(owner).not.toBeNull();
  const seen = escalations.board().items.find(item => item.id === filed.id)!.version;
  const answer = () => escalations.answer(owner!, filed.id, { kind: "option", key: "b" }, "sample-queued-tap", seen);
  const result = await answer();
  expect(result.ok).toBe(true);
  expect(queue.answersTo(filed.id)[0]?.state).toBe("queued");
  if (outcome === "take-back") {
    expect((await escalations.takeBack(owner!, filed.id, "sample-undo")).ok).toBe(true);
    expect(await answer()).toMatchObject({ ok: false, problem: "not_delivered", item: { status: "open", decision: null } });
    return;
  }
  expect(briefs.settle(manager, filed.id, null).ok).toBe(true);
  await expect.poll(() => queue.answersTo(filed.id)[0]?.state).toBe("given_up");
  expect(started.store.decision(filed.id)?.delivery).toBeUndefined();
  expect(briefs.show(manager, filed.id)).toMatchObject({
    ok: true, request: { status: "settled", answer: { byOwner: true, version: 1, key: "b", label: "Extend the triage script" } },
  });
  expect(await answer()).toMatchObject({
    ok: true, item: { status: "settled", briefVersion: 1, decision: { choice: { key: "b", label: "Extend the triage script" } } },
  });
});
