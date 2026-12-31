import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatSessionLaneId, managerEchoId } from "@morndo/protocol";
import type { ThreadView } from "@morndo/cockpit-api";
import { ObservationService } from "../src/application/observation-service.ts";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import { pruneOnce } from "../src/application/retention.ts";
import { SendInDoubt, type SendOutcome } from "../src/application/ports.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, openFeed, signedCookie } from "./helpers/cockpit.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { frames, get, heard, send, type Owner } from "./helpers/prefs.ts";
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

async function grove() {
  let time = Date.now();
  const now = () => time;
  const logs = new Map<string, Buffer>();
  let sessionId = "ash-session";
  let currentName = "ash";
  let count = 0;
  const add = (words: string, type = "assistant", extra = {}, session = sessionId) => {
    const content = type === "assistant" ? [{ type: "text", text: words }] : words;
    const line = { uuid: "turn-" + ++count, type, timestamp: new Date(time + count).toISOString(), message: { content }, ...extra };
    logs.set(session, Buffer.concat([logs.get(session) ?? Buffer.alloc(0), Buffer.from(JSON.stringify(line) + "\n")]));
  };
  const log = (id: string) => logs.get(id) ?? Buffer.alloc(0);
  const observation = new ObservationService({
    listWorkers: async () => ["manager", "ash", "elm", "maple"].map((name, i) => ({
      id: i === 3 ? relay : "%" + (2 + i), name, location: "Grove", node: "birch", offline: false,
      ...(i === 3 ? { session: { engine: "claude" as const, host: "birch", sessionId: "maple-session", state: "running" as const, pending: 0, asks: [] } } : {}),
    })),
    captureMany: async () => new Map(),
  }, 60_000, now, {
    sessions: { byPane: async () => new Map(["manager-session", sessionId, "elm-session"].map((id, i) => {
      const pane = "%" + (2 + i);
      return [pane, { sessionId: id, name: null, pane, cwd: "/example/grove", version: null, pid: 40 + i, status: null }];
    })) },
    transcripts: {
      size: async id => log(id).length,
      read: async (id, offset, max) => ({ bytes: log(id).subarray(offset, offset + max), eof: offset + max >= log(id).length }),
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
    who, observation, typed, add,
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

it("keeps the question tool input out of lane notes too", async () => {
  const g = await grove();
  g.add("", "assistant", { message: { content: [
    { type: "tool_use", id: "tree-ask", name: "AskUserQuestion", input: { questions: [{ question: "Private tool argument." }] } },
  ] } });
  await g.observation.poll();
  const view = await read(g.who);
  expect(JSON.stringify(view)).not.toContain("Private tool argument.");
  expect(view.messages).toMatchObject([{ notes: [{ text: "AskUserQuestion" }] }]);
});

it("keeps a sendfile tool result and its caption inside the hub", async () => {
  const g = await grove();
  g.add("", "assistant", { message: { content: [
    { type: "tool_use", id: "tree-copy", name: "Bash", input: { command: 'lanes sendfile /example/elm.png "Private caption."' } },
  ] } });
  g.add("", "user", { message: { content: [{ type: "tool_result", tool_use_id: "tree-copy", content: "sent /example/elm.png" }] } });
  await g.observation.poll();
  const view = await read(g.who);
  expect(JSON.stringify(view)).not.toContain("Private caption.");
  expect(view.messages).toMatchObject([{ notes: [{ text: "Bash" }] }]);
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
  const first = await post(g.who);
  expect(first).toMatchObject({ status: 200, body: { message: { delivery: { state: "waiting" } } } });
  expect(await post(g.who)).toEqual(first);
  expect((await post(g.who, "ash-one", { text: "Different words." })).status).toBe(409);
  expect(g.typed.mock.calls[0]).toEqual(["%3", expect.any(String), expect.any(String), "ash"]);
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
  g.typed.mockResolvedValueOnce({ problem: "menu_open", typedAt: Date.now() });
  await post(g.who);
  const [failed] = (await read(g.who)).messages;
  expect(failed?.delivery).toMatchObject({ state: "failed", reason: "The agent’s window has a menu open." });
  await g.replace(polled);
  const retry = await post(g.who, "ash-retry", { retryMessageId: failed!.id });
  expect(retry).toMatchObject({ status: 400, body: { detail: "This agent has started a new conversation. Read it before you send." } });
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("a lost reply stays uncertain and another session cannot settle it", async () => {
  const g = await grove();
  g.typed.mockRejectedValueOnce(new SendInDoubt(null, "No reply."));
  const first = await post(g.who);
  expect(first.body).toMatchObject({ message: { delivery: { state: "uncertain" } } });
  expect(await post(g.who)).toEqual(first);
  await g.replace();
  g.add(g.typed.mock.calls[0]![1], "user");
  await g.observation.poll();
  expect((await read(g.who)).messages).toEqual([]);
  expect(await post(g.who)).toMatchObject({ status: 400, body: { detail: "This agent has started a new conversation. Read it before you send." } });
  expect(g.typed).toHaveBeenCalledTimes(1);
});

it("keeps a bare slash in the agent window", async () => {
  const { who, typed } = await grove();
  expect((await post(who, "ash-slash", { text: "/" })).status).toBe(400);
  expect(typed).not.toHaveBeenCalled();
});

it("requires a passkey and refuses commands and other destinations", async () => {
  const g = await grove();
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
