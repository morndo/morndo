import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BriefView, CommandResult, DecisionQueueView, DecisionView, FeedEvent, SidebarView } from "@morndo/cockpit-api";
import { validate } from "@morndo/cockpit-api";
import { STEP_UP_CHOICES, type Message } from "@morndo/domain";
import type { LedgerItem } from "../src/adapters/ledger.ts";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import type { SessionAsk } from "../src/application/session-asks.ts";
import { signinAsk } from "../src/application/signin-asks.ts";
import { expectApiError, expectContract, openFeed, readCockpit, signedCookie, type OpenFeed } from "./helpers/cockpit.ts";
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

async function start({ items = [pricing, colour], screen = false, signIn = false, prompt = screenAsk }: {
  items?: LedgerItem[]; screen?: boolean; signIn?: boolean; prompt?: SessionAsk;
} = {}) {
  let now = NOW;
  const history: Message[] = [{
    id: "sample-pricing-message", at: pricing.addedAt!, author: { kind: "agent", name: "manager" }, kind: "text",
    text: `${CONTEXT}\n\n[buttons ny-pricing] ship=Yes, ship it | wait=Wait a day`,
  }];
  const sent: { lane: string; text: string }[] = [];
  const workers = [{ id: MANAGER, name: "manager" }];
  if (screen) workers.push({ id: WORKER, name: "Sample print lane" });
  const started = hub = await startInProcessHub({
    now: () => now, officeName: "Sample Print Room",
    ...(signIn ? { signInAsks: {
      asks: () => [signinAsk({ id: "signin-sample-claude-print", target: { node: "sample", runtime: "claude", account: "print" },
        create: false, why: null, askedAt: NOW })],
      settled: () => [],
    } } : {}),
    ledger: () => ({ ok: true, items, at: now }),
    watch: {
      workers: () => workers, history: id => id === MANAGER ? history : [],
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
  return { started, owner, read, post, ask, queue, idFor, detail, sent, history, advance: (ms: number) => { now += ms; } };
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
    const fallback = await s.idFor(colour.title);
    expect(await s.detail(fallback)).toMatchObject({
      id: fallback, title: colour.title, approveLabel: "Use blue",
    });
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
