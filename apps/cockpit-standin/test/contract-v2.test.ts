import { once } from "node:events";
import { request } from "node:http";
import { loadFixtures, type AccessView, type AccountsView, type DraftsView, type SearchView, type BriefView, type Command, type CommandResult, type DecisionView, type FeedEvent, type HistoryPage, type LaneView, type ModelsView, type PullsView, type RecentView, type SidebarView, type ThreadView, type TopicView, type UsageView, type WorkspaceView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { Idempotency } from "../src/idempotency.ts";
import { start } from "../src/main.ts";
import { DEMO_AT, World, type Module } from "../src/world.ts";

async function withCockpit(module: Module, run: (url: string, setClock: (at: string) => void) => Promise<void>) {
  let clock = DEMO_AT;
  const server = await start(module, 0, () => clock);
  try {
    await run(`http://127.0.0.1:${server.port}/api/cockpit`, at => { clock = at; });
  } finally {
    await server.close();
  }
}

async function read<T>(url: string, path: string): Promise<T> {
  const response = await fetch(url + path);
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}

async function act(url: string, command: Command, options: { as?: string; key?: string; status?: number } = {}) {
  const query = options.as ? `?as=${options.as}` : "";
  const response = await fetch(url + "/actions" + query, {
    method: "POST",
    headers: { "content-type": "application/json", ...(options.key ? { "idempotency-key": options.key } : {}) },
    body: JSON.stringify(command),
  });
  expect(response.status, command.type).toBe(options.status ?? 200);
  return await response.json() as CommandResult;
}

function subscribe(url: string, query = "") {
  const socket = new WebSocket(url.replace("http", "ws") + "/feed" + query);
  const frames: FeedEvent[] = [];
  socket.on("message", data => {
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    frames.push(JSON.parse(buffer.toString("utf8")) as FeedEvent);
  });
  return { socket, frames, ready: once(socket, "open") };
}

it("the sample API keys carry their last four", async () => {
  await withCockpit("dev", async url => {
    const accounts = await read<AccountsView>(url, "/accounts");
    expect(accounts.accounts.find(row => row.id === "finch-bay/apiKey/spare-budget")?.hint).toBe("2222");
    expect(accounts.accounts.find(row => row.id === "kite-bay/apiKey/quill-budget")?.hint).toBe("3333");
  });
});

it("sequences idempotent results and replays by sequence", async () => {
  await withCockpit("gtm", async url => {
    const live = subscribe(url);
    const restricted = subscribe(url, "?as=lea-brandt");
    await Promise.all([live.ready, restricted.ready]);
    const before = await read<SidebarView>(url, "/sidebar");
    const command: Command = { type: "lane.file", topicId: "content", text: "Write a recap of the webinar for the newsletter" };
    const [filed, duplicate] = await Promise.all([act(url, command, { key: "retry-1" }), act(url, command, { key: "retry-1" })]);
    expect(duplicate).toEqual(filed);
    const after = await read<SidebarView>(url, "/sidebar");
    const lanesBefore = before.groups.find(group => group.id === "content")?.lanes ?? [];
    const lanesAfter = after.groups.find(group => group.id === "content")?.lanes ?? [];
    expect(lanesAfter.filter(lane => !lanesBefore.some(original => original.id === lane.id)).map(lane => lane.id)).toEqual([filed.laneId]);
    expect(lanesAfter.some(lane => lane.title === "Webinar recap post")).toBe(true);
    const approved = await act(url, { type: "decision.approve", decisionId: "d4" });
    await expect.poll(() => live.frames).toEqual([...filed.events, ...approved.events]);
    expect(restricted.frames).toContainEqual(expect.objectContaining({ type: "topic.changed", topicId: "partnerships" }));
    expect(restricted.frames.every(frame => frame.type === "topic.changed" || frame.type === "thread.changed")).toBe(true);
    const initial = filed.events[0]?.seq ?? 0;
    const replay = subscribe(url, `?after=${initial}`);
    await replay.ready;
    await expect.poll(() => replay.frames).toEqual(approved.events);
    const reset = subscribe(url, "?after=123456");
    await reset.ready;
    await expect.poll(() => reset.frames[0]?.type).toBe("feed.reset");
    await act(url, { type: "lane.undoFile", laneId: filed.laneId ?? "" });
    expect((await fetch(`${url}/lanes/${filed.laneId}`)).status).toBe(404);
  });
});

it("applies and reverses lane and handover actions across history and read views", async () => {
  await withCockpit("gtm", async url => {
    await act(url, { type: "lane.act", laneId: "webinar", act: "wrong" }, { status: 400 });
    const result = await act(url, { type: "lane.act", laneId: "webinar", act: "post-passing" });
    expect(result.receipt?.text).toBe("The promo goes out at 16:00 with 4 images");
    expect(result.events.map(event => event.type)).toEqual(expect.arrayContaining(["thread.changed", "brief.changed"]));
    const lane = await read<LaneView>(url, "/lanes/webinar");
    expect(lane.steps).toContainEqual({ kind: "ok", text: "4 images pass the brand check; 2 left out", who: "You · now", doneAt: DEMO_AT });
    const brief = await read<BriefView>(url, "/brief");
    expect(brief.settledBurns[0]).toMatchObject({ actionId: result.receipt?.actionId, stateWord: "Settled by you" });
    expect(brief.burnsSub).toBe("Nothing else is stuck.");
    expect((await read<ThreadView>(url, "/threads/topic:content")).pinned).toBeNull();
    const settled = await read<TopicView>(url, "/topics/content");
    expect(settled.goal?.blockers.some(blocker => blocker.laneId === "webinar")).toBe(false);
    expect(settled.goal).toMatchObject({ calm: "The promo is settled", decision: null, verdict: { word: "Behind plan", action: "Reminder Wednesday" } });
    const first = await read<HistoryPage>(url, "/topics/content/history?limit=1");
    const row = first.days.flatMap(day => day.entries).find(item => item.kind === "event");
    if (!row || row.kind !== "event") throw new Error("Missing settlement");
    expect(row).toMatchObject({ laneId: "webinar", undoable: true, undone: false, text: "posted the promo with the 4 images that pass; 3 and 6 stay out" });
    expect(first.nextCursor).toBeTypeOf("string");
    const second = await read<HistoryPage>(url, `/topics/content/history?limit=1&cursor=${first.nextCursor}`);
    expect(second.days.flatMap(day => day.entries)).not.toContainEqual(row);
    await act(url, { type: "agentAction.undo", actionId: row.id });
    expect((await read<BriefView>(url, "/brief")).settledBurns).toEqual([]);
    expect((await read<TopicView>(url, "/topics/content")).goal?.blockers.some(blocker => blocker.laneId === "webinar")).toBe(true);
    await act(url, { type: "agentAction.redo", actionId: row.id });
    expect((await read<{ state: string }>(url, "/lanes/webinar")).state).toBe("ok");
    const confirm = await act(url, { type: "handover.confirm", laneId: "outreach-wave-2" }, { as: "lea-brandt" });
    expect(confirm.events.some(frame => frame.type === "handover.changed")).toBe(true);
    expect((await read<{ handover: { match: boolean } }>(url, "/lanes/outreach-wave-2")).handover.match).toBe(true);
  });
});

it("derives reader-specific grants, viewing markers, and redacted link status", async () => {
  await withCockpit("gtm", async (url, setClock) => {
    const topic = "/topics/partnerships";
    const viewer = "?as=lea-brandt";
    const leah = await read<TopicView>(url, topic + viewer);
    expect(leah.viewer.role).toBe("stages");
    expect(leah.stages.find(item => item.name === "Outreach")?.access).toBe("work");
    expect(leah.stages.find(item => item.name === "Offers")?.runBy).toBeNull();
    expect((await fetch(url + "/lanes/halden-offer" + viewer)).status).toBe(403);
    setClock("2026-11-16T09:00:00+01:00");
    await act(url, { type: "topic.seen", topicId: "partnerships" }, { as: "lea-brandt" });
    expect((await read<TopicView>(url, topic + viewer)).history?.seen.at).toBe("2026-11-16T09:00:00+01:00");
    expect((await read<TopicView>(url, topic)).history?.seen.at).not.toBe("2026-11-16T09:00:00+01:00");
    await act(url, { type: "stage.assign", topicId: "partnerships", stage: "Offers", personId: "lea-brandt" });
    expect((await read<TopicView>(url, topic + viewer)).stages.find(item => item.name === "Offers")?.runBy?.id).toBe("lea-brandt");
    expect((await read<TopicView>(url, topic + "?as=jonas-falk")).viewer.role).toBe("view");
    await act(url, { type: "access.invite", topicId: "partnerships", nameOrEmail: "reader@example.test" });
    const access = await read<{ invitations: { id: string }[] }>(url, topic + "/access");
    await act(url, { type: "access.revoke", invitationId: access.invitations[0]?.id ?? "" });
    expect((await read<{ invitations: unknown[] }>(url, topic + "/access")).invitations).toEqual([]);
    await act(url, { type: "access.statusLink", topicId: "partnerships" });
    const status = await read<Record<string, unknown>>(url, topic + "/status" + viewer);
    expect(Object.keys(status).sort()).toEqual(["goal", "health", "nextReportAt", "nextReportId", "signed", "stages", "unit"]);
  });
});

it("moves pins, serves artwork and models, and connects an engine", async () => {
  await withCockpit("gtm", async url => {
    const base = await read<SidebarView>(url, "/sidebar");
    const second = base.pins[1]?.id ?? "";
    await act(url, { type: "pin.move", pinId: second, to: 0 });
    expect((await read<SidebarView>(url, "/sidebar")).pins[0]?.id).toBe(second);
    const art = await read<{ src: string }>(url, "/brief/artwork?index=1");
    const bytes = await fetch(new URL(art.src, url));
    expect(bytes.headers.get("content-type")).toBe("image/webp");
    expect((await bytes.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const models = () => read<ModelsView>(url, "/models");
    expect((await models()).items.map(model => model.name)).toEqual(["Auto", "Claude", "GPT", "Gemini", "Grok"]);
    expect((await models()).items.find(model => model.id === "gemini")?.state).toBe("addKey");
    await act(url, { type: "connection.connect", connectionId: "gemini" });
    expect((await models()).items.find(model => model.id === "gemini")?.state).toBe("connected");
    await act(url, { type: "lane.file", text: "Write a post", model: "mail" }, { status: 400 });
    const skills = await read<{ skills: { id: string; enabled: boolean }[]; guardrails: { name: string; on: boolean }[] }>(url, "/skills");
    const disabled = skills.skills.find(s => !s.enabled);
    await act(url, { type: "skill.run", skill: disabled?.id ?? "", text: "Make a clip" }, { status: 409 });
    await act(url, { type: "connection.connect", connectionId: "seedance" });
    await act(url, { type: "skill.run", skill: disabled?.id ?? "", text: "Make a clip", model: "gpt" });
    await act(url, { type: "skill.create", description: "Summarize a meeting" });
    expect((await read<typeof skills>(url, "/skills")).skills).toHaveLength(skills.skills.length + 1);
    await act(url, { type: "module.switch", moduleId: "dev" });
    expect((await models()).items.map(model => model.name)).toEqual(["Auto", "Claude Code", "Codex", "Cursor", "Gemini CLI"]);
    expect((await models()).items.at(-1)?.state).toBe("signIn");
    await act(url, { type: "connection.connect", connectionId: "gemini-cli" });
    expect((await models()).items.at(-1)?.state).toBe("signedIn");
    const guardrail = (await read<typeof skills>(url, "/skills")).guardrails[0];
    if (!guardrail) throw new Error("Missing guardrail");
    await act(url, { type: "guardrail.set", name: guardrail.name, on: !guardrail.on });
    expect((await read<typeof skills>(url, "/skills")).guardrails[0]?.on).toBe(!guardrail.on);
  });
});

it("keeps module state and only holds an auto-merge pull request", async () => {
  await withCockpit("dev", async (url, setClock) => {
    await act(url, { type: "decision.approve", decisionId: "d1" });
    await act(url, { type: "pull.hold", pullId: "412" }, { status: 409 });
    await act(url, { type: "pull.hold", pullId: "58" }, { status: 409 });
    await act(url, { type: "pull.hold", pullId: "413" });
    await act(url, { type: "pull.hold", pullId: "413" }, { status: 409 });
    setClock("2026-11-16T09:20:00+01:00");
    const pulls = await read<PullsView>(url, "/pulls");
    expect(pulls.items.find(item => item.id === "412")?.state).toBe("releasing");
    expect(pulls.items.find(item => item.id === "413")).toMatchObject({ state: "held", autoMergeAt: null });
    await act(url, { type: "module.switch", moduleId: "gtm" });
    expect((await read<{ module: { id: string } }>(url, "/workspace")).module.id).toBe("gtm");
    await act(url, { type: "module.switch", moduleId: "dev" });
    expect((await read<PullsView>(url, "/pulls")).items.find(item => item.id === "413")?.state).toBe("held");
    await act(url, { type: "pull.unhold", pullId: "413" });
    expect((await read<PullsView>(url, "/pulls")).items.find(item => item.id === "413"))
      .toMatchObject({ state: "autoMerge", autoMergeAt: "2026-11-16T09:00:00+01:00" });
  });
});

it("hides a chat action once its lane has settled", async () => {
  await withCockpit("dev", async url => {
    const thread = "/threads/topic:web";
    const laneId = "red-main";
    const hasAction = (view: ThreadView) => view.messages.some(message =>
      message.actions.some(action => action.laneId === laneId && action.id === "pin-the-old-session-library"));
    expect(hasAction(await read<ThreadView>(url, thread))).toBe(true);
    const result = await act(url, { type: "lane.act", laneId, act: "pin-the-old-session-library" });
    expect(result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "brief.changed" }),
      expect.objectContaining({ type: "thread.changed", threadId: "topic:web" }),
    ]));
    expect(hasAction(await read<ThreadView>(url, thread))).toBe(false);
    const action = result.events.find(event => event.type === "agentAction.changed");
    if (!action) throw new Error("Missing reversible action");
    const undo = await act(url, { type: "agentAction.undo", actionId: action.actionId });
    expect(undo.events.map(event => event.type)).toEqual(expect.arrayContaining(["brief.changed", "thread.changed"]));
  });
});

it("names tasks separately from decisions in the brief lede", async () => {
  await withCockpit("gtm", async url => {
    const task = "sample-owner-task--v1";
    const suffix = " and one thing is stuck. Everything else moved on its own while you slept.";
    const lede = async () => (await read<BriefView>(url, "/brief")).lede;
    expect(await lede()).toBe("Four decisions and one task need you" + suffix);
    for (const id of ["d1", "d2", "d3"]) await act(url, { type: "decision.approve", decisionId: id });
    expect(await lede()).toBe("One decision and one task need you" + suffix);
    await act(url, { type: "decision.approve", decisionId: "d4" });
    expect(await lede()).toBe("One task needs you" + suffix);
    await act(url, { type: "decision.undo", decisionId: "d4" });
    await act(url, { type: "decision.change", decisionId: task, text: "I called" });
    expect(await lede()).toBe("One decision needs you" + suffix);
    await act(url, { type: "decision.approve", decisionId: "d4" });
    expect(await lede()).toBe("No decisions need you" + suffix);
  });
});

it("expires decisions, publishes scheduled briefs, and pages stable thread records", async () => {
  await withCockpit("gtm", async (url, setClock) => {
    const feed = subscribe(url);
    await feed.ready;
    const thread = "/threads/topic:partnerships";
    const first = await read<ThreadView>(url, thread + "?limit=2");
    await act(url, { type: "message.send", threadId: "topic:partnerships", text: "Where does Halden stand?" });
    const older = await read<ThreadView>(url, thread + `?limit=2&cursor=${first.nextCursor}`);
    expect(older.messages.every(message => !first.messages.some(item => item.id === message.id))).toBe(true);
    setClock("2026-11-16T14:01:00+01:00");
    expect((await read<{ state: string }>(url, "/decisions/d1")).state).toBe("expired");
    await act(url, { type: "decision.approve", decisionId: "d1" }, { status: 409 });
    await expect.poll(() => feed.frames.some(frame => frame.type === "decision.expired")).toBe(true);
    expect(feed.frames.some(frame => frame.type === "brief.published")).toBe(true);
  });
});

it("scopes stage chat, lane actions, history and live messages to the reader", async () => {
  await withCockpit("gtm", async url => {
    const lea = "?as=lea-brandt";
    const jonas = "?as=jonas-falk";
    const tom = "?as=tom-ahrens";
    const thread = "/threads/topic:partnerships";
    const leaFeed = subscribe(url, lea);
    const jonasFeed = subscribe(url, jonas);
    const ownerFeed = subscribe(url);
    await Promise.all([leaFeed.ready, jonasFeed.ready, ownerFeed.ready]);
    const scoped = await read<ThreadView>(url, thread + lea);
    expect(scoped.messages.some(message => message.text.includes("Halden"))).toBe(false);
    expect(scoped.messages.find(message => message.text.startsWith("Retail first"))?.threadCard?.laneId).toBe("outreach-wave-2");
    expect(scoped.messages.every(message => message.audience.kind === "stage" && message.audience.stage === "Outreach")).toBe(true);
    const posted = await act(url, { type: "message.send", threadId: "topic:partnerships", text: "Wave 2 is checked, it can go" }, { as: "lea-brandt" });
    expect(posted.message?.audience).toEqual({ kind: "stage", stage: "Outreach" });
    await expect.poll(() => leaFeed.frames.some(frame => frame.type === "message.posted")).toBe(true);
    await expect.poll(() => ownerFeed.frames.some(frame => frame.type === "message.posted")).toBe(true);
    expect(jonasFeed.frames.some(frame => frame.type === "message.posted")).toBe(false);
    const replay = subscribe(url, jonas + "&after=0");
    await replay.ready;
    expect(replay.frames.some(frame => frame.type === "message.posted")).toBe(false);
    expect((await read<ThreadView>(url, thread)).messages).toContainEqual(posted.message);
    expect((await read<ThreadView>(url, "/threads/decision:d4")).messages.some(message => message.author.id === "jonas-falk")).toBe(true);
    await act(url, { type: "message.send", threadId: "topic:partnerships", stage: "Offers", text: "Cross-stage post" }, { as: "lea-brandt", status: 403 });
    const topic = await read<TopicView>(url, "/topics/partnerships" + lea);
    expect(topic.crew.map(actor => actor.name)).toEqual(expect.arrayContaining(["Mara Lind", "Lea Brandt", "Sender"]));
    expect(topic.crew.map(actor => actor.name)).not.toContain("Call prep");
    const lane = await read<LaneView>(url, "/lanes/outreach-wave-2" + lea);
    expect(lane.standing.headline).toBe("It waits for you.");
    expect(lane.short).toBe("Wave 2: 24 emails");
    expect(lane.acts.map(action => action.id)).toContain("send-wave-2");
    expect((await read<LaneView>(url, "/lanes/halden-offer" + jonas)).approveLabel).toBeNull();
    const shared = await read<TopicView>(url, "/topics/partnerships" + tom);
    expect(shared.status).toMatchObject({ signed: 0, goal: 3, health: { word: "Behind plan" } });
    expect(shared.lanes).toEqual([]);
    expect(shared.goal).toBeNull();
    expect(shared.history).toBeNull();
    expect((await read<ThreadView>(url, thread + tom)).scope).toBe("You and Mara.");
    expect(JSON.stringify(await read<BriefView>(url, "/brief" + lea))).not.toContain('"currency"');
    await act(url, { type: "lane.act", laneId: lane.id, act: "send-wave-2" }, { as: "lea-brandt" });
    expect((await read<LaneView>(url, "/lanes/outreach-wave-2")).stateWord).toBe("Working");
  });
});

it("delivers non-owner preferences privately, hides pins, and advertises per-device reads", async () => {
  await withCockpit("gtm", async url => {
    const owner = subscribe(url);
    const reader = subscribe(url, "?as=lea-brandt");
    await Promise.all([owner.ready, reader.ready]);
    await act(url, { type: "prefs.set", deviceId: "phone", layout: { chatWidth: 350 } }, { as: "lea-brandt" });
    await act(url, { type: "pin.add", pinId: "a-partnerships" }, { as: "lea-brandt", status: 403 });
    await expect.poll(() => reader.frames.map(frame => frame.type)).toEqual(["prefs.changed"]);
    const sidebar = await read<SidebarView>(url, "/sidebar?as=lea-brandt");
    expect(sidebar.pins).toEqual([]);
    expect(sidebar.pinnable).toEqual([]);
    expect(owner.frames).toEqual([]);
    expect((await read<WorkspaceView>(url, "/workspace?as=lea-brandt&deviceId=phone")).layout.chatWidth).toBe(350);
    expect((await read<WorkspaceView>(url, "/workspace?as=lea-brandt")).layout.chatWidth).toBe(380);
    expect((await read<WorkspaceView>(url, "/workspace")).workspace.theme.glass).toBeNull();
    await act(url, { type: "prefs.set", theme: { id: "moss" } });
    expect((await read<WorkspaceView>(url, "/workspace")).workspace.theme.effectiveGlass).toBe(50);
  });
});

it("recomputes a declined decision and requires the explicit decision right", async () => {
  await withCockpit("gtm", async url => {
    const delegate = { as: "lea-brandt" };
    const decision = { decisionId: "d4" };
    const earlier = await read<{ summary: string }>(url, "/manager");
    await act(url, { type: "access.set", topicId: "partnerships", personId: "lea-brandt", access: { kind: "all" } });
    await act(url, { type: "decision.decline", ...decision }, { ...delegate, status: 403 });
    await act(url, { type: "decision.approve", ...decision }, { ...delegate, status: 403 });
    await act(url, { type: "decisionRight.set", rule: "hardToUndo", who: "agent", dailyLimit: 20, personId: "lea-brandt" });
    await act(url, { type: "decision.decline", ...decision }, delegate);
    const lane = await read<LaneView>(url, "/lanes/halden-offer");
    expect(lane).toMatchObject({ stateWord: "Declined", next: null, yours: null });
    const sidebar = await read<SidebarView>(url, "/sidebar");
    expect(sidebar.pins.find(pin => pin.id === "t-decide")?.badgeCount).toBe(4);
    expect(sidebar.groups.flatMap(group => group.lanes).find(item => item.id === lane.id)?.stateWord).toBe("Declined");
    expect((await read<{ summary: string }>(url, "/manager")).summary).not.toBe(earlier.summary);
    await act(url, { type: "decision.undo", ...decision }, delegate);
    await act(url, { type: "decision.approve", ...decision }, delegate);
    await act(url, { type: "decisionRight.set", rule: "hardToUndo", who: "you" });
    await act(url, { type: "agentAction.undo", actionId: "decision-d4" }, { ...delegate, status: 403 });
    await act(url, { type: "decision.undo", ...decision });
  });
});

it("projects goal and lane history changes through approval and Undo", async () => {
  await withCockpit("gtm", async url => {
    const result = await act(url, { type: "message.send", threadId: "topic:partnerships", text: "Change the goal to 4 qualified partners by 28 February" });
    const decision = result.events.find(event => event.type === "decision.changed");
    if (!decision || decision.type !== "decision.changed") throw new Error("Missing decision");
    const proposal = await read<DecisionView>(url, `/decisions/${decision.decisionId}`);
    expect(proposal.goalChange).toMatchObject({ from: 3, to: 4, unit: "qualified partners", deadlineAt: "2027-02-28T16:00:00.000Z" });
    await act(url, { type: "decision.approve", decisionId: decision.decisionId });
    const path = "/topics/partnerships";
    const goal = (await read<TopicView>(url, path)).goal;
    expect(goal).toMatchObject({ target: 4, unit: "qualified partners", deadlineAt: "2027-02-28T16:00:00.000Z", trajectory: { goal: 4 } });
    expect(goal?.figures[0]?.of).toBe(4);
    expect(goal?.trajectory.ticks.at(-1)?.label).toBe("28 Feb");
    expect(goal?.gap?.says).toContain("To reach 4");
    await act(url, { type: "decision.undo", decisionId: decision.decisionId });
    expect((await read<TopicView>(url, path)).goal?.target).toBe(3);
    const history = await read<HistoryPage>(url, path + "/history?laneId=outreach-wave-1&limit=1");
    expect(history.days.flatMap(day => day.entries).filter(row => row.kind === "event").every(row => row.laneId === "outreach-wave-1")).toBe(true);
    expect(history.newSince).toBeGreaterThan(0);
    await act(url, { type: "topic.seen", topicId: "partnerships" });
    expect((await read<HistoryPage>(url, path + "/history?laneId=outreach-wave-1")).newSince).toBe(0);
  });
});

it("executes both dev chat choices and starts an approved release on schedule", async () => {
  await withCockpit("dev", async (url, setClock) => {
    const chat = await read<ThreadView>(url, "/threads/topic:web");
    const buttons = chat.messages.flatMap(message => message.actions);
    expect(buttons).toHaveLength(2);
    for (const action of buttons) {
      expect((await read<LaneView>(url, `/lanes/${action.laneId}`)).acts.map(item => item.id)).toContain(action.id);
      const result = await act(url, { type: "lane.act", laneId: action.laneId, act: action.id });
      const changed = result.events.find(event => event.type === "agentAction.changed");
      if (changed?.type !== "agentAction.changed") throw new Error("Missing history action");
      await act(url, { type: "agentAction.undo", actionId: changed.actionId });
    }
    await act(url, { type: "decision.approve", decisionId: "d1" });
    const pulls = await read<PullsView>(url, "/pulls");
    expect(pulls.items.find(item => item.id === "412")).toMatchObject({ verdict: "Approved, rollout scheduled", state: "releasing" });
    expect(pulls.summary).toContain("1 ready");
    const lane = await read<LaneView>(url, "/lanes/export-for-big-accounts");
    expect(lane.next).toBe("Rollout is scheduled");
    expect(lane.status).toBe("The rollout is approved and scheduled.");
    expect(lane.steps.find(step => step.text === "Released to production")).toMatchObject({ kind: "todo", who: "Release · scheduled" });
    expect(lane.crew.find(person => person.id === "release")?.text).toBe(lane.status);
    expect(lane.made.find(item => item.target?.kind === "pull")?.detail).toBe("Rollout scheduled");
    expect((await read<TopicView>(url, "/topics/api")).health?.word).toBe("Working");
    const release = async () => (await read<DecisionView>(url, "/decisions/d1")).release;
    expect(await release()).toMatchObject({ stage: "scheduled", startedAt: null });
    setClock("2026-11-16T22:00:00+01:00");
    expect(await release()).toMatchObject({ stage: "rolling", startedAt: "2026-11-16T22:00:00+01:00" });
    setClock("2026-11-16T22:30:00+01:00");
    expect(await release()).toMatchObject({ stage: "done", percent: 100 });
  });
});

it("refuses a different payload under an existing key and resets without consuming a sequence", async () => {
  await withCockpit("gtm", async url => {
    const options = { key: "retry-key" };
    const initial = await act(url, { type: "lane.file", topicId: "content", text: "Review the file" }, options);
    const same = await act(url, { text: "Review the file", topicId: "content", type: "lane.file" }, options);
    expect(same).toEqual(initial);
    await act(url, { type: "decision.approve", decisionId: "d1" }, { ...options, status: 422 });
    expect((await read<DecisionView>(url, "/decisions/d1")).state).toBe("open");
    const reset = subscribe(url, "?after=100000");
    await reset.ready;
    await expect.poll(() => reset.frames[0]).toEqual({ type: "feed.reset" });
    const approval = await act(url, { type: "decision.approve", decisionId: "d1" });
    expect(approval.events[0]?.seq).toBe((initial.events.at(-1)?.seq ?? 0) + 1);
  });
});

it("sweeps expired idempotency entries without another request", () => {
  let time = 0;
  const cache = new Idempotency(() => time);
  const command: Command = { type: "decision.approve", decisionId: "d1" };
  const result: CommandResult = { ok: true, receipt: null, message: null, events: [], laneId: null };
  cache.run("reader", "key", command, () => result);
  time = 24 * 60 * 60 * 1000;
  expect(cache.sweep()).toBe(1);
  expect(cache.sweep()).toBe(0);
});

it("enforces local HTTP origins and bounded HTTPS links, and stores demo uploads", async () => {
  await withCockpit("gtm", async url => {
    expect((await fetch(url + "/workspace", { headers: { origin: "https://foreign.example.test" } })).status).toBe(403);
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url + "/workspace", { headers: { host: "foreign.example.test" } }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    expect(foreignHost).toBe(403);
    for (const badUrl of ["http://files.example.test/plan", "https://files.example.test/" + "a".repeat(2048)]) {
      await act(url, { type: "lane.file", text: "Read this plan", attachment: { name: "plan", url: badUrl } }, { status: 400 });
    }
    const uploaded = await fetch(url + "/uploads", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "plan.txt", data: "UGxhbg==" }),
    });
    expect(uploaded.status).toBe(200);
    const file = await uploaded.json() as { name: string; url: string };
    expect(new URL(file.url).origin).toBe(new URL(url).origin);
    expect(await (await fetch(file.url)).text()).toBe("Plan");
    expect((await fetch(file.url + "?as=lea-brandt")).status).toBe(404);
    const result = await act(url, { type: "lane.file", text: "Read this plan", attachment: file, topicId: "content" });
    expect((await read<LaneView>(url, `/lanes/${result.laneId}`)).attachment).toEqual(file);
  });
});

it("serves the development account logins and their usage together", async () => {
  await withCockpit("dev", async (url, setClock) => {
    const accounts = await read<AccountsView>(url, "/accounts");
    const usage = await read<UsageView>(url, "/usage");
    expect(accounts.at).toBe(usage.at);
    expect(accounts.accounts).toHaveLength(usage.subscriptions.length + usage.keys.length);
    const paper = accounts.accounts.find(row => row.id === "finch-bay/claude/paper-kite");
    const spare = accounts.accounts.find(row => row.id === "kite-bay/claude/spare-kite");
    expect(paper).toMatchObject({
      email: "kite@example.com", org: "Paper Workshop", plan: "Max", state: "signedIn",
      sameAs: ["kite-bay/claude/spare-kite"],
    });
    expect(spare).toMatchObject({
      email: "kite@example.com", org: "Paper Workshop", plan: "Max", state: "signedIn",
      sameAs: ["finch-bay/claude/paper-kite"],
    });
    expect(accounts.accounts.find(row => row.id === "kite-bay/claude/field-kit")?.state).toBe("signedOut");
    expect(paper?.lanes).toBe(usage.subscriptions.find(row => row.name === "Claude Max")?.lanes);
    expect(paper?.meters).toEqual(usage.subscriptions.find(row => row.name === "Claude Max")?.meters);
    expect(accounts.accounts.find(row => row.id === "finch-bay/apiKey/spare-budget")?.meters)
      .toEqual(usage.keys.find(row => row.name === "Anthropic API")?.meters);
    expect(usage.missing).toEqual(["codex", "mistral"]);

    setClock("2026-11-16T15:00:00+01:00");
    const laterAccounts = await read<AccountsView>(url, "/accounts");
    const laterUsage = await read<UsageView>(url, "/usage");
    const laterMeter = laterAccounts.accounts.find(row => row.id === paper?.id)?.meters[0];
    expect(laterMeter).toMatchObject({ used: 0, resetsAt: null });
    expect(laterMeter).toEqual(laterUsage.subscriptions.find(row => row.name === "Claude Max")?.meters[0]);
  });
});

it("retains six recent pages per reader and sends urgent attention", async () => {
  await withCockpit("gtm", async (url, setClock) => {
    const ws = subscribe(url);
    await ws.ready;
    for (const id of ["partnerships", "content", "outbound", "paid", "seo", "research"]) {
      await act(url, { type: "recent.visit", target: { kind: "topic", id } });
    }
    await act(url, { type: "recent.visit", target: { kind: "brief", id: null } });
    const recent = await read<RecentView>(url, "/recent");
    expect(recent.items).toHaveLength(6);
    expect(recent.items[0]?.target.kind).toBe("brief");
    expect((await read<RecentView>(url, "/recent?as=lea-brandt")).items).toEqual([]);
    await act(url, { type: "prefs.set", briefsPerDay: 2 });
    setClock("2026-11-16T09:00:00+01:00");
    const usage = await read<UsageView>(url, "/usage");
    expect(usage.subscriptions.find(item => item.name === "Cursor Pro")?.meters[0]?.count).toEqual({ used: 312, of: 500 });
    await expect.poll(() => ws.frames.filter(frame => frame.type === "attention.raised").map(frame => frame.target.id))
      .toEqual(expect.arrayContaining(["d1", "webinar"]));
  });
});

for (const module of ["gtm", "dev"] as const) {
  it(`accepts every choice the ${module} lane views list on fresh state`, () => {
    const lanes = loadFixtures(module).filter(item => item.definition === "LaneView").map(item => item.value as LaneView);
    let tried = 0;
    for (const lane of lanes) {
      const view = new World(module).get(`/lanes/${lane.id}`, new URLSearchParams()).body as LaneView;
      for (const choice of view.acts) {
        const fresh = new World(module);
        expect(fresh.act({ type: "lane.act", laneId: lane.id, act: choice.id }).ok, `${lane.id}/${choice.id}`).toBe(true);
        tried++;
      }
    }
    expect(tried).toBeGreaterThan(0);
  });
}

it("keeps owner posts and their replies out of shared threads and the live feed", async () => {
  await withCockpit("gtm", async url => {
    const stageFeed = subscribe(url, "?as=lea-brandt");
    await stageFeed.ready;
    const threadId = "topic:partnerships";
    const ownerPost = await act(url, { type: "message.send", threadId, text: "Between us: Halden may want a discount" });
    expect(ownerPost.message?.audience).toEqual({ kind: "topic" });
    const ownerMessages = ownerPost.events.flatMap(event => event.type === "message.posted" ? [event.message] : []);
    expect(ownerMessages).toHaveLength(2);
    expect(ownerMessages.every(item => item.audience.kind === "topic")).toBe(true);
    const ownerIds = ownerMessages.map(item => item.id);
    const stagePost = await act(url, { type: "message.send", threadId, stage: "Outreach", text: "Outreach is shared" });
    await expect.poll(() => stageFeed.frames.some(frame => frame.type === "message.posted" && frame.message.id === stagePost.message?.id)).toBe(true);
    expect(stageFeed.frames.some(frame => frame.type === "message.posted" && ownerIds.includes(frame.message.id))).toBe(false);
    const view = await read<ThreadView>(url, "/threads/topic:partnerships?as=lea-brandt");
    expect(view.messages.some(message => ownerIds.includes(message.id))).toBe(false);
  });
});

it("projects shared config, faces, copy and the watcher chat for each reader", async () => {
  await withCockpit("gtm", async url => {
    const jonas = "?as=jonas-falk";
    const tom = "?as=tom-ahrens";
    const models = await read<ModelsView>(url, "/models" + tom);
    expect(models.items.every(model => model.state === null && model.vendor === null)).toBe(true);
    expect((await read<SearchView>(url, "/search?q=email&as=tom-ahrens")).results.some(item => item.kind === "skill")).toBe(false);
    const lanePath = "/lanes/halden-offer";
    const lane = await read<LaneView>(url, lanePath + jonas);
    expect(lane.next).not.toMatch(/\byour?\b/i);
    expect(lane.checks.join(" ")).toContain("Mara's");
    await act(url, { type: "decision.approve", decisionId: "d4" });
    expect((await read<LaneView>(url, lanePath + jonas)).standing.headline).toBe("Mara approved it.");
    const topic = await read<TopicView>(url, "/topics/partnerships" + tom);
    expect(topic.seenBy).toEqual(expect.arrayContaining([expect.objectContaining({ id: "lea-brandt", access: "work" }), expect.objectContaining({ id: "tom-ahrens", access: "view" })]));
    const statusThread = "/threads/topic:partnerships";
    const before = await read<ThreadView>(url, statusThread + tom);
    expect(before.sub).toBe("You and Mara.");
    expect(before.messages.every(message => message.audience.kind === "viewer")).toBe(true);
    const reply = await act(url, { type: "message.send", threadId: "topic:partnerships", text: "Thanks for sharing the status." }, { as: "tom-ahrens" });
    expect(reply.message?.audience).toEqual({ kind: "viewer", personId: "tom-ahrens" });
    expect((await read<ThreadView>(url, statusThread)).messages).toContainEqual(reply.message);
    expect((await read<ThreadView>(url, statusThread + jonas)).messages.map(message => message.id)).not.toContain(reply.message?.id);
    expect((await read<TopicView>(url, "/topics/partnerships?as=lea-brandt")).spend).toBeNull();
    await act(url, { type: "access.set", topicId: "seo", personId: "lea-brandt", access: { kind: "all" } });
    const seo = await read<TopicView>(url, "/topics/seo?as=lea-brandt");
    expect(seo.spend).toBeTruthy();
    expect(seo.goal?.calmSub).toContain("Mara hears");
  });
});

it("registers an invitee once, supports immediate role changes, and matches an existing address", async () => {
  await withCockpit("gtm", async url => {
    const topicId = "partnerships";
    const path = "/topics/partnerships/access";
    const match = await act(url, { type: "access.invite", topicId, nameOrEmail: "lea-brandt@example.test" });
    expect(match.events).toContainEqual(expect.objectContaining({ type: "access.changed", topicId, personId: "lea-brandt" }));
    expect((await read<AccessView>(url, path)).invitations).toEqual([]);
    await act(url, { type: "access.invite", topicId, nameOrEmail: "nora@example.test" });
    await act(url, { type: "access.invite", topicId, nameOrEmail: "NORA@example.test" });
    const invited = await read<AccessView>(url, path);
    expect(invited.invitations).toHaveLength(1);
    const invitation = invited.invitations[0];
    if (!invitation) throw new Error("Missing invitation");
    const as = invitation.personId;
    const pending = await read<TopicView>(url, `/topics/${topicId}?as=${as}`);
    expect(pending).toMatchObject({ viewer: { role: "view" }, lanes: [], goal: null });
    expect(pending.seenBy).toContainEqual(expect.objectContaining({ id: as, pending: true }));
    await act(url, { type: "access.statusLink", topicId, enabled: true });
    expect(await read(url, `/topics/${topicId}/status?as=${as}`)).toMatchObject({ signed: 0, goal: 3 });
    expect((await fetch(`${url}/threads/topic:${topicId}?as=${as}`)).status).toBe(403);
    await act(url, { type: "message.send", threadId: `topic:${topicId}`, text: "I am still invited." }, { as, status: 403 });
    expect(invited.people.find(entry => entry.person.id === invitation.personId))
      .toMatchObject({ person: { membershipState: "invited" }, access: { kind: "view" } });
    await act(url, { type: "access.set", topicId, personId: invitation.personId, access: { kind: "stages", stages: ["Outreach"] } });
    expect((await read<AccessView>(url, path)).people.find(entry => entry.person.id === invitation.personId)?.access.kind).toBe("stages");
    expect((await read<TopicView>(url, `/topics/${topicId}?as=${as}`)).viewer.role).toBe("view");
    const accept: Command = { type: "access.accept", invitationId: invitation.id };
    await act(url, accept, { as: "jonas-falk", status: 403 });
    await act(url, accept, { as });
    expect((await read<AccessView>(url, path)).invitations[0]?.state).toBe("accepted");
    const member = await read<TopicView>(url, `/topics/${topicId}?as=${as}`);
    expect(member.viewer.role).toBe("stages");
    expect(member.seenBy).toContainEqual(expect.objectContaining({ id: as, pending: false }));
  });
});

it("reports the same health and numbers on status, topic and sidebar and revokes the link", async () => {
  await withCockpit("gtm", async url => {
    const topicId = "partnerships";
    const viewer = "?as=tom-ahrens";
    await act(url, { type: "access.statusLink", topicId, enabled: true });
    const status = await read<{ health: unknown; signed: number; goal: number; nextReportAt: string }>(url, "/topics/partnerships/status" + viewer);
    const topic = await read<TopicView>(url, "/topics/partnerships" + viewer);
    expect(status).toMatchObject({ health: topic.health, signed: 0, goal: 3, nextReportAt: "2026-11-20T08:00:00+01:00" });
    const sidebar = await read<SidebarView>(url, "/sidebar" + viewer);
    expect(sidebar.groups.find(item => item.id === topicId)?.stateWord).toBe(topic.health?.word);
    await act(url, { type: "access.set", topicId, personId: "tom-ahrens", access: { kind: "none" } });
    expect((await fetch(url + "/topics/partnerships/status" + viewer)).status).toBe(403);
    await act(url, { type: "access.statusLink", topicId, enabled: false });
    expect((await fetch(url + "/topics/partnerships/status")).status).toBe(404);
  });
});

it("authorizes skill runs by topic and decision right and stores drafts with the runner", async () => {
  await withCockpit("gtm", async url => {
    const as = "lea-brandt";
    const topicId = "partnerships";
    const command: Command = { type: "skill.run", skill: "weekly-summary", topicId, text: "Summarize this week's work" };
    const initial = await read<DraftsView>(url, "/drafts");
    const ownerFeed = subscribe(url);
    const readerFeed = subscribe(url, "?as=lea-brandt");
    await Promise.all([ownerFeed.ready, readerFeed.ready]);
    await act(url, command, { as, status: 403 });
    await act(url, { type: "access.set", topicId, personId: as, access: { kind: "all" } });
    await act(url, { type: "decisionRight.set", rule: "insideGuardrails", who: "you" });
    await act(url, command, { as, status: 403 });
    await act(url, { type: "decisionRight.set", rule: "insideGuardrails", who: "agent" });
    const result = await act(url, command, { as });
    expect((await read<DraftsView>(url, "/drafts?as=lea-brandt")).items).toContainEqual(expect.objectContaining({ laneId: result.laneId }));
    expect((await read<LaneView>(url, `/lanes/${result.laneId}`)).status).toContain("Lea's ask");
    const post = await act(url, { ...command, skill: "linkedin-post" }, { as });
    expect((await read<DraftsView>(url, "/drafts?as=lea-brandt")).items)
      .toContainEqual(expect.objectContaining({ laneId: post.laneId, skill: "/linkedin-post" }));
    expect((await read<DraftsView>(url, "/drafts")).items).toEqual(initial.items);
    await expect.poll(() => readerFeed.frames.some(frame => frame.type === "drafts.changed")).toBe(true);
    expect(ownerFeed.frames.some(frame => frame.type === "drafts.changed")).toBe(false);
    const actionId = result.receipt?.actionId;
    if (!actionId) throw new Error("Missing action");
    await act(url, { type: "decisionRight.set", rule: "insideGuardrails", who: "you" });
    await act(url, { type: "agentAction.undo", actionId }, { as, status: 403 });
    await read<LaneView>(url, `/lanes/${result.laneId}?as=${as}`);
    await act(url, command);
    expect((await read<DraftsView>(url, "/drafts")).count).toBe(initial.count + 1);
  });
});

it("enforces file and reader upload quotas with problem details", async () => {
  await withCockpit("gtm", async url => {
    const upload = (data: string, as = "") => fetch(url + "/uploads" + as, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "plan.txt", data }),
    });
    const large = Buffer.alloc(512 * 1024).toString("base64");
    for (let i = 0; i < 4; i++) expect((await upload(large)).status).toBe(200);
    const tooLarge = await upload("YQ==");
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ code: "payloadTooLarge", status: 413 });
    const recipient = "?as=lea-brandt";
    for (let i = 0; i < 8; i++) expect((await upload("YQ==", recipient)).status).toBe(200);
    const tooMany = await upload("YQ==", recipient);
    expect(tooMany.status).toBe(429);
    expect(await tooMany.json()).toMatchObject({ code: "rateLimited", status: 429 });
  });
});

it("keeps unstaged messages between full readers and stage chat with its stage", async () => {
  await withCockpit("gtm", async url => {
    const topicId = "partnerships";
    const threadId = "topic:partnerships";
    const as = "jonas-falk";
    await act(url, { type: "access.set", topicId, personId: as, access: { kind: "all" } });
    const full = subscribe(url, "?as=jonas-falk");
    const stage = subscribe(url, "?as=lea-brandt");
    await Promise.all([full.ready, stage.ready]);
    const post = await act(url, { type: "message.send", threadId, text: "Hold the offer for legal." });
    const response = await act(url, { type: "message.send", threadId, text: "Legal needs a day." }, { as });
    const shared = await act(url, { type: "message.send", threadId, stage: "Outreach", text: "Start with retail." });
    await expect.poll(() => stage.frames.some(event => event.type === "message.posted" && event.message.id === shared.message?.id)).toBe(true);
    const fullView = await read<ThreadView>(url, "/threads/" + threadId + "?as=jonas-falk");
    expect(fullView.messages.map(message => message.id)).toEqual(expect.arrayContaining([post.message?.id, response.message?.id]));
    expect(full.frames.some(event => event.type === "message.posted" && event.message.id === post.message?.id)).toBe(true);
    const stageView = await read<ThreadView>(url, "/threads/" + threadId + "?as=lea-brandt");
    for (const id of [post.message?.id, response.message?.id]) {
      expect(stageView.messages.some(message => message.id === id)).toBe(false);
      expect(stage.frames.some(event => event.type === "message.posted" && event.message.id === id)).toBe(false);
    }
    const laneChat = await act(url, { type: "message.send", threadId: "lane:outreach-wave-2", text: "Check the draft." });
    expect((await read<ThreadView>(url, "/threads/lane:outreach-wave-2?as=lea-brandt")).messages.map(message => message.id))
      .toContain(laneChat.message?.id);
    await act(url, { type: "stage.assign", personId: "tom-ahrens", topicId, stage: "Outreach" });
    expect((await read<ThreadView>(url, "/threads/" + threadId + "?as=tom-ahrens")).messages.map(message => message.id))
      .toContain(shared.message?.id);
  });
});

it("scopes changed record IDs, guardrails and command result frames to readers who can see them", async () => {
  await withCockpit("gtm", async (url, setClock) => {
    const owner = subscribe(url);
    const lea = subscribe(url, "?as=lea-brandt");
    const tom = subscribe(url, "?as=tom-ahrens");
    await Promise.all([owner.ready, lea.ready, tom.ready]);
    const sent = await act(url, { type: "lane.act", laneId: "outreach-wave-2", act: "send-wave-2" }, { as: "lea-brandt" });
    expect(sent.events.map(event => event.type)).toContain("lane.changed");
    expect(sent.events.map(event => event.type)).not.toContain("brief.changed");
    const changed = sent.events.find(event => event.type === "topic.changed");
    expect(changed).toBeDefined();
    await expect.poll(() => owner.frames.some(event => event.type === "brief.changed")).toBe(true);
    await act(url, { type: "decision.approve", decisionId: "d4" });
    setClock("2026-11-16T13:01:00+01:00");
    await read<BriefView>(url, "/brief");
    await expect.poll(() => owner.frames.some(event => event.type === "guardrail.breached")).toBe(true);
    await expect.poll(() => tom.frames.some(event => event.type === "brief.published")).toBe(true);
    expect(tom.frames.some(event => event.type === "guardrail.breached")).toBe(false);
    expect(tom.frames.some(event => event.type === "thread.changed" && event.threadId === "topic:partnerships")).toBe(false);
    expect(tom.frames.some(event => event.type === "topic.changed" && event.seq === changed?.seq)).toBe(false);
    expect(tom.frames.some(event => event.type === "topic.changed" && event.topicId === "partnerships")).toBe(true);
    expect(lea.frames.some(event => event.type === "lane.changed" && event.laneId === "halden-offer")).toBe(false);
  });
});

it("resets feeds opened for a named reader when the module changes", async () => {
  await withCockpit("gtm", async url => {
    const reader = subscribe(url, "?as=lea-brandt");
    await reader.ready;
    await act(url, { type: "module.switch", moduleId: "dev" });
    await expect.poll(() => reader.frames).toContainEqual({ type: "feed.reset" });
  });
});

it("reverts and restores overnight effects on the named records", async () => {
  await withCockpit("dev", async url => {
    const brief = await read<BriefView>(url, "/brief");
    expect(brief.overnight.filter(row => row.undoable).every(row => row.laneId)).toBe(true);
    for (const row of brief.overnight) {
      const lane = "/lanes/" + row.laneId;
      await read<LaneView>(url, lane);
      await act(url, { type: "agentAction.undo", actionId: row.id });
      expect((await fetch(url + lane)).status).toBe(404);
      await act(url, { type: "agentAction.redo", actionId: row.id });
      await read<LaneView>(url, lane);
    }
  });
  await withCockpit("gtm", async url => {
    const history = () => read<HistoryPage>(url, "/topics/partnerships/history");
    const entry = (view: HistoryPage, id: string) => view.days.flatMap(day => day.entries)
      .find(row => row.kind === "event" && row.id === id);
    const brand = await read<LaneView>(url, "/lanes/brand-list");
    const contacts = await read<LaneView>(url, "/lanes/contact-data");
    await act(url, { type: "agentAction.undo", actionId: "o2" });
    const page = await history();
    for (const id of ["partnerships-history-8", "partnerships-history-9"]) {
      expect(entry(page, id)).toMatchObject({ undone: true });
    }
    expect(await read<LaneView>(url, "/lanes/brand-list")).not.toEqual(brand);
    expect(await read<LaneView>(url, "/lanes/contact-data")).not.toEqual(contacts);
    await act(url, { type: "agentAction.redo", actionId: "o2" });
    expect(await read<LaneView>(url, "/lanes/brand-list")).toEqual(brand);
    expect(await read<LaneView>(url, "/lanes/contact-data")).toEqual(contacts);
  });
});

it("requires the pull hold's owner right for Undo and Redo", async () => {
  await withCockpit("dev", async url => {
    const as = "nora-reed";
    await act(url, { type: "access.set", topicId: "api", personId: as, access: { kind: "all" } });
    const held = await act(url, { type: "pull.hold", pullId: "413" });
    const action = held.events.find(event => event.type === "agentAction.changed");
    if (!action) throw new Error("Missing action");
    await act(url, { type: "agentAction.undo", actionId: action.actionId }, { as, status: 403 });
    expect((await read<PullsView>(url, "/pulls")).items.find(item => item.id === "413")?.held).toBe(true);
    await act(url, { type: "agentAction.undo", actionId: action.actionId });
    await act(url, { type: "agentAction.redo", actionId: action.actionId }, { as, status: 403 });
  });
});

it("checks access on replay and evicts the oldest cache entry at capacity", async () => {
  await withCockpit("gtm", async url => {
    const as = "lea-brandt";
    const command: Command = { type: "message.send", threadId: "topic:partnerships", text: "Ready for retail." };
    const original = await act(url, command, { as, key: "retail" });
    expect(await act(url, command, { as, key: "retail" })).toEqual(original);
    await act(url, { type: "access.set", topicId: "partnerships", personId: as, access: { kind: "none" } });
    await act(url, command, { as, key: "retail", status: 403 });
  });
  const cache = new Idempotency(() => 0, 2);
  const command: Command = { type: "prefs.set", briefsPerDay: 1 };
  const result: CommandResult = { ok: true, receipt: null, message: null, events: [], laneId: null };
  let executed = 0;
  const run = (key: string) => cache.run("reader", key, command, () => { executed++; return result; });
  for (const key of ["a", "b", "a", "c", "b"]) run(key);
  expect(executed).toBe(3);
  run("a");
  expect(executed).toBe(4);
});

it("resolves staging run and review notes as distinct records", async () => {
  await withCockpit("dev", async url => {
    const lane = await read<LaneView>(url, "/lanes/export-for-big-accounts");
    for (const [title, kind] of [["Staging run", "run"], ["Review notes", "review"]]) {
      const item = lane.made.find(record => record.title === title);
      expect(item?.target).toMatchObject({ kind, id: expect.any(String) });
      expect(await read(url, "/records/" + item?.target?.id)).toMatchObject({ title, laneId: lane.id, kind });
    }
  });
});

it("refuses to reassign a finished stage and bounds edits to the since list", async () => {
  await withCockpit("gtm", async url => {
    await act(url, { type: "stage.assign", topicId: "partnerships", stage: "Strategy", personId: "lea-brandt" }, { status: 409 });
    const edit = (lines: string[], status: number) => act(url, { type: "since.edit", threadId: "topic:partnerships", lines }, { status });
    await edit(Array(13).fill("Update"), 400);
    await edit(["x".repeat(4001)], 400);
    await edit(["First update"], 200);
  });
});

it("propagates an approved goal change to related topics and rolls it back on Undo", async () => {
  await withCockpit("gtm", async url => {
    const base = await read<TopicView>(url, "/topics/paid");
    await act(url, { type: "message.send", threadId: "topic:partnerships", text: "Change the goal to 4 partners by 20 December." });
    const queue = await read<{ items: DecisionView[] }>(url, "/decisions");
    const proposal = queue.items.find(item => item.goalChange);
    if (!proposal) throw new Error("Missing goal proposal");
    const result = await act(url, { type: "decision.approve", decisionId: proposal.id });
    expect(result.events).toContainEqual(expect.objectContaining({ type: "topic.changed", topicId: "paid" }));
    const paid = await read<TopicView>(url, "/topics/paid");
    expect(paid.appliedGoalChanges).toContainEqual(proposal.goalChange);
    // a goal's deadline never moves a report: Paid's next report is still due when its own schedule says
    expect(proposal.goalChange?.deadlineAt).toBeTruthy();
    expect(paid.status?.nextReportAt).toBe(base.status?.nextReportAt);
    expect(paid.status?.nextReportAt).not.toBe(proposal.goalChange?.deadlineAt);
    expect(paid.goal?.target).toBe(base.goal?.target);
    await act(url, { type: "decision.undo", decisionId: proposal.id });
    expect((await read<TopicView>(url, "/topics/paid")).appliedGoalChanges).toEqual([]);
  });
});

it("serves the illustrated case only inside its own decision in both modules", async () => {
  for (const module of ["dev", "gtm"] as const) await withCockpit(module, async url => {
    const view = await read<DecisionView>(url, "/decisions/d1");
    const examples = (view.blocks ?? []).slice(-2);
    expect(examples).toMatchObject([{ kind: "picture" }, { kind: "comparison", today: { kind: "picture" }, after: { kind: "picture" } }]);
    const picture = examples[0]!;
    if (picture.kind !== "picture") throw new Error("expected a picture");
    const path = "/decisions/d1/pictures/" + picture.id;
    const get = await fetch(url + path);
    expect(get.headers.get("content-type")).toBe("image/png");
    expect((await get.arrayBuffer()).byteLength).toBeLessThan(20000);
    expect((await fetch(url + path, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(url + path.replace("/d1/", "/d2/"))).status).toBe(404);
  });
});

it.each(["dev", "gtm"] as const)("shows a complete owner task in %s", async module => {
  await withCockpit(module, async url => {
    const path = "/decisions/sample-owner-task--v1";
    const view = await read<DecisionView>(url, path);
    expect(view).toMatchObject({
      need: "task", doneLabel: "I called", minutes: 3, options: [], context: null,
      sections: [{ title: "Why only you" }, { title: "Steps" }, { title: "If you do nothing" }],
      blocks: expect.arrayContaining([expect.objectContaining({ kind: "copy", title: "Pickup note" })]),
    });
    if (module === "gtm") {
      const picture = view.blocks?.find(block => block.kind === "picture");
      if (picture?.kind !== "picture") throw new Error("expected a task picture");
      expect((await fetch(url + path + "/pictures/" + picture.id)).headers.get("content-type")).toBe("image/png");
    }
  });
});
