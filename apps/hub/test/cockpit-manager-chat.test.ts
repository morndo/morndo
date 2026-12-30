import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { formatSessionLaneId, type Delivery } from "@morndo/protocol";
import type { ThreadView } from "@morndo/cockpit-api";
import { redactSessionFrame } from "../src/adapters/view-redact.ts";
import { machineTagsOf } from "../src/config.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { ManagerChat } from "../src/application/manager-chat.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { pruneOnce } from "../src/application/retention.ts";
import { SendInDoubt, type Deliveries, type SendOutcome } from "../src/application/ports.ts";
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
function conversation(files?: NonNullable<ConstructorParameters<typeof ObservationService>[3]>["files"]) {
  let bytes = Buffer.alloc(0);
  let count = 0;
  let reads = 0;
  let sizes = 0;
  let lookups = 0;
  let unavailable = false;
  let nextRead: Promise<void> | undefined;
  let sessionId = "orchard-session";
  let knownSession = true;
  return {
    reads: () => reads,
    sizes: () => sizes,
    lookups: () => lookups,
    failReads: (flag: boolean) => { unavailable = flag; },
    blockNextRead: (gate: Promise<void>) => { nextRead = gate; },
    rebuild() { bytes = Buffer.alloc(0); },
    newSession() { bytes = Buffer.alloc(0); sessionId = "spruce-session"; },
    forgetSession() { knownSession = false; },
    add(type: "user" | "assistant", words: string, extra: Record<string, unknown> = {}) {
      const content = type === "assistant" ? [{ type: "text", text: words }] : words;
      const line = { uuid: `line-${++count}`, type, timestamp: new Date(clock() + count).toISOString(), message: { content }, ...extra };
      bytes = Buffer.concat([bytes, Buffer.from(JSON.stringify(line) + "\n")]);
      return line.uuid;
    },
    observe(machineTags: ReadonlySet<string> = new Set(), now = clock) {
      return new ObservationService({
        listWorkers: async () => [{ id: pane, name: "manager", location: "Orchard", node: "spruce", offline: false }],
        captureMany: async () => new Map([[pane, "❯ "]]),
      }, 60_000, now, {
        machineTags, ...(files ? { files } : {}),
        sessions: { byPane: async () => knownSession ? new Map([[pane, { sessionId, name: null, pane, cwd: "/example/orchard", version: null, pid: 24, status: null }]]) : new Map() },
        transcripts: {
          size: async () => { sizes++; return bytes.length; },
          read: async (_id, offset, max) => {
            reads++;
            const gate = nextRead;
            nextRead = undefined;
            await gate;
            if (unavailable) throw new Error("The orchard transcript is temporarily unavailable.");
            return { bytes: bytes.subarray(offset, offset + max), eof: offset + max >= bytes.length };
          },
          locate: async (_id, needle) => {
            lookups++;
            const at = bytes.indexOf(needle);
            return at < 0 ? null : bytes.lastIndexOf(10, at) + 1;
          },
        },
      });
    },
  };
}

async function start(observation?: ObservationService, type?: (words: string) => Promise<SendOutcome>, options: Parameters<typeof startInProcessHub>[0] = {}) {
  await observation?.poll();
  hub = await startInProcessHub({
    ...options,
    ...(dir ? { dataDir: dir } : {}),
    ...(observation ? { observation } : {}),
    ...(type ? { steering: store => new SteeringService(store, { send: async (_pane, words) => type(words) },
      clock, undefined, null, undefined, undefined, undefined, null, null, () => pane) } : {}),
  });
  return { hub, cookie: await signedCookie(hub) };
}

async function thread(who: { hub: InProcessHub; cookie: string }, id = "manager", query = "") {
  const result = await readCockpit(who.hub, `/api/cockpit/threads/${id}${query}`, who.cookie);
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
  const recent = await thread(who, "manager", "?limit=1");
  expect(recent.messages.map(item => item.text)).toEqual(["The gate is ready."]);
  expect(recent.nextCursor).toBeTruthy();
  const older = await thread(who, "manager", `?limit=1&cursor=${encodeURIComponent(recent.nextCursor!)}`);
  expect(older.messages.map(item => item.text)).toEqual(["Check the orchard."]);
  expect(older.nextCursor).toBeNull();
  const feed = await openFeed(who.hub, "/api/cockpit/feed", who.cookie);
  try {
    log.add("assistant", "The latch is ready.");
    log.add("assistant", "The gate is open.");
    await observation.poll();
    const changes = await heard(feed, 2, ["thread.changed"]);
    expect(changes.map(item => "threadId" in item ? item.threadId : null).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["general", "manager"]);
  } finally { feed.ws.terminate(); }
});

it("same_words_twice_and_from_a_peer_stay_three_rows", async () => {
  const log = conversation();
  const said = "Check the orchard.";
  const observation = log.observe();
  const who = await start(observation, async words => {
    log.add("user", words, { origin: { kind: "human" } });
    return { problem: null, typedAt: clock() };
  });
  expect((await send(who, "same-one", said)).status).toBe(200);
  expect((await send(who, "same-two", said)).status).toBe(200);
  log.add("user", `<cross-session-message from-name="Forge">${said}</cross-session-message>`, { origin: { kind: "peer" } });
  await observation.poll();
  const result = await thread(who);
  expect(result.messages).toHaveLength(3);
  expect(new Set(result.messages.map(item => item.id)).size).toBe(3);
  expect(result.messages.map(item => item.text)).toEqual([said, said, "1 note between agents"]);
  expect(result.messages.slice(0, 2)).toMatchObject([
    { delivery: { state: "arrived", echoId: "line-1" } },
    { delivery: { state: "arrived", echoId: "line-2" } },
  ]);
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
  log.add("user", "[orchard-report] Checked the path.");
  log.add("assistant", "The gate is ready.");
  expect(() => machineTagsOf("[orchard-report], untidy")).toThrow("MORNDO_MACHINE_TAGS");
  const result = await thread(await start(log.observe(machineTagsOf("[orchard-report]"))));
  expect(result.messages.map(item => item.text)).toEqual(["I will check.", "3 notes between agents", "The gate is ready."]);
  expect(result.messages[1]).toMatchObject({ notes: [
    { sender: "Fleet", kind: "lane-event", at: expect.any(String), text: "[lane-event] A report from Forge." },
    { sender: "brief-timer", kind: "system", at: expect.any(String), text: "[brief-timer] File the brief." },
    { sender: "orchard-report", kind: "system", at: expect.any(String), text: "[orchard-report] Checked the path." },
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


it("tool notes contain names only and other note text is redacted before serialization", async () => {
  const values = ["orchard-demo-amber", "orchard-demo-blue", "orchard-demo-green"];
  const assignments = `DB_PASSWORD=${values[0]}\nCLIENT_SECRET="${values[1]}"\nAPI_TOKEN='${values[2]}'`;
  const log = conversation();
  log.add("assistant", "", { message: { content: [
    { type: "tool_use", id: "orchard-bash", name: "Bash", input: { command: assignments } },
    { type: "tool_use", id: "orchard-write", name: "Write", input: { content: assignments } },
  ] } });
  log.add("user", "[brief-timer] File the brief.\n" + assignments);
  const who = await start(log.observe());
  const result = await fetch(who.hub.base + "/api/cockpit/threads/manager", { headers: { cookie: `__Host-morndo=${who.cookie}` } });
  expect(result.status).toBe(200);
  const bytes = await result.text();
  for (const value of values) expect(bytes).not.toContain(value);
  expect(JSON.parse(bytes).messages[0].notes.map((note: { text: string }) => note.text)).toEqual([
    "Bash", "Write", "[brief-timer] File the brief.\nDB_PASSWORD=[redacted]\nCLIENT_SECRET=[redacted]\nAPI_TOKEN=[redacted]",
  ]);
});

it("pages count words through 400 tool calls and find the short initial tail of a long transcript", async () => {
  const log = conversation();
  log.add("user", "First orchard question.");
  for (let i = 0; i < 53; i++) log.add("assistant", `Answer ${i} ` + "x".repeat(45_000));
  for (let i = 0; i < 400; i++) log.add("assistant", "", { message: { content: [
    { type: "tool_use", id: `orchard-tool-${i}`, name: "Bash", input: {} },
  ] } });
  const who = await start(log.observe());
  const newest = await thread(who);
  expect(newest.messages.filter(row => !row.notes)).toHaveLength(50);
  expect(newest.messages.at(-1)?.text).toBe("400 notes between agents");
  const notes = newest.messages.at(-1)?.notes ?? [];
  expect(notes).toHaveLength(400);
  expect(new Set(notes.map(note => Reflect.get(note, "id"))).size).toBe(400);
  expect(Buffer.byteLength(JSON.stringify(newest))).toBeLessThanOrEqual(256 * 1024);
  expect(newest.nextCursor).toBeTruthy();
  const older = await thread(who, "manager", `?cursor=${encodeURIComponent(newest.nextCursor!)}`);
  expect(older.messages[0]?.text).toBe("First orchard question.");
  expect(older.messages).toHaveLength(4);
  expect(older.nextCursor).toBeNull();
});

it("long notes keep their count and say what was cut", async () => {
  const log = conversation();
  for (let i = 0; i < 38; i++) log.add("user", "[brief-timer] " + "🌳".repeat(4_500));
  const result = await thread(await start(log.observe()));
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(256 * 1024);
  expect(result.messages[0]?.text).toBe("38 notes between agents");
  expect(result.messages[0]?.notes).toHaveLength(38);
  for (const note of result.messages[0]?.notes ?? []) {
    expect(Buffer.byteLength(note.text)).toBeLessThanOrEqual(8 * 1024);
    expect(note.text).toMatch(/… \d+ more characters$/);
  }
});

it("refuses slash commands and oversized marked sends while keeping paths and window commands", async () => {
  const log = conversation();
  log.add("user", "<command-name>/compact</command-name>");
  const typed: string[] = [];
  const who = await start(log.observe(), async words => {
    typed.push(words);
    return { problem: null, typedAt: clock() };
  });
  const refused = await send(who, "orchard-compact", "/compact now");
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ detail: "Commands that start with / work only in the Manager's own window." });
  expect((await send(who, "orchard-path", "/orchard/gate")).status).toBe(200);
  const caller = who.hub.access.authenticate(who.cookie)!;
  const steering = new SteeringService(who.hub.store, { send: async () => { throw new Error("Oversized write"); } },
    clock, undefined, null, undefined, undefined, undefined, null, null, () => pane);
  expect(await steering.sendToManager(caller, "x".repeat(99_980), "orchard-long", [], undefined, false, undefined,
    { receipt: "1".repeat(32) })).toEqual({ ok: false, problem: "too_long" });
  expect(typed).toHaveLength(1);
  expect((await thread(who)).messages[0]).toMatchObject({ text: "/compact", author: { name: "You" } });
});

it("confirmed submissions wait fifteen minutes and late echoes still arrive", async () => {
  let now = clock();
  const log = conversation();
  const observation = log.observe();
  let typed = "";
  const who = await start(observation, async words => {
    typed = words;
    return { problem: null, typedAt: now };
  }, { now: () => now });
  await send(who, "orchard-confirmed", "Check the trees.");
  now += 14 * 60_000;
  expect((await thread(who)).messages[0]?.delivery?.state).toBe("waiting");
  now += 2 * 60_000;
  expect((await thread(who)).messages[0]?.delivery?.state).toBe("uncertain");
  log.add("user", typed);
  await observation.poll();
  expect((await thread(who)).messages[0]?.delivery?.state).toBe("arrived");
});

it("Manager file copies have separate named rows and announce their links", async () => {
  let finish: (() => void) | undefined;
  const copied = new Promise<void>(resolve => { finish = resolve; });
  const log = conversation({
    register: async (_worker, file) => {
      await copied;
      return { id: file.endsWith("gate.png") ? "orchard-gate" : "orchard-path", size: 31 };
    },
  });
  const observation = log.observe();
  const who = await start(observation);
  const feed = await openFeed(who.hub, "/api/cockpit/feed", who.cookie);
  try {
    log.add("assistant", "", { message: { content: [
      { type: "tool_use", id: "orchard-files", name: "Bash", input: { command: 'lanes sendfile /example/gate.png "Gate view"; lanes sendfile /example/path.png "Path view"' } },
    ] } });
    log.add("user", "", { message: { content: [
      { type: "tool_result", tool_use_id: "orchard-files", content: "sent /example/gate.png\nsent /example/path.png" },
    ] } });
    await observation.poll();
    await heard(feed, 2, ["thread.changed"]);
    expect((await thread(who)).messages.filter(row => !row.notes).map(row => row.text)).toEqual([
      expect.stringContaining("gate.png"), expect.stringContaining("path.png"),
    ]);
    finish?.();
    await heard(feed, 2, ["thread.changed"]);
    expect((await thread(who)).messages.filter(row => !row.notes)).toMatchObject([
      { attachment: { name: "gate.png", url: expect.stringContaining("orchard-gate") } },
      { attachment: { name: "path.png", url: expect.stringContaining("orchard-path") } },
    ]);
  } finally { finish?.(); feed.ws.terminate(); }
});

it("queue give-ups survive pruning and waiting rows survive Manager chat retention", async () => {
  const day = 86_400_000;
  let now = clock();
  let listener: ((word: Delivery) => void) | undefined;
  let queue: ManagerQueue | undefined;
  const words = new Map<string, Delivery>();
  const deliveries: Deliveries = {
    async deliver(request) {
      const delivery: Delivery = { id: request.id, node: "spruce", target: { lane: "manager" }, state: "queued", queuedAt: now, notAfter: now + day };
      words.set(request.id, delivery);
      return { ok: true, delivery };
    },
    async get(id) { return words.get(id) ?? null; },
    async cancel() { return { ok: false, unknown: true }; },
    subscribe(on) { listener = on; return () => { listener = undefined; }; },
    async stickyLanes() { return ["manager"]; },
    async laneNodeOnline() { return true; },
  };
  const who = await start(conversation().observe(), undefined, {
    now: () => now, manager: pane,
    queue: store => queue = new ManagerQueue({ store, deliveries, lane: "manager", on: true, now: () => now, pollMs: day }),
  });
  await queue?.start();
  try {
    await send(who, "orchard-queued", "Check the path.");
    await send(who, "orchard-expired", "Check the gate.");
    expect((await thread(who)).messages.map(row => row.delivery?.state)).toEqual(["waiting", "waiting"]);
    const expired = [...words.values()].find(word => word.id.endsWith("orchard-expired"))!;
    listener?.({ ...expired, state: "given_up", why: "expired" });
    who.hub.store.pruneManagerDeliveries(now + 1);
    expect((await thread(who)).messages[1]?.delivery).toMatchObject({ state: "failed", reason: "The send expired." });
    now += 31 * day;
    pruneOnce(who.hub.store, now);
    const settings = who.hub.store.db.prepare("SELECT key FROM settings WHERE key GLOB 'manager.chat.*'").all();
    expect(settings).toHaveLength(3);
  } finally { queue?.stop(); }
});


it("general points to a session Manager and the session relay keeps receipt marks out of words", async () => {
  const observation = new ObservationService({
    listWorkers: async () => [{
      id: formatSessionLaneId("spruce", "orchard-session"), name: "manager", location: "Orchard", node: "spruce", offline: false,
      session: { engine: "claude", host: "spruce", sessionId: "orchard-session", state: "running", pending: 0, asks: [] },
    }],
    captureMany: async () => new Map(),
  }, 60_000, clock);
  const who = await start(observation);
  expect(await thread(who, "general")).toMatchObject({ sub: "The Manager answers on its page.", messages: [], nextCursor: null });
  const result = redactSessionFrame({ result: { mode: "snapshot", snapshot: { items: [
    { kind: "user", text: `Check the gate. ⟨m:${"1".repeat(32)}⟩` },
  ] } } });
  expect(result).toEqual({ result: { mode: "snapshot", snapshot: { items: [{ kind: "user", text: "Check the gate." }] } } });
});

function addTools(log: ReturnType<typeof conversation>, prefix: string, count: number) {
  for (let i = 0; i < count; i++) log.add("assistant", "", { message: { content: [
    { type: "tool_use", id: `${prefix}-${i}`, name: "Bash", input: {} },
  ] } });
}

it("newest pages reuse backfill and retain messages as the live window moves", async () => {
  let now = clock();
  const log = conversation();
  log.add("user", "Check the orchard.");
  log.add("assistant", "The gate is ready.");
  addTools(log, "orchard-tool", 600);
  const observation = log.observe(new Set(), () => now);
  const who = await start(observation);
  const before = log.sizes();
  const first = await thread(who);
  expect(first.messages.map(row => row.text)).toEqual(["Check the orchard.", "The gate is ready.", "600 notes between agents"]);
  expect(log.sizes() - before).toBe(1);
  for (let i = 0; i < 20; i++) {
    addTools(log, `spruce-tool-${i}`, 1);
    await observation.poll();
    const counts = [log.reads(), log.lookups()];
    const manager = await thread(who);
    const general = await thread(who, "general");
    expect([log.reads(), log.lookups()]).toEqual(counts);
    expect(manager.messages.map(row => row.text)).toEqual(["Check the orchard.", "The gate is ready.", `${601 + i} notes between agents`]);
    expect(general.messages).toEqual(manager.messages);
  }
  const short = await thread(who, "manager", "?limit=1");
  expect(short.nextCursor).toBeTruthy();
  const earlier = await thread(who, "manager", `?cursor=${encodeURIComponent(short.nextCursor!)}`);
  expect(earlier.messages.map(row => row.text)).toEqual(["Check the orchard."]);

  log.newSession();
  log.add("assistant", "The spruce path is open.");
  addTools(log, "spruce-tool", 600);
  now += 11_000;
  await observation.poll();
  const next = await thread(who);
  expect(next.messages.map(row => row.text)).toEqual(["The spruce path is open.", "600 notes between agents"]);
  log.rebuild();
  log.add("assistant", "The spruce path was checked again.");
  await observation.poll();
  expect((await thread(who)).messages.map(row => row.text)).toEqual(["The spruce path was checked again."]);
});

it("simultaneous newest pages share a single transcript backfill", async () => {
  const log = conversation();
  log.add("assistant", "The orchard is ready.");
  addTools(log, "orchard-tool", 600);
  const who = await start(log.observe());
  let release: (() => void) | undefined;
  log.blockNextRead(new Promise<void>(resolve => { release = resolve; }));
  const counts = [log.reads(), log.sizes()];
  const manager = thread(who);
  const general = thread(who, "general");
  const together = Promise.all([manager, general]);
  try {
    await expect.poll(log.reads).toBeGreaterThan(counts[0]!);
    // Leave the first read blocked while the other HTTP request joins it.
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally { release?.(); }
  const [a, b] = await together;
  expect(a.messages).toEqual(b.messages);
  expect(log.sizes()).toBe(counts[1]! + 1);
  const after = log.reads();
  await thread(who);
  expect(log.reads()).toBe(after);
});

it("failed backfill is retried only after the cooldown", async () => {
  let now = clock();
  const log = conversation();
  log.add("assistant", "The orchard is ready.");
  addTools(log, "orchard-tool", 600);
  const who = await start(log.observe(new Set(), () => now));
  log.failReads(true);
  const before = log.reads();
  const first = await thread(who);
  expect(first.nextCursor).toBeTruthy();
  expect(log.reads()).toBe(before + 1);
  now += 29_999;
  await thread(who, "general");
  expect(log.reads()).toBe(before + 1);
  now++;
  log.failReads(false);
  expect((await thread(who)).messages[0]?.text).toBe("The orchard is ready.");
  expect(log.reads()).toBeGreaterThan(before + 1);
});

it("a restarting Manager window still serves both threads' send outcomes", async () => {
  let now = clock();
  const log = conversation();
  log.add("assistant", "The orchard is ready.");
  const observation = log.observe(new Set(), () => now);
  const who = await start(observation, async words => {
    if (words.startsWith("Spruce")) return { problem: "draft_present", typedAt: now };
    if (words.startsWith("Forge")) throw new SendInDoubt(null, "No answer from the window.");
    return { problem: null, typedAt: now };
  }, { now: () => now });
  log.forgetSession();
  now += 11_000;
  await observation.poll();
  await send(who, "orchard-wait", "Orchard is waiting.");
  await send(who, "spruce-failed", "Spruce needs a reply.");
  await send(who, "forge-uncertain", "Forge is ready.");
  for (const id of ["manager", "general"]) {
    expect((await thread(who, id)).messages).toMatchObject([
      { text: "Orchard is waiting.", delivery: { state: "waiting" } },
      { text: "Spruce needs a reply.", delivery: { state: "failed", reason: "There is a draft in the Manager’s window." } },
      { text: "Forge is ready.", delivery: { state: "uncertain" } },
    ]);
  }
});

it("checks actual send text for slash commands after stripping a mark, including retries", async () => {
  let typed = 0;
  const who = await start(conversation().observe(), async () => {
    typed++;
    return { problem: null, typedAt: clock() };
  });
  const marked = `⟨m:${"1".repeat(32)}⟩/clear`;
  const denied = await send(who, "orchard-marked-command", marked);
  expect(denied).toMatchObject({ status: 400, body: { detail: "Commands that start with / work only in the Manager's own window." } });

  const row = { id: "m112", receipt: "2".repeat(32), endpoint: "orchard-endpoint", request: "old-send",
    at: clock(), attemptedAt: clock(), text: marked, uploads: [],
    delivery: { state: "failed", at: null, reason: "It could not be sent.", echoId: null } };
  const key = `manager.chat.message.${row.id}`;
  const store = who.hub.store;
  store.saveSetting(key, store.seals.seal(JSON.stringify(row), { table: "settings", row: key, column: "value" }));
  const retry = await readCockpit(who.hub, "/api/cockpit/actions", who.cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "orchard-retry-marked-command" },
    body: JSON.stringify({ type: "message.send", threadId: "manager", text: "A harmless replacement.", retryMessageId: row.id }),
  });
  expect(retry).toMatchObject({ status: 400, body: { detail: "Commands that start with / work only in the Manager's own window." } });
  expect(typed).toBe(0);
});

it("session echoes carry a verified receipt and settle each equal send by relay id", async () => {
  const who = await start();
  const caller = who.hub.access.authenticate(who.cookie)!;
  const sent: string[] = [];
  let now = clock();
  const chat = new ManagerChat({
    store: who.hub.store, queue: null, now: () => now, changed: () => {}, attachmentURL: id => id,
    sendToManager: async (_caller, _text, _request, _uploads, receipt) => { sent.push(receipt); return { ok: true, at: clock() }; },
  });
  try {
    const command = { type: "message.send", threadId: "manager", text: "Check the gate." } as const;
    await chat.send(caller, command, "orchard-first");
    now++;
    await chat.send(caller, command, "orchard-second");
    const echo = (id: string, receipt: string) => ({
      kind: "user", itemId: id, by: "owner", parentToolUseId: null, text: `Check the gate. ⟨m:${receipt}⟩`,
    });
    const first = echo("orchard-echo", sent[0]!);
    const second = echo("spruce-echo", sent[1]!);
    // The second echo goes out first, before the next thread read.
    const shaped = redactSessionFrame({ method: "session.event", params: { event: { type: "item.completed", item: second } } },
      item => chat.relayReceipt(item));
    expect(shaped).toMatchObject({ params: { event: { item: { text: "Check the gate.", managerReceiptTag: sent[1] } } } });
    expect(chat.view("manager", [], "", null, true, 50, true).messages.map(row => row.delivery?.echoId)).toEqual([null, "spruce-echo"]);
    chat.observeSession({ id: first.itemId, at: clock(), role: "principal", by: "owner", text: first.text });
    expect(chat.view("manager", [], "", null, true, 50, true).messages.map(row => row.delivery?.echoId)).toEqual(["orchard-echo", "spruce-echo"]);
    const snapshot = redactSessionFrame({ result: { mode: "snapshot", snapshot: { items: [
      first, { ...second, itemId: "wrong-echo", managerReceiptTag: sent[1] },
    ] } } }, item => chat.relayReceipt(item)) as { result: { snapshot: { items: Record<string, unknown>[] } } };
    expect(snapshot.result.snapshot.items[0]?.managerReceiptTag).toBe(sent[0]);
    expect(snapshot.result.snapshot.items[1]).not.toHaveProperty("managerReceiptTag");
    expect(JSON.stringify(snapshot)).not.toContain("⟨m:");
  } finally { chat.stop(); }
});
