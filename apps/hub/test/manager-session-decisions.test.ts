// A [buttons] card the Manager writes becomes one Decision whether the Manager is a window or a session
// lane. An ask open at the switch stays that Decision: the same button id, the earlier message, no second card.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointId, sessionId, TAP_TTL_MS, type Message } from "@morndo/domain";
import { Store } from "../src/adapters/store.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { EscalationService, type Watch } from "../src/application/escalation-service.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { sessionAskOf } from "../src/application/session-asks.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import type { Deliveries } from "../src/application/ports.ts";

const T0 = Date.UTC(2026, 10, 30, 9);
const LANE = "pc.session.c0ffee00-0000-4000-8000-000000000001";
const CARD = "The harbour light is on.\n\n[buttons harbour] a=Approve | b=Decline";
const agent = (id: string, at: number): Message => ({
  id, at, author: { kind: "agent", name: "manager" }, kind: "text", text: CARD,
});

describe("a Manager ask is one Decision either way", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("reads the session lane's card, and keeps the ask that was open at the switch", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    let pane: Message[] = [agent("pane-msg", T0)];
    let session: Message[] = [];
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => pane,
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    s.bindSessions({
      asks: () => [],
      answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }),
      conversation: () => session,
    } as never);
    s.poll();
    expect(s.board().items.map(i => i.id)).toEqual(["harbour"]);
    expect(s.board().items[0]).toMatchObject({ status: "open", messageId: "pane-msg" });

    pane = [];
    const tap: Message = {
      id: "tap-1", at: T0 + 120_000, author: { kind: "principal", name: "You" }, kind: "text",
      text: "[tap harbour] a (Approve)",
    };
    session = [agent("msg_10:0", T0 + 60_000), tap];
    s.poll();
    expect(s.board().items.filter(i => i.id === "harbour")).toHaveLength(1);
    expect(s.board().items[0]).toMatchObject({
      status: "answered", messageId: "pane-msg", decision: { choice: { kind: "option", key: "a" } },
    });
    store.close();
  });

  it("opens the Decision from the session lane alone, after the window is gone", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => [],
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    s.bindSessions({
      asks: () => [],
      answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }),
      conversation: () => [agent("msg_10:0", T0)],
    } as never);
    s.poll();
    expect(s.board().items.map(i => ({ id: i.id, status: i.status }))).toEqual([{ id: "harbour", status: "open" }]);
    store.close();
  });

  it("answers a session card through the manager queue, and a session question through the session", async () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const sent: string[] = [];
    const deliveries: Deliveries = {
      async deliver(d) {
        sent.push(d.text);
        return { ok: true, delivery: { id: d.id, node: "pc", target: { lane: "manager" }, state: "delivered", queuedAt: T0, notAfter: T0, deliveredAt: T0 } };
      },
      async get() { return null; },
      async cancel() { return { ok: false, unknown: true }; },
      subscribe() { return () => {}; },
      async stickyLanes() { return ["manager"]; },
      async laneNodeOnline() { return true; },
    };
    const queue = new ManagerQueue({ store, deliveries, lane: "manager", on: true, now: () => T0, pollMs: 60_000 });
    let who = LANE;
    let pane: Message[] = [];
    let session: Message[] = [agent("msg_10:0", T0)];
    const answered: string[] = [];
    const question = sessionAskOf({
      actionId: "lamp", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion",
      input: {}, requestedAt: new Date(T0).toISOString(),
      questions: [{ question: "Which lamp?", header: null, options: [{ label: "Lantern" }, { label: "Beacon" }], multiSelect: false }],
    });
    const watch: Watch = {
      workers: () => [{ id: who, name: "manager" }],
      history: () => pane,
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }), queue,
    });
    s.bindSessions({
      asks: () => [],
      answerAsk: async (_lane: string, actionId: string) => { answered.push(actionId); return { ok: true }; },
      conversation: () => session,
    } as never);
    s.poll();
    const first = await s.answer(auth, "harbour", { kind: "option", key: "a" }, "r1");
    expect(first).toMatchObject({ ok: true });
    expect(sent).toEqual(["[tap harbour] a (Approve)"]);
    const again = await s.answer(auth, "harbour", { kind: "option", key: "a" }, "r1");
    expect(again).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(answered).toEqual([]);

    who = "pc.3fa2c1d0.1";
    pane = [agent("pane-msg", T0)];
    session = [];
    s.poll();
    const onWindow = await s.answer(auth, "harbour", { kind: "option", key: "b" }, "r-window");
    expect(onWindow.ok).toBe(false);
    if (!onWindow.ok) expect(onWindow.problem).not.toBe("changed");

    who = LANE;
    pane = [];
    session = [agent("msg_10:0", T0)];
    s.bindSessions({
      asks: () => question ? [question] : [],
      answerAsk: async (_lane: string, actionId: string) => { answered.push(actionId); return { ok: true }; },
      conversation: () => session,
    } as never);
    s.poll();
    const before = sent.length;
    const sessionAnswer = await s.answer(auth, "q-lamp", { kind: "option", key: "1" }, "r-lamp");
    expect(sessionAnswer).toMatchObject({ ok: true });
    expect(answered).toEqual(["lamp"]);
    expect(sent).toHaveLength(before);
    queue.stop();
    store.close();
  });

  it("repeats a closed session question to the session, and a card's repeat on the queue", async () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const sent: string[] = [];
    const deliveries: Deliveries = {
      async deliver(d) {
        sent.push(d.text);
        return { ok: true, delivery: { id: d.id, node: "pc", target: { lane: "manager" }, state: "delivered", queuedAt: T0, notAfter: T0, deliveredAt: T0 } };
      },
      async get() { return null; },
      async cancel() { return { ok: false, unknown: true }; },
      subscribe() { return () => {}; },
      async stickyLanes() { return ["manager"]; },
      async laneNodeOnline() { return true; },
    };
    const queue = new ManagerQueue({ store, deliveries, lane: "manager", on: true, now: () => T0, pollMs: 60_000 });
    const session: Message[] = [agent("msg_10:0", T0)];
    const answered: string[] = [];
    let open = true;
    const permission = sessionAskOf({
      actionId: "perm", kind: "permission", title: "Bash", toolName: "Bash",
      input: { command: "echo hi" }, requestedAt: new Date(T0).toISOString(),
    });
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => [],
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }), queue,
    });
    s.bindSessions({
      asks: () => open && permission ? [permission] : [],
      answerAsk: async (_lane: string, actionId: string) => { answered.push(actionId); return { ok: true }; },
      conversation: () => session,
    } as never);
    s.poll();
    const card = await s.answer(auth, "harbour", { kind: "option", key: "a" }, "r-card");
    expect(card).toMatchObject({ ok: true });
    const cardAgain = await s.answer(auth, "harbour", { kind: "option", key: "a" }, "r-card");
    expect(cardAgain).toMatchObject({ ok: true });
    expect(sent).toEqual(["[tap harbour] a (Approve)"]);
    expect(answered).toEqual([]);

    const first = await s.answer(auth, "q-perm", { kind: "option", key: "allow" }, "r-perm");
    expect(first).toMatchObject({ ok: true });
    expect(answered).toEqual(["perm"]);
    open = false;
    s.poll();
    const again = await s.answer(auth, "q-perm", { kind: "option", key: "allow" }, "r-perm-2");
    expect(again).toMatchObject({ ok: false, problem: "changed", rpcCode: -32010 });
    expect(answered).toEqual(["perm"]);
    expect(sent).toEqual(["[tap harbour] a (Approve)"]);
    queue.stop();
    store.close();
  });

  it("keeps a card's first time across a hub restart, so an old card stays expired", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => [],
      openQuestions: () => [],
      screen: () => undefined,
    };
    const open = (now: number, at: number) => {
      const s = new EscalationService({
        watch, ledger: ledgerReader(ledgerPath, () => now), store, managerName: "manager", now: () => now,
        send: async () => ({ problem: null, typedAt: 0 }),
      });
      s.bindSessions({ asks: () => [], answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }), conversation: () => [agent("msg_10:0", at)] } as never);
      s.poll();
      return s;
    };
    const first = open(T0, T0);
    expect(first.board().items[0]).toMatchObject({ id: "harbour", status: "open", askedAt: T0 });
    const later = T0 + 2 * TAP_TTL_MS;
    const restarted = open(later, later);
    expect(restarted.board().items[0]).toMatchObject({ id: "harbour", status: "expired", askedAt: T0 });
    store.close();
  });

  it("opens a card posted again after the first expired, and keeps one Decision while it is open", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const later = T0 + TAP_TTL_MS + 3_600_000;
    const pane: Message[] = [agent("m1", T0), agent("m2", later)];
    const watch: Watch = {
      workers: () => [{ id: "pc.3fa2c1d0.1", name: "manager" }],
      history: () => pane,
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => later), store, managerName: "manager", now: () => later,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    s.poll();
    expect(s.board().items.find(i => i.id === "harbour")).toMatchObject({ status: "open", messageId: "m2", askedAt: later });
    const now = later + 60_000;
    const shared = new Store(dir);
    const both = new EscalationService({
      watch: { workers: () => [{ id: LANE, name: "manager" }], history: () => [agent("pane-msg", later)], openQuestions: () => [], screen: () => undefined },
      ledger: ledgerReader(ledgerPath, () => now), store: shared, managerName: "manager", now: () => now,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    both.bindSessions({ asks: () => [], answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }), conversation: () => [agent("msg_10:0", later + 60_000)] } as never);
    both.poll();
    expect(both.board().items.filter(i => i.id === "harbour")).toHaveLength(1);
    expect(both.board().items[0]).toMatchObject({ status: "open", messageId: "pane-msg" });
    shared.close();
    store.close();
  });
});

const auth: Authenticated = {
  session: { id: sessionId("s1"), endpointId: endpointId("ep1"), startedAt: T0, lastSeenAt: T0, verifiedAt: T0 + 1e9, endedAt: null, endReason: null },
  endpoint: { id: endpointId("ep1"), name: "Mac", credential: { id: "c", publicKey: new Uint8Array([1]), counter: 0, transports: [] }, pairedAt: 0, pairedWith: "t" as never, lastSeenAt: T0, revokedAt: null },
};
