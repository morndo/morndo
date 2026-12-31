import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "@morndo/node-ops";
import { afterEach, expect, it, vi } from "vitest";
import { formatSessionLaneId, managerEchoId } from "@morndo/protocol";
import type { ThreadView } from "@morndo/cockpit-api";
import { ObservationService } from "../src/application/observation-service.ts";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import { lastLaneRead } from "../src/application/manager-chat.ts";
import { pruneOnce } from "../src/application/retention.ts";
import { SendInDoubt, type SendOutcome } from "../src/application/ports.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, openFeed, signedCookie } from "./helpers/cockpit.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { frames, get, heard, send, type Owner } from "./helpers/prefs.ts";
import { fleetRig } from "./helpers/hub-mode.ts";
import { localNode, memoryBackend } from "./helpers/fake-fleet.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

const relay = formatSessionLaneId("birch", "maple-session");
const thread = (id: string) => "lane:" + cockpitLaneId(id);
const ash = thread("%3");
const elm = thread("%4");
const path = (id = ash) => "/threads/" + id;
async function read(who: Owner, id = ash, query = "") {
  const result = await get(who, path(id) + query);
  return expectContract<ThreadView>("ThreadView", result.status, result.body);
}
function post(who: Owner, key = "ash-one", extra = {}, threadId = ash) {
  return send(who, { type: "message.send", threadId, text: "Check the grove.", ...extra }, key);
}

const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of clean.splice(0)) await close();
});

async function grove(copy = Promise.resolve()) {
  let time = Date.now();
  const now = () => time;
  const logs = new Map<string, Buffer>();
  let sessionId = "ash-session";
  let currentName = "ash";
  let offline = false;
  let conflict = false;
  let gone = false;
  let inventory = true;
  let count = 0;
  const add = (words: string, type = "assistant", extra = {}, session = sessionId) => {
    const content = type === "assistant" ? [{ type: "text", text: words }] : words;
    const line = { uuid: "turn-" + ++count, type, timestamp: new Date(time + count).toISOString(), message: { content }, ...extra };
    logs.set(session, Buffer.concat([logs.get(session) ?? Buffer.alloc(0), Buffer.from(JSON.stringify(line) + "\n")]));
  };
  const log = (id: string) => logs.get(id) ?? Buffer.alloc(0);
  const size = vi.fn(async (id: string): Promise<number | null> => log(id).length);
  const readBytes = vi.fn(async (id: string, offset: number, max: number) =>
    ({ bytes: log(id).subarray(offset, offset + max), eof: offset + max >= log(id).length }));
  const observation = new ObservationService({
    listWorkers: async () => ["manager", currentName, "elm", "maple"].map((name, i) => ({
      id: i === 3 ? relay : gone && i === 1 ? "%7" : "%" + (2 + i), name, location: "Grove", node: "birch", offline, conflict,
      ...(i === 3 ? { session: { engine: "claude" as const, host: "birch", sessionId: "maple-session", state: "running" as const, pending: 0, asks: [] } } : {}),
    })),
    captureMany: async () => new Map(),
  }, 60_000, now, {
    sessions: { byPane: async () => new Map<string, SessionInfo>(["manager-session", inventory ? sessionId : "", "elm-session"].map((id, i) => {
      const pane = "%" + (2 + i);
      return [pane, { sessionId: id, name: null, pane, cwd: "/example/grove", version: null, pid: 40 + i, status: null }] as const;
    }).filter(([, info]) => !!info.sessionId)) },
    files: { register: async () => { await copy; return { id: "tree-picture", size: 12 }; } },
    transcripts: {
      size, read: readBytes,
      locate: async (id, needle) => {
        const at = log(id).indexOf(needle);
        return at < 0 ? null : log(id).lastIndexOf(10, at) + 1;
      },
    },
  });
  const typed = vi.fn(async (_pane: string, _words: string, _key: string, _name?: string): Promise<SendOutcome> =>
    ({ problem: null, typedAt: time }));
  const dir = mkdtempSync(join(tmpdir(), "grove-test-"));
  const start = async () => {
    await observation.poll();
    return startInProcessHub({ now, dataDir: dir, observation,
      steering: store => new SteeringService(store, { send: typed }, now, undefined, null, undefined,
        id => id === "%3" ? currentName : observation.nameOf(id), undefined, null, null, () => "%2") });
  };
  let hub = await start();
  clean.push(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
  const who = { hub, cookie: await signedCookie(hub) };
  return {
    who, observation, typed, add, size, readBytes,
    clear() { logs.clear(); },
    async loseSession() { sessionId = ""; time += 11_000; await observation.poll(); },
    inventory(known: boolean) { inventory = known; },
    async roster(state: "offline" | "conflict" | "gone" | "up") {
      gone = state === "gone";
      offline = state === "offline";
      conflict = state === "conflict";
      await observation.poll();
    },
    async retitle() { currentName = "cedar"; await observation.poll(); },
    advance(ms: number) { time += ms; },
    rename() { currentName = "cedar"; },
    async replace(poll = true) {
      sessionId = "cedar-session";
      time += 11_000;
      if (poll) await observation.poll();
    },
    async restart() { await hub.close(); hub = await start(); who.hub = hub; },
  };
}

it("pages a lane with its own author and folded tool names, binding cursors to lane and session", async () => {
  const g = await grove();
  g.add("First turn.");
  g.add("DB_PASSWORD=sample-hidden-value");
  g.add("", "assistant", { message: { content: [
    { type: "tool_use", id: "tree-call", name: "Lookup", input: { query: "sample-hidden-value" } },
  ] } });
  g.add("", "user", { message: { content: [{ type: "tool_result", tool_use_id: "tree-call", content: "sample-hidden-value" }] } });
  await g.observation.poll();
  const page = await read(g.who, ash, "?limit=1");
  expect(page).toMatchObject({ id: ash, scope: "lane", title: "ash", placeholder: "Message ash", sub: null, messages: [
    { author: { kind: "agent", id: cockpitLaneId("%3"), name: "ash" }, text: "DB_PASSWORD=[redacted]" },
    { notes: [{ sender: "ash", text: "Lookup" }] },
  ] });
  expect(JSON.stringify(page)).not.toContain("sample-hidden-value");
  expect(page.nextCursor).toBeTruthy();
  const query = "?cursor=" + encodeURIComponent(page.nextCursor!);
  expect((await read(g.who, ash, query)).messages.map(m => m.text)).toEqual(["First turn."]);
  expect((await get(g.who, path(elm) + query)).status).toBe(400);
  await g.replace();
  expect((await get(g.who, path() + query)).status).toBe(400);
});

it("shows the agent question with key material removed", async () => {
  const g = await grove();
  g.add("", "assistant", { message: { content: [
    { type: "tool_use", id: "tree-ask", name: "AskUserQuestion", input: { questions: [{ question: "Choose a tree. DB_PASSWORD=sample-hidden-value" }] } },
  ] } });
  await g.observation.poll();
  const view = await read(g.who);
  expect(JSON.stringify(view)).not.toContain("sample-hidden-value");
  expect(view.messages).toMatchObject([{ text: "Choose a tree. DB_PASSWORD=[redacted]", author: { name: "ash" } }]);
});

it("links the agent file and redacts its caption", async () => {
  const copy = Promise.withResolvers<void>();
  const g = await grove(copy.promise);
  const feed = await openFeed(g.who.hub, "/api/cockpit/feed", g.who.cookie);
  try {
    await read(g.who);
    g.add("", "assistant", { message: { content: [
      { type: "tool_use", id: "tree-copy", name: "Bash", input: { command: 'lanes sendfile /example/elm.png "Tree view. DB_PASSWORD=sample-hidden-value"' } },
    ] } });
    g.add("", "user", { message: { content: [{ type: "tool_result", tool_use_id: "tree-copy", content: "sent /example/elm.png" }] } });
    await g.observation.poll();
    await heard(feed, 1, ["thread.changed"]);
    expect((await read(g.who)).messages.at(-1)?.attachment).toBeNull();
    copy.resolve();
    await heard(feed, 2, ["thread.changed"]);
    const view = await read(g.who);
    expect(JSON.stringify(view)).not.toContain("sample-hidden-value");
    expect(view.messages).toMatchObject([
      { notes: [{ text: "Bash" }] },
      { text: "elm.png — Tree view. DB_PASSWORD=[redacted]", attachment: { name: "elm.png", url: expect.stringContaining("tree-picture") } },
    ]);
  } finally { copy.resolve(); feed.ws.terminate(); }
});

it("only the owner can open a known window thread and the Manager has no lane alias", async () => {
  const { who, typed } = await grove();
  expect((await get(who, path())).status).toBe(200);
  const member = await makeFixtureMember(who.hub, "active");
  const other = { hub: who.hub, cookie: member.cookie };
  const missing = await get(who, path(thread("%90")));
  expect(missing.status).toBe(404);
  expect(await get(other, path())).toEqual(missing);
  expect(await get(who, path(thread("%2")))).toEqual(missing);
  expect((await post(other)).status).toBeGreaterThanOrEqual(400);
  expect(typed).not.toHaveBeenCalled();
});

it("points structured agents to their own page and refuses typing", async () => {
  const { who, typed } = await grove();
  expect(await read(who, thread(relay))).toMatchObject({ messages: [], sub: "This agent's conversation is on its own page." });
  expect((await post(who, "relay-one", {}, thread(relay))).status).toBe(400);
  expect(typed).not.toHaveBeenCalled();
});

it("types once with the present name and joins the marked echo after restart", async () => {
  const g = await grove();
  await read(g.who);
  const first = await post(g.who);
  expect(first).toMatchObject({ status: 200, body: { message: { delivery: { state: "waiting" } } } });
  expect(await post(g.who)).toEqual(first);
  expect((await post(g.who, "ash-one", { text: "Different words." })).status).toBe(409);
  expect(g.typed.mock.calls[0]).toEqual(["%3", expect.any(String), expect.any(String), "ash", "ash-session"]);
  const words = g.typed.mock.calls[0]![1];
  expect(managerEchoId(words)).toBeTruthy();
  await g.restart();
  expect(await post(g.who)).toEqual(first);
  g.add(words, "user");
  await g.observation.poll();
  expect((await read(g.who)).messages).toMatchObject([{ text: "Check the grove.", delivery: { state: "arrived" } }]);
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("refuses a renamed window before typing", async () => {
  const g = await grove();
  expect((await read(g.who)).title).toBe("ash");
  g.rename();
  expect((await post(g.who)).body).toMatchObject({ message: { delivery: { state: "failed" } } });
  expect(g.typed).not.toHaveBeenCalled();
});

it("retries a known refusal in place with the original words", async () => {
  const g = await grove();
  await read(g.who);
  g.typed.mockResolvedValueOnce({ problem: "draft_present", typedAt: Date.now() });
  await post(g.who);
  const [failed] = (await read(g.who)).messages;
  const retry = await post(g.who, "ash-again", { retryMessageId: failed!.id, text: "Other words." });
  expect(retry.body).toMatchObject({ message: { id: failed!.id, text: "Check the grove.", delivery: { state: "waiting" } } });
  expect(g.typed.mock.calls[1]?.[1]).toContain("Check the grove.");
  expect((await read(g.who)).messages).toHaveLength(1);
});

it.each([true, false])("a menu fails immediately and retry checks the session (polled %s)", async polled => {
  const g = await grove();
  await read(g.who);
  g.typed.mockResolvedValueOnce({ problem: "menu_open", typedAt: Date.now() });
  await post(g.who);
  const [failed] = (await read(g.who)).messages;
  expect(failed?.delivery).toMatchObject({ state: "failed", reason: "The agent’s window has a menu open." });
  await g.replace(polled);
  const retry = await post(g.who, "ash-retry", { retryMessageId: failed!.id });
  expect(retry).toMatchObject({ status: 400, body: { detail: "This agent has started a new conversation. Read it before you send." } });
  expect(g.typed).toHaveBeenCalledTimes(1);
  await g.observation.poll();
  expect((await read(g.who)).messages).toMatchObject([
    { id: failed!.id, text: "Check the grove.", delivery: { state: "failed", reason: changed } },
  ]);
  const again = await post(g.who, "ash-cleared", { retryMessageId: failed!.id });
  expect(again.status).toBe(200);
  expect(g.typed).toHaveBeenCalledTimes(2);
});

it("a lost reply stays uncertain and another session cannot settle it", async () => {
  const g = await grove();
  await read(g.who);
  g.typed.mockRejectedValueOnce(new SendInDoubt(null, "No reply."));
  const first = await post(g.who);
  expect(first.body).toMatchObject({ message: { delivery: { state: "uncertain" } } });
  expect(await post(g.who)).toEqual(first);
  await g.replace();
  g.add(g.typed.mock.calls[0]![1], "user");
  await g.observation.poll();
  const messages = (await read(g.who)).messages;
  expect(messages).toMatchObject([{ text: "Check the grove.", author: { name: "You" } }]);
  expect(messages[0]?.delivery).toBeFalsy();
  expect(await post(g.who)).toEqual(first);
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("keeps a bare slash in the agent window", async () => {
  const { who, typed } = await grove();
  expect((await post(who, "ash-slash", { text: "/" })).status).toBe(400);
  expect(typed).not.toHaveBeenCalled();
});

it("requires a passkey and refuses commands and other destinations", async () => {
  const g = await grove();
  await read(g.who);
  expect((await post(g.who, "ash-valid")).status).toBe(200);
  for (const [i, extra] of [{ text: "/clear" }, { recipientId: "p11" }, { stage: "grove" }, { uploadIds: ["tree-file"] }].entries()) {
    expect((await post(g.who, "ash-bad-" + i, extra)).status).toBe(400);
  }
  g.advance(3_600_000);
  expect(await post(g.who)).toMatchObject({ status: 403, body: { code: "step_up_required" } });
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("isolates two windows and a legacy Manager row and ages all three out", async () => {
  const { who } = await grove();
  const store = who.hub.store;
  const key = "manager.chat.message.m123";
  const row = { id: "m123", receipt: "1".repeat(32), endpoint: "grove-device", request: "old-send",
    at: Date.now(), attemptedAt: Date.now(), text: "Old grove.", uploads: [],
    delivery: { state: "failed", at: null, reason: "Pane missing.", echoId: null } };
  store.saveSetting(key, store.seals.seal(JSON.stringify(row), { table: "settings", row: key, column: "value" }));
  await Promise.all([read(who), read(who, elm)]);
  await Promise.all([post(who), post(who, "elm-one", { text: "Check elm." }, elm)]);
  const texts = async (id: string) => (await read(who, id)).messages.map(m => m.text);
  expect(await texts(ash)).toEqual(["Check the grove."]);
  expect(await texts(elm)).toEqual(["Check elm."]);
  expect(await texts("manager")).toEqual(["Old grove."]);
  expect(store.db.prepare("SELECT key FROM settings WHERE key GLOB 'manager.chat.*'").all()).toHaveLength(1);
  pruneOnce(store, Date.now() + 31 * 86_400_000);
  for (const id of [ash, elm, "manager"]) expect(await texts(id)).toEqual([]);
});

it("pages and signals only opened lanes and drops the kept page after ten minutes", async () => {
  const g = await grove();
  const feed = await openFeed(g.who.hub, "/api/cockpit/feed", g.who.cookie);
  const member = await makeFixtureMember(g.who.hub, "active");
  const shared = await openFeed(g.who.hub, "/api/cockpit/feed", member.cookie);
  const tail = vi.spyOn(g.observation, "managerTail");
  const changes = () => frames(feed).filter(event => event.type === "thread.changed");
  try {
    g.add("First.");
    await g.observation.poll();
    expect(tail).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
    expect((await read(g.who)).messages).toHaveLength(1);
    g.add("Second.");
    await g.observation.poll();
    expect(await heard(feed, 1, ["thread.changed"])).toMatchObject([{ threadId: ash }]);
    await post(g.who);
    await heard(feed, 2, ["thread.changed"]);
    g.advance(600_000);
    g.add("Third.");
    await g.observation.poll();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(changes()).toHaveLength(2);
    expect(frames(shared).filter(event => event.type === "thread.changed")).toEqual([]);
    expect(tail).toHaveBeenCalledTimes(1);
    await read(g.who);
    expect(tail.mock.results[1]?.value).toBeDefined();
    expect(await tail.mock.results[1]?.value).not.toBe(await tail.mock.results[0]?.value);
  } finally { feed.ws.terminate(); shared.ws.terminate(); }
});

it("a send after a rename keeps echo and reply events until the original page expires", async () => {
  const g = await grove();
  await read(g.who);
  g.advance(300_000);
  await g.retitle();
  expect((await post(g.who)).status).toBe(200);
  expect(g.typed.mock.calls[0]?.[3]).toBe("cedar");
  const feed = await openFeed(g.who.hub, "/api/cockpit/feed", g.who.cookie);
  try {
    g.add(g.typed.mock.calls[0]![1], "user");
    await g.observation.poll();
    expect(await heard(feed, 1, ["thread.changed"])).toMatchObject([{ threadId: ash }]);
    g.add("The grove is clear.");
    await g.observation.poll();
    expect(await heard(feed, 2, ["thread.changed"])).toMatchObject([{ threadId: ash }, { threadId: ash }]);
    g.advance(300_000);
    g.add("A later update.");
    await g.observation.poll();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(frames(feed).filter(event => event.type === "thread.changed")).toHaveLength(2);
  } finally { feed.ws.terminate(); }
});

it("a rename keeps the question and answer with the same receipt", async () => {
  const g = await grove();
  await read(g.who);
  await post(g.who);
  g.add(g.typed.mock.calls[0]![1], "user");
  g.add("Grove checked.");
  await g.observation.poll();
  expect((await read(g.who)).messages[0]?.delivery?.state).toBe("arrived");
  await g.retitle();
  const view = await read(g.who);
  expect(view.title).toBe("cedar");
  expect(view.messages.map(row => row.text)).toEqual(["Check the grove.", "Grove checked."]);
  expect(view.messages[0]?.delivery?.state).toBe("arrived");
});

it.each(["after restart", "expired"])("settles the live echo while the page is %s", async state => {
  const g = await grove();
  await read(g.who);
  if (state === "expired") g.advance(590_000);
  else await g.restart();
  await post(g.who);
  g.advance(20_000);
  g.add(g.typed.mock.calls[0]![1], "user");
  await g.observation.poll();
  g.clear();
  await g.restart();
  expect((await post(g.who)).body).toMatchObject({ message: { delivery: { state: "arrived" } } });
});

it.each(["offline", "conflict", "gone"] as const)("replays the original answer while %s", async state => {
  const g = await grove();
  await read(g.who);
  const first = await post(g.who);
  expect(first.status).toBe(200);
  await g.roster(state);
  if (state === "gone") expect((await get(g.who, path())).status).toBe(404);
  expect(await post(g.who)).toEqual(first);
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it.each(["offline", "conflict"] as const)("keeps a retryable failure while %s", async state => {
  const g = await grove();
  await read(g.who);
  await g.roster(state);
  if (state === "offline") {
    g.inventory(false);
    g.advance(11_000);
    await g.restart();
    expect(g.observation.session("%3")).toBeUndefined();
  }
  const first = await post(g.who);
  expect(first).toMatchObject({ status: 200, body: { message: { delivery: { state: "failed", reason: expect.stringMatching(/agent/) } } } });
  expect(g.typed).not.toHaveBeenCalled();
  g.inventory(true);
  g.advance(11_000);
  if (state === "conflict") await g.retitle();
  await g.roster("up");
  const [message] = (await read(g.who)).messages;
  expect(message).toMatchObject({ text: "Check the grove.", delivery: { state: "failed" } });
  const again = await post(g.who, "ash-online", { retryMessageId: message!.id });
  expect(again.body).toMatchObject({ message: { id: message!.id, delivery: { state: "waiting" } } });
  expect(g.typed).toHaveBeenCalledTimes(1);
  expect(g.typed.mock.calls[0]?.[3]).toBe(state === "conflict" ? "cedar" : "ash");
});

it("a window without a transcript identity refuses a new send", async () => {
  const g = await grove();
  await g.loseSession();
  expect(g.observation.session("%3")).toBeUndefined();
  await read(g.who);
  const answer = await post(g.who);
  expect(g.typed).not.toHaveBeenCalled();
  expect(answer).toMatchObject({ status: 400, body: { detail: "This agent has started a new conversation. Read it before you send." } });
});

it("the route pins a paste to the session read before a clear on the node", async () => {
  const pane = { name: "ash", cwd: "/example/grove", screen: "❯ ", sessionId: "tree-first" };
  const host = memoryBackend({ "%1": pane }, { transcripts: { "tree-first": Buffer.alloc(0) } });
  const rig = await fleetRig([localNode("birch", "aaaaaaaa", host)]);
  clean.push(() => rig.close());
  const ports = rig.ports;
  const observation = new ObservationService(ports.tmux, 60_000, Date.now, {
    sessions: ports.sessions, transcripts: ports.transcripts, nodeStates: ports.nodeStates,
  });
  await observation.poll();
  const hub = await startInProcessHub({ observation, steering: store => new SteeringService(store, ports.tmux,
    Date.now, undefined, null, undefined, id => observation.nameOf(id)) });
  clean.unshift(() => hub.close());
  const who = { hub, cookie: await signedCookie(hub) };
  const id = thread("birch.aaaaaaaa.1");
  expect((await read(who, id)).title).toBe("ash");
  pane.sessionId = "tree-next";
  const result = await post(who, "tree-send", {}, id);
  expect(rig.fleet.calls.filter(c => c.op === "pane.send").map(c => c.args)).toMatchObject([
    { expect: { sessionId: "tree-first" } },
  ]);
  expect(host.typed).toEqual([]);
  // The Mac clears its field on 200 and offers Try again on every failed row.
  // A stale destination needs a fresh read and a deliberate new send.
  expect(result).toMatchObject({ status: 400, body: {
    detail: "This agent has started a new conversation. Read it before you send.",
  } });
  expect((await read(who, id)).messages).toMatchObject([
    { text: "Check the grove.", delivery: { state: "failed", reason: changed } },
  ]);
  expect(await post(who, "tree-send", {}, id)).toEqual(result);
  expect(rig.fleet.calls.filter(c => c.op === "pane.send")).toHaveLength(1);
});


const changed = "This agent has started a new conversation. Read it before you send.";
it.each(["failed", "pending"])("an unread transcript blocks a paste until the first read recovers (%s)", async state => {
  const g = await grove();
  await read(g.who);
  await g.replace(false);
  g.add("A new plan.");
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  if (state === "failed") g.readBytes.mockRejectedValueOnce(new Error("Cannot read the grove."));
  else g.readBytes.mockImplementationOnce(async (...args) => {
    started.resolve();
    await gate.promise;
    return g.readBytes(...args);
  });
  const poll = g.observation.poll();
  if (state === "pending") await started.promise;
  else await poll;
  const feed = await openFeed(g.who.hub, "/api/cockpit/feed", g.who.cookie);
  try {
    const view = await read(g.who);
    expect.soft(view.sub).toBe("This agent’s conversation could not be loaded yet. Try again in a moment.");
    expect.soft(lastLaneRead(g.who.hub.store, ash.slice(5), Date.now())).toBe("ash-session");
    const answer = await post(g.who);
    expect.soft(answer).toMatchObject({ status: 400, body: { detail: changed } });
    expect.soft(g.typed).not.toHaveBeenCalled();
    await heard(feed, 1, ["thread.changed"]); // refusal
    gate.resolve();
    await poll;
    if (state === "failed") await g.observation.poll();
    expect((await heard(feed, 2, ["thread.changed"]))[1]).toMatchObject({ threadId: ash });
    expect((await read(g.who)).messages).toMatchObject([{ text: "A new plan." }]);
    expect((await post(g.who, "ash-ready")).status).toBe(200);
    expect(g.typed).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    await poll;
    feed.ws.terminate();
  }
});

it("a failed size check wakes the open thread even when recovery finds no transcript yet", async () => {
  const g = await grove();
  await g.replace(false);
  const size = g.size.getMockImplementation()!;
  g.size.mockImplementation(async id => {
    if (id === "cedar-session") throw new Error("Cannot reach the grove.");
    return size(id);
  });
  await g.observation.poll();
  await read(g.who);
  expect.soft(lastLaneRead(g.who.hub.store, ash.slice(5), Date.now())).toBeNull();
  const feed = await openFeed(g.who.hub, "/api/cockpit/feed", g.who.cookie);
  try {
    g.size.mockImplementation(async id => id === "cedar-session" ? null : size(id));
    await g.observation.poll();
    expect(await heard(feed, 1, ["thread.changed"])).toMatchObject([{ threadId: ash }]);
    await g.observation.poll();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(frames(feed).filter(event => event.type === "thread.changed")).toHaveLength(1);
  } finally { feed.ws.terminate(); }
});

it("a new session known to have no transcript yet allows its first send", async () => {
  const g = await grove();
  await g.replace(false);
  const size = g.size.getMockImplementation()!;
  g.size.mockImplementation(async id => id === "cedar-session" ? null : size(id));
  await g.observation.poll();
  expect(await read(g.who)).toMatchObject({ sub: null, messages: [] });
  expect((await post(g.who)).status).toBe(200);
  expect(g.typed).toHaveBeenCalledTimes(1);
  expect(g.typed.mock.calls[0]?.at(4)).toBe("cedar-session");
});

it.each(["expired", "restart"])("a read stays bound to its session after %s", async state => {
  const g = await grove();
  await read(g.who);
  g.advance(660_000);
  if (state === "restart") await g.restart();
  await g.replace();
  const who = { hub: g.who.hub, cookie: await signedCookie(g.who.hub) };
  const feed = await openFeed(who.hub, "/api/cockpit/feed", who.cookie);
  try {
    const answer = await post(who);
    expect(g.typed).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ status: 400, body: { detail: changed } });
    expect(await heard(feed, 1, ["thread.changed"])).toMatchObject([{ threadId: ash }]);
    await read(who);
    expect((await post(who, "ash-read")).status).toBe(200);
    expect(g.typed).toHaveBeenCalledTimes(1);
    expect(g.typed.mock.calls[0]?.at(4)).toBe("cedar-session");
  } finally { feed.ws.terminate(); }
});

it("a window nobody opened cannot receive the owner's words", async () => {
  const g = await grove();
  expect(await post(g.who)).toMatchObject({ status: 400, body: { detail: changed } });
  expect(g.typed).not.toHaveBeenCalled();
});

it("an offline window without a prior read keeps the words in the draft", async () => {
  const g = await grove();
  await g.roster("offline");
  g.advance(11_000);
  g.inventory(false);
  await g.restart();
  expect(await post(g.who)).toMatchObject({ status: 400, body: { detail: changed } });
});

it("the latest read belongs to the owner across devices and renews for thirty days", async () => {
  const g = await grove();
  await read(g.who);
  const other = { hub: g.who.hub, cookie: await signedCookie(g.who.hub) };
  expect((await post(other)).status).toBe(200);
  const store = other.hub.store;
  const reads = () => store.db.prepare("SELECT key FROM settings WHERE key GLOB 'lane.chat.read.*'").all();
  expect(reads()).toHaveLength(1);
  g.advance(86_400_000);
  other.cookie = await signedCookie(g.who.hub);
  await read(other);
  pruneOnce(store, Date.now() + 30.5 * 86_400_000);
  expect(reads()).toHaveLength(1);
  pruneOnce(store, Date.now() + 32 * 86_400_000);
  expect(reads()).toEqual([]);
});

it("a refused retry survives a stale session and uses the next read", async () => {
  const g = await grove();
  await read(g.who);
  g.typed.mockResolvedValueOnce({ problem: "menu_open", typedAt: Date.now() });
  await post(g.who);
  const [failed] = (await read(g.who)).messages;
  const retryMessageId = failed!.id;
  g.typed.mockResolvedValueOnce({ problem: "session_changed", typedAt: 0 });
  expect(await post(g.who, "ash-stale", { retryMessageId })).toMatchObject({ status: 400, body: { detail: changed } });
  await g.replace();
  expect((await read(g.who)).messages).toMatchObject([
    { id: retryMessageId, text: "Check the grove.", delivery: { state: "failed", reason: changed } },
  ]);
  expect((await post(g.who, "ash-fresh", { retryMessageId })).body).toMatchObject({ message: { id: retryMessageId, delivery: { state: "waiting" } } });
  expect(g.typed.mock.calls.map(call => call.at(4))).toEqual(["ash-session", "ash-session", "cedar-session"]);
});

it("a rename keeps waiting words visible and accepts their marked echo", async () => {
  const g = await grove();
  await read(g.who);
  await post(g.who);
  await g.retitle();
  expect((await read(g.who)).messages[0]?.delivery?.state).toBe("waiting");
  g.add(g.typed.mock.calls[0]![1], "user");
  await g.observation.poll();
  expect((await read(g.who)).messages).toMatchObject([{ delivery: { state: "arrived" } }]);
});

it("a replay and an older page cannot renew the owner's read", async () => {
  const g = await grove();
  g.add("First.");
  g.add("Second.");
  await g.observation.poll();
  const newest = await read(g.who, ash, "?limit=1");
  expect((await post(g.who)).status).toBe(200);
  g.advance(86_400_000);
  g.who.cookie = await signedCookie(g.who.hub);
  await read(g.who, ash, "?cursor=" + encodeURIComponent(newest.nextCursor!));
  expect((await post(g.who)).status).toBe(200);
  pruneOnce(g.who.hub.store, Date.now() + 30.5 * 86_400_000);
  expect(await post(g.who, "ash-expired")).toMatchObject({ status: 400, body: { detail: changed } });
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("a newest page with a known session counts even while offline", async () => {
  const g = await grove();
  await g.roster("offline");
  expect(g.observation.session("%3")?.sessionId).toBe("ash-session");
  await read(g.who);
  const answer = await post(g.who);
  expect(answer).toMatchObject({ status: 200, body: { message: { delivery: { state: "failed" } } } });
  expect(g.typed).not.toHaveBeenCalled();
});

it("a thirty-day-old read expires even before the daily cleanup", async () => {
  const g = await grove();
  await read(g.who);
  g.advance(31 * 86_400_000);
  g.who.cookie = await signedCookie(g.who.hub);
  expect(await post(g.who)).toMatchObject({ status: 400, body: { detail: changed } });
  expect(g.typed).not.toHaveBeenCalled();
});

it("binds the first read of an old empty transcript to its session", async () => {
  const g = await grove();
  g.advance(31 * 86_400_000);
  await g.observation.poll();
  g.who.cookie = await signedCookie(g.who.hub);
  expect(await read(g.who)).toMatchObject({ messages: [], nextCursor: null });
  expect(g.size).toHaveResolvedWith(0);
  expect((await post(g.who)).status).toBe(200);
  expect(g.typed).toHaveBeenCalledTimes(1);
  expect(g.typed.mock.calls[0]?.at(4)).toBe("ash-session");
});
