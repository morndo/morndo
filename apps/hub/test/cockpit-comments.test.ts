import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetClient } from "@morndo/fleet-client";
import { expect, it, vi } from "vitest";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor, CommandResult } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { cockpitLaneId, owner } from "../src/application/cockpit.ts";
import { CockpitComments } from "../src/application/cockpit-comments.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { SteeringService } from "../src/application/steering-service.ts";

import { expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

it("persists one comment and feeds its changes for retried commands", async () => {
  const hub = await startInProcessHub();
  try {
    const cookie = await signedCookie(hub);
    const read = (path: string) => readCockpit(hub, "/api/cockpit" + path, cookie);
    const act = (type: string, key: string, fields: object) => readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ type, ...fields }),
    });
    const feed = await openFeed(hub, "/api/cockpit/feed", cookie);
    try {
      const target = { kind: "section", sectionId: "outcomes", label: "Outcomes" };
      const fields = { page: { kind: "brief" }, target, text: "Please check the sample." };
      const created = await act("comment.create", "create-1", fields);
      expect(created.status, "comment.create must be supported").toBe(200);
      const { comment } = created.body as { comment: { id: string } };
      expect(await act("comment.create", "create-1", fields)).toEqual(created);
      expect((await act("comment.resolve", "resolve-1", { commentId: comment.id })).status).toBe(200);
      expect((await read("/comments?kind=brief")).body).toMatchObject({
        items: [{ id: comment.id, state: "resolved", recipient: { id: "manager" }, target }],
      });
      expect((await act("comment.reopen", "reopen-1", { commentId: comment.id })).status).toBe(200);
      expect((await read(`/comments/${comment.id}`)).body).toMatchObject({ id: comment.id, state: "open" });
      await expect.poll(() => feed.messages.map(frame => JSON.parse(frame) as { type: string }).filter(frame => frame.type === "comment.changed")).toHaveLength(3);
    } finally {
      feed.ws.terminate();
    }
  } finally {
    await hub.close();
  }
});

it("keeps a brief selection when the lede changes and reads an unwatched lane's transcript", async () => {
  const pane = "%8";
  const laneId = cockpitLaneId(pane);
  let bytes = Buffer.alloc(0);
  let listed = true;
  const now = Date.parse("2026-11-29T06:00:00Z");
  const typed: string[] = [];
  const observation = new ObservationService({
    listWorkers: async () => listed ? [{ id: pane, name: "Sample reviewer", location: "sample", node: "sample-node", offline: false }] : [],
    captureMany: async () => new Map(),
  }, 1000, () => now, {
    sessions: { byPane: async () => new Map([[pane, { sessionId: "sample-session", name: null, pane, cwd: "/sample", version: null, pid: 1, status: null }]]) },
    transcripts: {
      size: async () => bytes.length,
      read: async (_id, offset, max) => ({ bytes: bytes.subarray(offset, offset + max), eof: offset + max >= bytes.length }),
      locate: async () => null,
    },
  });
  let open = false;
  const hub = await startInProcessHub({
    observation,
    watch: {
      workers: () => [{ id: "%7", name: "manager" }],
      history: () => open ? [{
        id: "sample-review-message", at: Date.now(), author: { kind: "agent", name: "manager" }, kind: "text",
        text: "Review the sample proof?\n\n[buttons sample-review] review=Review now | wait=Wait",
      }] : [],
      openQuestions: () => [], screen: () => undefined,
    },
    steering: store => new SteeringService(store, { send: async (_id, text) => {
      typed.push(text);
      return { problem: null, typedAt: now };
    } }),
  });
  try {
    await observation.poll();
    const cookie = await signedCookie(hub);
    const read = (path: string, init?: RequestInit) => readCockpit(hub, "/api/cockpit" + path, cookie, init);
    const act = (key: string, body: object) => read("/actions", {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    const quote = "Nothing";
    const anchor = {
      type: "comment.create", page: { kind: "brief" },
      target: { kind: "words", item: { kind: "briefLine", id: "lede", label: "Brief lede" }, words: { field: "lede", start: 0, end: quote.length, quote } },
      recipientId: laneId, text: "Check these words.",
    };
    const result = await act("new", anchor);
    const { comment } = expectContract<CommandResult>("CommandResult", result.status, result.body);
    expect(comment).toMatchObject({ wordsChanged: false, recipient: { id: laneId, name: "Sample reviewer" } });
    const id = comment!.id;
    await expect.poll(() => typed).toEqual([expect.stringContaining(`"${quote}"`)]);
    const hold = join(hub.dir, "hold.json");
    writeFileSync(hold, JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
    await expect.poll(async () => (await readCockpit(hub, "/api/health", cookie)).body, { timeout: 3000 }).toMatchObject({ held: true });
    expect((await act("held", { type: "comment.reply", commentId: id, text: "Wait for the update." })).status).toBe(503);
    const line = (type: "user" | "assistant", uuid: string, text: string) => JSON.stringify({
      type, uuid, timestamp: new Date(now).toISOString(),
      message: { role: type, content: [{ type: "text", text }] },
    }) + "\n";
    bytes = Buffer.from(line("user", "sample-person", `[reply ${id}] It was me.`) +
      line("assistant", "sample-agent", `[reply ${id}] I checked it.`));
    await observation.poll();
    expect((await read(`/comments/${id}`)).body).toMatchObject({ messages: [{ text: anchor.text }] });
    rmSync(hold);
    await expect.poll(async () => (await read(`/comments/${id}`)).body, { timeout: 3000 }).toMatchObject({
      messages: [{ text: anchor.text }, { text: "I checked it." }],
    });
    listed = false;
    await observation.poll();
    listed = true;
    await observation.poll();
    const feed = await openFeed(hub, "/api/cockpit/feed", cookie);
    try {
      open = true;
      hub.escalations.poll();
      expect((await read(`/comments/${id}`)).body).toMatchObject({
        wordsChanged: true, target: anchor.target, messages: [{ text: anchor.text }, { text: "I checked it." }],
      });
      await expect.poll(() => feed.messages.map(frame => JSON.parse(frame)), { timeout: 3000 })
        .toContainEqual(expect.objectContaining({ type: "comment.changed", commentId: id }));
    } finally {
      feed.ws.terminate();
    }
    expect((await act("stale", anchor)).status).toBe(409);
    expect(await act("new", anchor)).toEqual(result);
  } finally {
    await hub.close();
  }
});

it("uses the Manager window when its fleet queue is disabled", async () => {
  const pane = "%8";
  const typed = vi.fn(async () => ({ problem: null, typedAt: Date.now() }));
  const deliver = vi.fn(async () => ({ ok: false as const, refused: "node_offline" as const }));
  const observation = new ObservationService({
    listWorkers: async () => [{ id: pane, name: "manager", location: "sample", node: "sample-node", offline: false }],
    captureMany: async () => new Map(),
  }, 1000);
  const hub = await startInProcessHub({
    observation,
    steering: store => new SteeringService(store, { send: typed }),
    queue: store => new ManagerQueue({
      store, lane: "manager", on: false,
      deliveries: {
        deliver,
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe() { return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  try {
    await observation.poll();
    const cookie = await signedCookie(hub);
    const result = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "manager-direct" },
      body: JSON.stringify({
        type: "comment.create", page: { kind: "brief" },
        target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
      }),
    });
    expect(result.status).toBe(200);
    await expect.poll(() => typed.mock.calls.length).toBe(1);
    expect(typed).toHaveBeenCalledWith(pane, expect.stringContaining("Check the sample."), expect.any(String), "manager");
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    await hub.close();
  }
});

it("sends a lane comment to its session and takes each complete agent answer from the relay once", async () => {
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const node = "sample-node";
  const rawId = `${node}.session.${sessionId}`;
  const laneId = cockpitLaneId(rawId);
  const title = "Sample reviewer";
  const streams: Parameters<FleetClient["sessions"]>[0][] = [];
  const closed = vi.fn();
  const events = vi.spyOn(FleetClient.prototype, "events").mockImplementation(on => {
    queueMicrotask(() => {
      on({ t: "health", node, body: { sessiond: { state: "up" } } });
      on({ t: "inventory", node, body: { sessions: [{ sessionId, laneId: rawId, title, engine: "claude", state: "idle", cwd: "/sample" }] } });
    });
    return () => {};
  });
  const sessions = vi.spyOn(FleetClient.prototype, "sessions").mockImplementation(stream => {
    streams.push(stream);
    return { close: closed, lastSeq: () => null };
  });
  const deliver = vi.spyOn(FleetClient.prototype, "sessionOp");
  deliver.mockResolvedValueOnce({ ok: false, error: { executed: "maybe" } });
  deliver.mockResolvedValue({ ok: true, result: { ok: true } });
  const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 1000);
  let hub: Awaited<ReturnType<typeof startInProcessHub>> | undefined;
  try {
    hub = await startInProcessHub({ observation, fleetSocket: "/sample/fleet.sock" });
    const stream = streams[0]!;
    const snapshot = (lastSeq: number, items: object[]) => ({ session: { sessionId, lastSeq, state: "idle" }, items, pendingActions: [] });
    stream.onSnapshot(snapshot(1, []));
    await observation.poll();
    const cookie = await signedCookie(hub);
    const result = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "session-create" },
      body: JSON.stringify({
        type: "comment.create", page: { kind: "lane", id: laneId },
        target: { kind: "item", item: { kind: "lane", id: laneId, label: title } }, text: "Check the sample.",
      }),
    });
    const { comment } = expectContract<CommandResult>("CommandResult", result.status, result.body);
    const id = comment!.id;
    expect(comment?.recipient).toMatchObject({ id: laneId, name: "Claude" });
    await expect.poll(() => deliver.mock.calls.length, { timeout: 2500 }).toBe(2);
    expect(deliver.mock.calls[0]).toEqual(deliver.mock.calls[1]);
    expect(deliver.mock.calls[0]).toEqual([
      { node }, "session.send", { sessionId, text: expect.stringContaining(`[reply ${id}]`) },
      expect.objectContaining({ key: expect.stringMatching(/^hub:comment:/) }),
    ]);

    const user = { kind: "user", itemId: "sample-echo", text: `[reply ${id}] An echo.` };
    const partial = { kind: "assistant", itemId: "sample-part", complete: false, text: `[reply ${id}] Part` };
    const first = { kind: "assistant", itemId: "first-answer", complete: true, text: `[reply ${id}] First check complete.` };
    const second = { kind: "assistant", itemId: "second-answer", complete: true, text: `[reply ${id}] Second check complete.` };
    const third = { ...second, itemId: "third-answer" };
    for (const [index, item] of [user, partial].entries()) stream.onEvent({ seq: index + 2, event: { type: "item.completed", item } });
    stream.onEvent({ seq: 5, event: { type: "item.completed", item: second } });
    streams.at(-1)!.onSnapshot(snapshot(6, [user, first, second, third]));
    streams.at(-1)!.onSnapshot(snapshot(6, [user, first, second, third]));
    const thread = await readCockpit(hub, `/api/cockpit/comments/${id}`, cookie);
    expect(thread.body).toMatchObject({ messages: [
      { text: "Check the sample." }, { author: { id: laneId }, text: "First check complete." },
      { text: "Second check complete." }, { text: "Second check complete." },
    ] });
  } finally {
    await hub?.close();
    deliver.mockRestore();
    sessions.mockRestore();
    events.mockRestore();
  }
  expect(closed).toHaveBeenCalledTimes(2);
});

it("delivers to the Manager's queue once and ignores repeated and foreign agent replies, and keeps one that comes while the thread is resolved", async () => {
  const submitted: { id: string; text: string }[] = [];
  const hub = await startInProcessHub({
    queue: store => new ManagerQueue({
      store, lane: "manager", on: true,
      deliveries: {
        async deliver({ id, lane, text }) {
          submitted.push({ id, text });
          return { ok: true, delivery: { id, node: "sample-node", target: { lane }, state: "queued", queuedAt: 1, notAfter: 2 } };
        },
        async cancel() { return { ok: false, unknown: true }; },
        async get() { return null; },
        subscribe() { return () => {}; },
        async stickyLanes() { return ["manager"]; },
        async laneNodeOnline() { return true; },
      },
    }),
  });
  try {
    const cookie = await signedCookie(hub);
    const act = (type: string, key: string, fields: object) => readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ type, ...fields }),
    });
    const fields = { page: { kind: "brief" }, target: { kind: "section", sectionId: "sample", label: "Sample section" }, text: "Check the sample." };
    const [first, repeat] = await Promise.all([act("comment.create", "new", fields), act("comment.create", "new", fields)]);
    expect(first.status, "comment.create must accept a Manager delivery").toBe(200);
    expect(repeat).toEqual(first);
    const { comment: { id } } = first.body as { comment: { id: string } };
    await expect.poll(() => submitted).toMatchObject([{ text: expect.stringContaining('"Sample section"') }]);
    expect(submitted[0]?.text).toContain(`\n[reply ${id}]`);

    const reply = (secret: string, text: string, lane?: string) => fetch(hub.base + "/api/agent/comments", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...(lane ? { "x-morndo-lane": lane } : {}) },
      body: JSON.stringify({ text }),
    });
    const manager = hub.agents.issue("sample-manager", "manager").secret;
    const worker = hub.agents.issue("sample-worker", "worker").secret;
    expect((await reply(worker, `[reply ${id}] Foreign answer.`, "sample-worker")).status).toBe(200);
    const template = submitted[0]?.text.split("\n").at(-1) ?? "";
    expect((await reply(manager, template)).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Checked.\n[reply unknown-comment] Ignore this.`)).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Checked.`)).status).toBe(200);

    const followup = { commentId: id, text: "Check another example." };
    expect((await act("comment.reply", "follow-up", followup)).status).toBe(200);
    expect((await act("comment.reply", "follow-up", followup)).status).toBe(200);
    await expect.poll(() => submitted).toHaveLength(2);
    expect(submitted[1]?.text).toContain("Check another example.");

    expect((await act("comment.resolve", "resolve", { commentId: id })).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Too late.`)).status).toBe(200);
    expect((await act("comment.reopen", "reopen", { commentId: id })).status).toBe(200);
    expect((await reply(manager, `[reply ${id}] Too late.`)).status).toBe(200);
    const thread = await readCockpit(hub, `/api/cockpit/comments/${id}`, cookie);
    expect(thread.body).toMatchObject({ messages: [
      { text: "Check the sample." }, { text: "Checked.", author: { id: "manager" } }, { text: followup.text }, { text: "Too late." },
    ] });
    expect((thread.body as { messages: unknown[] }).messages).toHaveLength(4);
  } finally {
    await hub.close();
  }
});

it("reuses the delivery key and preserves the command receipt and reply deduplication after reopening the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-comment-restart-"));
  const now = Date.parse("2026-11-29T06:00:00Z");
  const person = owner("Sample owner");
  const agent: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
  const endpoint = endpointId("sample-endpoint");
  const caller: Authenticated = {
    session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: now, lastSeenAt: now, verifiedAt: now, endedAt: null, endReason: null },
    endpoint: {
      id: endpoint, name: "Sample device", credential: { id: "sample-credential", publicKey: new Uint8Array([0]), counter: 0, transports: [] },
      pairedAt: now, pairedWith: "sample-pair" as never, lastSeenAt: now, revokedAt: null,
    },
  };
  const command = {
    type: "comment.create", page: { kind: "brief" },
    target: { kind: "section", label: "Outcomes", sectionId: "outcomes" }, text: "Check the sample.",
  } as const;
  const attempts: string[] = [];
  const received = new Set<string>();
  const open = (accept: boolean) => {
    const store = new Store(dir);
    const service = new CockpitComments({
      store, now: () => now, author: person, page: () => undefined, recipient: () => ({ actor: agent, worker: null }),
      deliver: async ({ id }) => { attempts.push(id); received.add(id); return accept; },
      publish: () => {},
    });
    let closed = false;
    return { service, close: async () => {
      if (closed) return;
      closed = true;
      await service.close();
      store.close();
    } };
  };
  const initial = open(false);
  try {
    const created = initial.service.command(command, "sample-create", caller);
    if (!created.ok) throw new Error(created.detail);
    const id = created.comment.id;
    const answer = `[reply ${id}] I checked it.`;
    initial.service.ingest(null, answer, now);
    await initial.close();
    const restarted = open(true);
    try {
      expect(restarted.service.command(command, "sample-create", caller)).toEqual(created);
      expect(restarted.service.command({ ...command, text: "Check something else." }, "sample-create", caller))
        .toMatchObject({ ok: false, code: "idempotencyKeyReused" });
      restarted.service.ingest(null, answer, now);
      await restarted.service.flush();
      expect(attempts).toEqual([expect.any(String), attempts[0]]);
      expect(received.size).toBe(1);
      expect(restarted.service.read(id)?.messages.map(message => message.text)).toEqual([command.text, "I checked it."]);
    } finally {
      await restarted.close();
    }
  } finally {
    await initial.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps an agent's answer that arrives while its thread is resolved, once, even when it is replayed after the thread reopens", () => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-comment-resolved-"));
  const now = Date.parse("2026-11-29T06:00:00Z");
  const person = owner("Sample owner");
  const agent: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
  const endpoint = endpointId("sample-endpoint");
  const caller: Authenticated = {
    session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: now, lastSeenAt: now, verifiedAt: now, endedAt: null, endReason: null },
    endpoint: {
      id: endpoint, name: "Sample device", credential: { id: "sample-credential", publicKey: new Uint8Array([0]), counter: 0, transports: [] },
      pairedAt: now, pairedWith: "sample-pair" as never, lastSeenAt: now, revokedAt: null,
    },
  };
  const store = new Store(dir);
  const service = new CockpitComments({
    store, now: () => now, author: person, page: () => undefined, recipient: () => ({ actor: agent, worker: null }),
    deliver: async () => false, startDelivery: () => null, publish: () => {},
  });
  try {
    const created = service.command({
      type: "comment.create", page: { kind: "brief" },
      target: { kind: "section", label: "Outcomes", sectionId: "outcomes" }, text: "Check the sample.",
    }, "sample-create", caller);
    if (!created.ok) throw new Error(created.detail);
    const id = created.comment.id;
    expect(service.command({ type: "comment.resolve", commentId: id }, "sample-resolve", caller).ok).toBe(true);
    const answer = `[reply ${id}] I checked it.`;
    service.ingest(null, answer, now, "turn-1");
    expect(service.command({ type: "comment.reopen", commentId: id }, "sample-reopen", caller).ok).toBe(true);
    service.ingest(null, answer, now, "turn-1");
    expect(service.read(id)?.messages.map(message => message.text)).toEqual(["Check the sample.", "I checked it."]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("sends a comment on an item to the lane working on it, though the person leads that lane, and to the Manager when none does", async () => {
  const pane = "%9";
  const laneId = cockpitLaneId(pane);
  const typed: string[] = [];
  const observation = new ObservationService({
    listWorkers: async () => [{ id: pane, name: "Sample reviewer", location: "sample", node: "sample-node", offline: false }],
    captureMany: async () => new Map(),
  }, 1000, () => Date.parse("2026-11-29T06:00:00Z"));
  const hub = await startInProcessHub({
    observation,
    steering: store => new SteeringService(store, { send: async (_id, text) => {
      typed.push(text);
      return { problem: null, typedAt: Date.parse("2026-11-29T06:00:00Z") };
    } }),
  });
  try {
    await observation.poll();
    const cookie = await signedCookie(hub);
    const create = async (key: string, fields: object) => {
      const result = await readCockpit(hub, "/api/cockpit/actions", cookie, {
        method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ type: "comment.create", text: "Where does this stand?", ...fields }),
      });
      return expectContract<CommandResult>("CommandResult", result.status, result.body).comment!;
    };
    // The lane has no Claude session, so the person leads it; the window working on it still gets the comment.
    const onLane = await create("on-lane", {
      page: { kind: "lane", id: laneId }, target: { kind: "item", item: { kind: "lane", id: laneId, label: "Sample reviewer" } },
    });
    expect(onLane.recipient).toMatchObject({ id: laneId, name: "Sample reviewer" });
    await expect.poll(() => typed).toEqual([expect.stringContaining("Where does this stand?")]);
    // No lane works on a section of the brief.
    const onBrief = await create("on-brief", {
      page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" },
    });
    expect(onBrief.recipient).toMatchObject({ id: "manager" });
  } finally {
    await hub.close();
  }
});
