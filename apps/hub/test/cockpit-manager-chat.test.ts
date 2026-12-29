import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ThreadView } from "@morndo/cockpit-api";
import { ObservationService } from "../src/application/observation-service.ts";
import { SendInDoubt, type SendOutcome } from "../src/application/ports.ts";
import { SteeringService } from "../src/application/steering-service.ts";
import { expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { heard } from "./helpers/prefs.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let hub: InProcessHub | undefined;
let dir: string | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const pane = "%8";
const clock = () => Date.now();
function conversation() {
  let bytes = Buffer.alloc(0);
  let count = 0;
  return {
    add(type: "user" | "assistant", words: string, extra: Record<string, unknown> = {}) {
      const content = type === "assistant" ? [{ type: "text", text: words }] : words;
      const line = { uuid: `line-${++count}`, type, timestamp: new Date(clock() + count).toISOString(), message: { content }, ...extra };
      bytes = Buffer.concat([bytes, Buffer.from(JSON.stringify(line) + "\n")]);
    },
    observe() {
      return new ObservationService({
        listWorkers: async () => [{ id: pane, name: "manager", location: "Orchard", node: "spruce", offline: false }],
        captureMany: async () => new Map([[pane, "❯ "]]),
      }, 60_000, clock, {
        sessions: { byPane: async () => new Map([[pane, { sessionId: "orchard-session", name: null, pane, cwd: "/example/orchard", version: null, pid: 24, status: null }]]) },
        transcripts: {
          size: async () => bytes.length,
          read: async (_id, offset, max) => ({ bytes: bytes.subarray(offset, offset + max), eof: offset + max >= bytes.length }),
          locate: async (_id, needle) => { const at = bytes.indexOf(needle); return at < 0 ? null : at; },
        },
      });
    },
  };
}

async function start(observation?: ObservationService, type?: (words: string) => Promise<SendOutcome>) {
  await observation?.poll();
  hub = await startInProcessHub({
    ...(dir ? { dataDir: dir } : {}),
    ...(observation ? { observation } : {}),
    ...(type ? { steering: store => new SteeringService(store, { send: async (_pane, words) => type(words) },
      clock, undefined, null, undefined, undefined, undefined, null, null, () => pane) } : {}),
  });
  return { hub, cookie: await signedCookie(hub) };
}

async function thread(who: { hub: InProcessHub; cookie: string }, id = "manager") {
  const result = await readCockpit(who.hub, `/api/cockpit/threads/${id}`, who.cookie);
  return expectContract<ThreadView>("ThreadView", result.status, result.body);
}

function send(who: { hub: InProcessHub; cookie: string }, key: string, text: string, threadId = "manager") {
  return readCockpit(who.hub, "/api/cockpit/actions", who.cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ type: "message.send", threadId, text }),
  });
}

it("manager_thread_serves_the_window_conversation_to_the_owner_only", async () => {
  const log = conversation();
  log.add("user", "Check the orchard.");
  log.add("assistant", "The gate is ready.");
  const observation = log.observe();
  const who = await start(observation);
  const member = await makeFixtureMember(who.hub, "active");
  const manager = await thread(who);
  expect(manager.messages.map(item => item.text)).toEqual(["Check the orchard.", "The gate is ready."]);
  expect((await thread(who, "general")).messages).toEqual(manager.messages);
  for (const id of ["manager", "general"]) {
    expect((await readCockpit(who.hub, `/api/cockpit/threads/${id}`, member.cookie)).status).toBe(404);
  }
  expect((await send({ hub: who.hub, cookie: member.cookie }, "member-one", "Open the gate.")).status).toBeGreaterThanOrEqual(400);
  expect((await send(who, "topic-one", "Open the gate.", "topic:orchard")).status).toBeGreaterThanOrEqual(400);
  const feed = await openFeed(who.hub, "/api/cockpit/feed", who.cookie);
  try {
    log.add("assistant", "The latch is ready.");
    log.add("assistant", "The gate is open.");
    await observation.poll();
    const changes = await heard(feed, 2, ["thread.changed"]);
    expect(changes.map(item => "threadId" in item ? item.threadId : null).sort()).toEqual(["general", "manager"]);
  } finally { feed.ws.terminate(); }
});

it("same_words_twice_and_from_a_peer_stay_three_rows", async () => {
  const log = conversation();
  const said = "Check the orchard.";
  log.add("user", said);
  log.add("user", said, { origin: { kind: "human" } });
  log.add("user", `<cross-session-message from-name="Forge">${said}</cross-session-message>`, { origin: { kind: "peer" } });
  const result = await thread(await start(log.observe()));
  expect(result.messages).toHaveLength(3);
  expect(new Set(result.messages.map(item => item.id)).size).toBe(3);
  expect(result.messages.map(item => item.text)).toEqual([said, said, "1 note between agents"]);
  expect(result.messages[2]).toMatchObject({ notes: [{ sender: "Forge", kind: "peer", text: said }] });
});

it("a_send_from_the_app_reaches_the_managers_window_once", async () => {
  dir = mkdtempSync(join(tmpdir(), "morndo-thread-test-"));
  const log = conversation();
  const typed: string[] = [];
  const type = async (words: string): Promise<SendOutcome> => {
    typed.push(words);
    return { problem: null, typedAt: clock() };
  };
  const who = await start(log.observe(), type);
  expect((await send(who, "orchard-one", "Count the trees.", "general")).status).toBe(200);
  expect(typed).toHaveLength(1);
  const waiting = (await thread(who)).messages[0];
  expect(waiting).toMatchObject({ text: "Count the trees.", delivery: { state: "waiting" } });
  await who.hub.close();
  hub = undefined;
  log.add("user", typed[0]!);
  log.add("assistant", "There are twelve trees.");
  const second = await start(log.observe(), type);
  expect((await send({ hub: second.hub, cookie: who.cookie }, "orchard-one", "Count the trees.", "general")).status).toBe(200);
  expect(typed).toHaveLength(1);
  const messages = (await thread(second)).messages;
  expect(messages.map(item => item.text)).toEqual(["Count the trees.", "There are twelve trees."]);
  expect(messages[0]).toMatchObject({ id: waiting?.id, delivery: { state: "arrived", at: expect.any(String) } });
});

it("notes_between_agents_fold_with_their_count_and_text", async () => {
  const log = conversation();
  log.add("assistant", "I will check.");
  log.add("user", "[lane-event] A report from Forge.");
  log.add("user", "[brief-timer] File the brief.");
  log.add("assistant", "The gate is ready.");
  const result = await thread(await start(log.observe()));
  expect(result.messages.map(item => item.text)).toEqual(["I will check.", "2 notes between agents", "The gate is ready."]);
  expect(result.messages[1]).toMatchObject({ notes: [
    { sender: "Fleet", kind: "lane-event", at: expect.any(String), text: "[lane-event] A report from Forge." },
    { sender: "brief-timer", kind: "system", at: expect.any(String), text: "[brief-timer] File the brief." },
  ] });
});

it("an_unknown_entry_stays_a_message", async () => {
  const log = conversation();
  log.add("user", "[orchard-unknown] This looks like a notice.");
  const result = await thread(await start(log.observe()));
  expect(result.messages.map(item => item.text)).toEqual(["[orchard-unknown] This looks like a notice."]);
  expect(result.messages[0]).not.toHaveProperty("notes");
});

it("an_uncertain_send_is_not_repeated", async () => {
  const log = conversation();
  let attempts = 0;
  const who = await start(log.observe(), async () => {
    attempts++;
    throw new SendInDoubt(null, "No reply from the pane.");
  });
  const first = await send(who, "orchard-one", "Open the gate.");
  const repeat = await send(who, "orchard-one", "Open the gate.");
  expect(repeat).toEqual(first);
  expect(attempts).toBe(1);
  expect((await thread(who)).messages).toMatchObject([{ text: "Open the gate.", delivery: { state: "uncertain" } }]);
});

it("no_manager_is_an_empty_thread", async () => {
  const who = await start();
  for (const id of ["manager", "general"]) {
    const view = await thread(who, id);
    expect(view.sub).toBe("The Manager is not running.");
    expect(view.messages).toEqual([]);
    expect(view.nextCursor).toBeNull();
  }
});
