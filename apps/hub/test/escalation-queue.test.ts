// The manager's answers through the fleet's delivery queue (fleet-clients §9.1; ADR-0010's domain rules; E13): the
// delivery id is the answer's key, so the switch never types one twice; queued, it counts as given (E8) and the card
// says why it waits; delivered, it is recorded once at its time; uncertain, it stays given and is never opened again;
// given up, the ask opens again and the same answer can go again. A hub restart keeps following it; a manager mid-
// restart is no refusal (its sticky name waits); an answer whose ask closed or was asked again is withdrawn. Off, the
// answer is typed directly under the same key, and what was still queued is cancelled first. Over the fake fleet on a
// real Unix socket; a synthetic list and conversation.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DECISION_SETTLE_MS, endpointId, sessionId, type Message } from "@morndo/domain";
import { Store, type ManagerDeliveryRow } from "../src/adapters/store.ts";
import { log } from "../src/adapters/log.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { BriefService } from "../src/application/brief-service.ts";
import { watchDecisions } from "../src/application/cockpit-views/decisions.ts";
import { DecisionLater } from "../src/application/decision-later.ts";
import { EscalationService, type SettleInDoubt, type Watch } from "../src/application/escalation-service.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { NotificationService } from "../src/application/notification-service.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import type { Deliveries } from "../src/application/ports.ts";
import { localNode, memoryBackend, until, type MemoryBackend } from "./helpers/fake-fleet.ts";
import { fleetRig, type FleetRig } from "./helpers/hub-mode.ts";

const T0 = Date.UTC(2026, 9, 8, 9);
const MANAGER = "pc.aaaaaaaa.0";
const KEY = "answer:ny-7:m1:option:ship";
const ID = `hub:${KEY}`;
let dir: string;
let store: Store;
let ledgerPath: string;
let backend: MemoryBackend;
let rig: FleetRig;
let clock: number;
let manager: Message[];
let running: { queue: ManagerQueue; svc: EscalationService }[] = [];

const auth: Authenticated = {
  session: { id: sessionId("s1"), endpointId: endpointId("ep1"), startedAt: T0, lastSeenAt: T0, verifiedAt: T0 + 1e9, endedAt: null, endReason: null },
  endpoint: { id: endpointId("ep1"), name: "Mac", credential: { id: "c", publicKey: new Uint8Array([1]), counter: 0, transports: [] }, pairedAt: 0, pairedWith: "t" as never, lastSeenAt: T0, revokedAt: null },
};
const buttons = (id: string, at: number): Message => ({ id, at, author: { kind: "agent", name: "manager" }, kind: "text", text: "Ready to ship.\n\n[buttons ny-7] ship=Ship it | hold=Hold for a day" });
const tap = (id: string, at: number): Message => ({ id, at, author: { kind: "principal", name: "You" }, kind: "text", text: "[tap ny-7] ship (Ship it)" });
const watch: Watch = {
  workers: () => (backend.panes["%0"] ? [{ id: MANAGER, name: "manager" }] : []),
  history: id => (id === MANAGER ? manager : []),
  openQuestions: () => [],
  screen: () => undefined,
};

beforeEach(async () => {
  clock = T0;
  dir = mkdtempSync(join(tmpdir(), "morndo-escalation-queue-"));
  store = new Store(dir);
  ledgerPath = join(dir, "ledger.json");
  writeFileSync(ledgerPath, JSON.stringify({ needsYou: [{ id: "ny-7", kind: "tap", question: "Ship the demo release tonight?",
    options: [{ key: "ship", label: "Ship it" }, { key: "hold", label: "Hold for a day" }] }], needsYouClosed: [] }));
  manager = [buttons("m1", T0 - 60_000)];
  backend = memoryBackend({ "%0": { name: "manager", cwd: "/w/manager", screen: "❯ ", sessionId: "s-manager" } });
  rig = await fleetRig([localNode("pc", "aaaaaaaa", backend)]);
});
afterEach(async () => {
  for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
  await rig.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// A hub start, as main.ts builds one with a fleet: the queue (on, unless the switch is off), then the escalations on it.
async function start(o: { on?: boolean; deliveries?: Deliveries; settle?: SettleInDoubt; filed?: { service?: BriefService } } = {}) {
  const queue = new ManagerQueue({ store, deliveries: o.deliveries ?? fleetDeliveries(rig.client), lane: "manager", on: o.on ?? true, now: () => clock, pollMs: 60_000 });
  const svc = new EscalationService({
    watch, ledger: ledgerReader(ledgerPath, () => clock), store, managerName: "manager", now: () => clock,
    send: (pane, text, key) => rig.ports.tmux.send(pane, text, key), queue, ...(o.settle ? { settle: o.settle } : {}),
    ...(o.filed && { briefs: () => o.filed?.service?.sightings() ?? [] }),
  });
  if (o.filed) o.filed.service = new BriefService({ store, escalations: svc, managerName: "manager", hasLedger: true, now: () => clock });
  await queue.start();
  svc.poll();
  running.push({ queue, svc });
  return svc;
}
const item = (svc: EscalationService, id = "ny-7") => svc.board().items.find(i => i.id === id);
const answers = () => store.audit(50).filter(a => a.type === "EscalationAnswered").map(a => a.body);
const ship = (svc: EscalationService, request = "r1") => svc.answer(auth, "ny-7", { kind: "option", key: "ship" }, request);

function reopenStore() {
  for (const active of running.splice(0)) { active.queue.stop(); active.svc.stop(); }
  store.close();
  store = new Store(dir);
}

function watchNotifications(svc: EscalationService) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(T0);
  const send = vi.fn(async () => ({ status: 201 }));
  const notifications = new NotificationService({
    send, store: {
      pushSubscriptions: () => [{ endpointId: "phone", endpoint: "https://push.example.test/phone", p256dh: "sample-key", auth: "sample-auth" }],
      savePushSubscription: () => {}, deletePushSubscription: () => false, record: () => {},
    },
  });
  notifications.board(svc.board().items);
  const unsubscribe = svc.subscribe(board => notifications.board(board.items));
  return {
    send,
    counts: () => notifications.counts(),
    async flush() {
      await vi.advanceTimersByTimeAsync(DECISION_SETTLE_MS + 5000);
      await notifications.settled();
    },
    stop() {
      unsubscribe();
      notifications.stop();
      vi.useRealTimers();
    },
  };
}

const sampleAsk: Message = {
  id: "m9", at: T0, author: { kind: "agent", name: "manager" }, kind: "text",
  text: "Choose a sample cover.\n\n[buttons ny-9] blue=Blue | green=Green",
};
const sampleTap = (at: number, key = "blue", label = "Blue"): Message => ({
  id: `p9-${key}`, at, author: { kind: "principal", name: "You" }, kind: "text", text: `[tap ny-9] ${key} (${label})`,
});
const sampleListItem = { id: "ny-9", kind: "tap", question: "Which cover should the sample booklet use?" };
const sampleUnreadable = {
  id: "ny-9", status: "open", source: "unreadable", answerable: "cant_check",
  title: "Choose a sample cover.", context: "Choose a sample cover.",
  options: [{ key: "blue", label: "Blue", detail: null }, { key: "green", label: "Green", detail: null }],
};

describe("button asks during a list outage", () => {
  it("shows and notifies a button ask arriving during an outage", async () => {
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [] }));
    manager = [];
    const svc = await start();
    const notices = watchNotifications(svc);
    try {
      writeFileSync(ledgerPath, "{ half-written");
      svc.poll();
      manager = [{ ...sampleAsk, at: ++clock }];
      svc.poll();
      expect(svc.board().ledger.ok).toBe(false);
      expect.soft(item(svc, "ny-9")).toMatchObject(sampleUnreadable);
      await notices.flush();
      expect.soft(notices.send).toHaveBeenCalledTimes(1);

      writeFileSync(ledgerPath, JSON.stringify({ needsYou: [sampleListItem] }));
      svc.poll();
      expect(svc.board().ledger.ok).toBe(true);
      expect(item(svc, "ny-9")).toMatchObject({ title: sampleListItem.question, status: "open", source: "open" });
      await notices.flush();
      expect(notices.send).toHaveBeenCalledTimes(1);
    } finally {
      notices.stop();
    }
  });

  it.each(["open", "closed"] as const)("waits for the list before showing old history on restart ($0)", async state => {
    const list = JSON.stringify(state === "closed"
      ? { needsYouClosed: [{ ...sampleListItem, resolution: "Blue was chosen." }] }
      : { needsYou: [sampleListItem] });
    writeFileSync(ledgerPath, list);
    manager = [sampleAsk];
    clock = T0 + 60_000;
    await start();
    expect(store.decisions()).toEqual([]);
    rmSync(ledgerPath);
    reopenStore();

    const svc = await start();
    const notices = watchNotifications(svc);
    try {
      expect(svc.board().ledger.ok).toBe(false);
      expect.soft(svc.board().items).toEqual([]);
      expect.soft(notices.counts().decisions).toBe(0);
      await notices.flush();
      expect.soft(notices.send).not.toHaveBeenCalled();

      writeFileSync(ledgerPath, list);
      svc.poll();
      expect(svc.board().ledger.ok).toBe(true);
      expect.soft(svc.board().items).toMatchObject(state === "closed" ? [] : [
        { id: "ny-9", title: sampleListItem.question, status: "open", source: "open", answerable: null },
      ]);
      await notices.flush();
      expect(notices.send).toHaveBeenCalledTimes(state === "closed" ? 0 : 1);
    } finally {
      notices.stop();
    }
  });

  it.each(["outage", "list"] as const)("honors a later pane tap on an ask first seen from the %s", async source => {
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [] }));
    manager = [];
    const svc = await start();
    const notices = watchNotifications(svc);
    try {
      writeFileSync(ledgerPath, source === "outage" ? "{ half-written" : JSON.stringify({ needsYou: [sampleListItem] }));
      manager = [{ ...sampleAsk, at: ++clock }];
      svc.poll();
      const before = item(svc, "ny-9")!;
      expect(before.status).toBe("open");
      writeFileSync(ledgerPath, "{ half-written");
      const pressed = sampleTap(++clock);
      manager.push(pressed);
      svc.poll();
      expect.soft(item(svc, "ny-9")).toMatchObject({
        title: before.title, context: before.context, options: before.options, version: before.version,
        source: "unreadable", status: "answered",
        decision: { choice: { key: "blue", label: "Blue" }, at: pressed.at, via: "elsewhere" },
      });
      await notices.flush();
      expect(notices.send).not.toHaveBeenCalled();
    } finally {
      notices.stop();
    }
  });

  it("ignores the hub's paste on the next outage poll and honors an owner's later tap", async () => {
    manager = [];
    rmSync(ledgerPath);
    const svc = await start();
    manager = [{ ...sampleAsk, at: ++clock }];
    svc.poll();
    expect(item(svc, "ny-9")).toMatchObject(sampleUnreadable);

    const key = "answer:ny-9:m9:option:blue";
    expect(store.startSend(key, ++clock)).toBe(true);
    store.finishSend(key, clock);
    manager.push(sampleTap(clock));
    svc.poll();
    expect(item(svc, "ny-9")).toMatchObject({ status: "open", decision: null });

    manager.push(sampleTap(++clock, "green", "Green"));
    svc.poll();
    expect(item(svc, "ny-9")).toMatchObject({
      status: "answered", decision: { choice: { key: "green", label: "Green" }, via: "elsewhere" },
    });
  });
});

describe("an answer to the manager through the queue (spec §9.1)", () => {
  it("is queued under its answer key, counts as given (E8), and waits with its reason; nothing is typed by the hub", async () => {
    const svc = await start();
    expect(await ship(svc)).toMatchObject({ ok: true, item: { status: "answered", decision: { choice: { key: "ship" }, delivery: { state: "queued", at: null } } } });
    expect(rig.fleet.deliveryCalls).toEqual([{ id: ID, lane: "manager", workerId: null, text: "[tap ny-7] ship (Ship it)" }]);
    expect(backend.typed).toEqual([]);
    expect(answers()).toEqual([]);                                             // recorded only once delivered (E13)
    rig.fleet.moveDelivery(ID, { waiting: { reason: "menu_open", since: T0 } });
    await until(() => item(svc)?.waiting === "menu_open");
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "already_answered" });
    expect(await ship(svc)).toMatchObject({ ok: true });                       // the same request again: what became of it
    expect(rig.fleet.deliveryCalls).toHaveLength(1);
  });

  it("delivered: recorded once, at the time it reached the manager (E13)", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9000 });
    await until(() => answers().length === 1);
    expect(answers()[0]).toMatchObject({ escalationId: "ny-7", choice: { kind: "option", key: "ship", label: "Ship it" }, endpointId: "ep1", sessionId: "s1", at: T0 + 9000 });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { delivery: { state: "delivered", at: T0 + 9000 } } });
    expect(item(svc)?.waiting).toBeUndefined();
    await running[0]?.queue.poll();
    expect(answers()).toHaveLength(1);
  });

  it("words are recorded by their length and digest, never the words", async () => {
    const svc = await start();
    expect(await svc.answer(auth, "ny-7", { kind: "words", text: "Ship it after the smoke test" }, "r1")).toMatchObject({ ok: true });
    const id = rig.fleet.deliveryCalls[0]?.id ?? "";
    expect(rig.fleet.deliveryCalls[0]?.text).toBe("About ny-7: Ship it after the smoke test");
    rig.fleet.moveDelivery(id, { state: "delivered", deliveredAt: T0 + 9000 });
    await until(() => answers().length === 1);
    expect(answers()[0]).toMatchObject({ choice: { kind: "words" }, length: 28, digest: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(JSON.stringify(store.audit(50))).not.toContain("smoke test");
  });

  it("uncertain: 'may have been delivered', still answered, never opened again, and not recorded", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "uncertain", note: "typed, never seen taken" });
    await until(() => item(svc)?.decision?.delivery?.state === "uncertain");
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "answered" });
    expect(answers()).toEqual([]);
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "already_answered" });
  });

  it("given up: the ask is open again, nothing recorded; the same answer goes again under a new id", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "given_up", why: "expired" });
    await until(() => item(svc)?.status === "open");
    expect(item(svc)?.decision).toBeNull();
    expect(answers()).toEqual([]);
    expect(await ship(svc, "r2")).toMatchObject({ ok: true });
    expect(rig.fleet.deliveryCalls.map(c => c.id)).toEqual([ID, `${ID}~2`]);
  });

  it("in doubt (the fleet took it and never answered): uncertain, another answer refused meanwhile; its repeat takes it once", async () => {
    const svc = await start();
    rig.fleet.loseDeliveryAnswers(1);
    rig.fleet.quietDeliveries(true);
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "uncertain", item: { status: "open" } });
    rig.fleet.quietDeliveries(false);
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "answer_in_doubt" });
    expect(await ship(svc)).toMatchObject({ ok: true, item: { status: "answered", decision: { delivery: { state: "queued" } } } });
    expect(rig.fleet.deliveries.size).toBe(1);
  });

  // Review B1-1: a put that went in doubt left no Decision. The queue's later word is that answer, so Hold is not queued.
  const wentInDoubt = async () => {
    const svc = await start();
    rig.fleet.loseDeliveryAnswers(1);
    rig.fleet.quietDeliveries(true);
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "uncertain", item: { status: "open", decision: null } });
    rig.fleet.quietDeliveries(false);
    return svc;
  };
  it("an answer whose put went in doubt is the Decision once the queue reports it delivered, so Hold is not queued", async () => {
    const svc = await wentInDoubt();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9000 });
    await until(() => item(svc)?.decision?.delivery?.state === "delivered");
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "ship" } } });
    expect(answers()[0]).toMatchObject({ escalationId: "ny-7", choice: { key: "ship" }, at: T0 + 9000 });
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "already_answered" });
    expect(rig.fleet.deliveryCalls).toHaveLength(1);
  });
  it("an answer whose put went in doubt counts as given once the queue reports it typed or held, so Hold is not queued", async () => {
    const svc = await wentInDoubt();
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.status === "answered");
    expect(item(svc)).toMatchObject({ decision: { choice: { key: "ship" }, delivery: { state: "queued" } }, waiting: "typed" });
    expect(answers()).toEqual([]);
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "already_answered" });
    expect(rig.fleet.deliveryCalls).toHaveLength(1);
    rig.fleet.moveDelivery(ID, { state: "held" });
    await until(() => item(svc)?.waiting === "held");
    expect(item(svc)?.status).toBe("answered");
  });

  it("a hub restart keeps following it: delivered while the hub was down, recorded once at start", async () => {
    const before = await start();
    await ship(before);
    running[0]?.queue.stop();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9000 });
    const after = await start();
    await until(() => answers().length === 1);
    expect(item(after)).toMatchObject({ status: "answered", decision: { delivery: { state: "delivered", at: T0 + 9000 } } });
  });

  it("a manager mid-restart is no refusal: its sticky name waits on its node", async () => {
    const svc = await start();
    await rig.client.lanes();                                                  // the fleet saw the manager's window
    delete backend.panes["%0"];
    svc.poll();
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "ship" }, "r1")).toMatchObject({ ok: true });
    expect(rig.fleet.deliveryCalls[0]).toMatchObject({ lane: "manager" });
  });

  it("asked again while queued: its delivery is withdrawn, and the new ask is open", async () => {
    const svc = await start();
    await ship(svc);
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    await until(() => rig.fleet.cancels.includes(ID));
    await until(() => rig.fleet.deliveries.get(ID)?.delivery.state === "given_up");
    expect(item(svc)).toMatchObject({ status: "open", askedAgain: true });
  });

  it("restated in place while queued (same id and time, new wording): the queued answer is withdrawn", async () => {
    const svc = await start();
    await ship(svc);
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [{ id: "ny-7", kind: "tap", question: "Ship tomorrow morning instead?",
      options: [{ key: "ship", label: "Ship it" }, { key: "hold", label: "Hold for a day" }] }], needsYouClosed: [] }));
    svc.poll();
    await until(() => rig.fleet.cancels.includes(ID));
    await until(() => rig.fleet.deliveries.get(ID)?.delivery.state === "given_up");
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
  });

  it("an answer to one ask is not the Decision of the ask restated while that answer was being queued", async () => {
    const real = fleetDeliveries(rig.client);
    let release = (): void => {};
    let wait: Promise<void> | null = null;
    const deliveries: Deliveries = { ...real, deliver: async d => { const out = await real.deliver(d); if (wait) await wait; return out; } };
    const svc = await start({ deliveries });
    wait = new Promise<void>(r => { release = r; });
    const pending = ship(svc);
    await until(() => rig.fleet.deliveryCalls.length >= 1);
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    release();
    expect(await pending).toMatchObject({ ok: false, problem: "changed" });
    await until(() => rig.fleet.cancels.includes(ID));
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
  });

  it("an older answer delivered while a newer one is still being queued is recorded", async () => {
    const real = fleetDeliveries(rig.client);
    let release = (): void => {};
    let wait: Promise<void> | null = null;
    const deliveries: Deliveries = { ...real, deliver: async d => { const out = await real.deliver(d); if (wait) await wait; return out; } };
    const svc = await start({ deliveries });
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    wait = new Promise<void>(r => { release = r; });
    const pending = svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2");
    await until(() => rig.fleet.deliveryCalls.length >= 2);
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 40_000 });
    await until(() => store.managerDelivery(ID)?.state === "delivered");
    release();
    expect(await pending).toMatchObject({ ok: true });
    expect(answers().map(a => (a as { choice: { key?: string } }).choice.key)).toEqual(["ship"]);
  });

  it("asked again after it was typed: delivered, it answers the ask it was given for; its echo never answers the new one (ADR-0010 H1)", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000), tap("e1", T0 + 40_000)];   // the typed line's echo
    svc.poll();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 40_000 });
    await until(() => answers().length === 1);
    expect(answers()[0]).toMatchObject({ escalationId: "ny-7", at: T0 + 40_000 });
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "open", decision: null, askedAgain: true });
    manager = [...manager, tap("e2", T0 + 50_000)];                                              // the same tap again: a new answer
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere", choice: { key: "ship" } } });
  });

  it("a later tap of the same line is the new ask's answer once the old echo has left the history", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9000 });
    await until(() => answers().length === 1);
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000), tap("e1", T0 + 40_000)];
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
    manager = [buttons("m2", T0 + 30_000), tap("e2", T0 + 50_000)];                              // the echo scrolled out; this tap is new
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere", choice: { key: "ship" } } });
  });

  it("the fleet down: nothing counts as given, and the ask stays open (spec §10)", async () => {
    const svc = await start();
    await rig.fleet.setStatus("pc", "offline");
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "node_offline" });
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
    expect(store.managerDelivery(ID)).toBeNull();
  });
});

describe("the switch off", () => {
  it("types the answer directly, under the same key the queue would use (negative control)", async () => {
    const svc = await start({ on: false });
    expect(await ship(svc)).toMatchObject({ ok: true });
    expect(rig.fleet.deliveryCalls).toEqual([]);
    expect(backend.typed).toEqual([{ pane: "%0", text: "[tap ny-7] ship (Ship it)", key: ID }]);
  });

  it("an answer still in doubt is never typed directly: its repeat is uncertain, another answer answer_in_doubt (ruling 49)", async () => {
    const svc = await start({ on: false });
    // In doubt: its cancel at start went unanswered, so its row is still "sending".
    store.saveManagerDelivery({ deliveryId: ID, kind: "answer", escalationId: "ny-7", ask: "m1", choice: JSON.stringify({ kind: "option", key: "ship", label: "Ship it" }),
      endpointId: "ep1", sessionId: "s1", requestId: "r1", queuedAt: T0, state: "sending", updatedAt: T0 });
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "uncertain" });
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "answer_in_doubt" });
    expect(backend.typed).toEqual([]);
  });

  it("a queued answer is cancelled first, its ask opens again, and a direct answer types it once", async () => {
    const on = await start();
    await ship(on);
    running[0]?.queue.stop();
    const off = await start({ on: false });
    await until(() => item(off)?.status === "open");
    expect(rig.fleet.cancels).toEqual([ID]);
    expect(await ship(off, "r2")).toMatchObject({ ok: true });
    expect(backend.typed.map(t => t.key)).toEqual([ID]);
  });
});

// #29's review cases (its tests went with its inbox; ruling 81), on the queue: each failed there before its fix.
describe("#29's review cases, on the queue", () => {
  const restart = async (o: { on?: boolean } = {}) => { for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); } return start(o); };
  const hold = (svc: EscalationService, request = "r2") => svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, request);
  // A typed, so not withdrawn; the ask asked again (m2) and answered anew with B, queued.
  const answeredAnew = async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    expect(await hold(svc)).toMatchObject({ ok: true, item: { decision: { choice: { key: "hold" } } } });
    return svc;
  };

  it("B3: an older answer that ends after the ask was answered anew leaves the newer Decision, across a restart", async () => {
    const svc = await answeredAnew();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 61_000 });
    await until(() => answers().length === 1);
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, delivery: { state: "queued" } } });
    const after = await restart();
    expect(item(after)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, delivery: { state: "queued" } } });
  });

  it("B7: two answers to one ask, asked again in between: each is recorded once delivered, with its own choice and time", async () => {
    const svc = await answeredAnew();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 61_000 });
    const second = rig.fleet.deliveryCalls[1]?.id ?? "";
    rig.fleet.moveDelivery(second, { state: "delivered", deliveredAt: T0 + 62_000 });
    await until(() => answers().length === 2);
    const recorded = answers().map(a => [(a as { choice: { key: string } }).choice.key, (a as { at: number }).at]);
    expect(recorded.sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual([["ship", T0 + 61_000], ["hold", T0 + 62_000]]);
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, delivery: { state: "delivered", at: T0 + 62_000 } } });
  });

  describe("B5: the queue's word after a restart, before the ask is sighted again", () => {
    // An ask from a button message alone (not on the list): sighted only while the manager's conversation can be read.
    const go = (svc: EscalationService) => svc.answer(auth, "ship-1", { kind: "option", key: "go" }, "r1");
    const away = async () => {
      manager = [{ id: "m1", at: T0 - 60_000, author: { kind: "agent", name: "manager" }, kind: "text", text: "Ship the hotfix?\n\n[buttons ship-1] go=Go | hold=Hold" }];
      const svc = await start();
      expect(await go(svc)).toMatchObject({ ok: true });
      for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
      delete backend.panes["%0"];                                                // the hub restarts while the manager isn't running
      return rig.fleet.deliveryCalls[0]?.id ?? "";
    };
    const back = (svc: EscalationService) => {
      backend.panes["%0"] = { name: "manager", cwd: "/w/manager", screen: "❯ ", sessionId: "s-manager" };
      svc.poll();
      return item(svc, "ship-1");
    };

    it("delivered: recorded at once, and the ask, sighted again, shows it delivered", async () => {
      const id = await away();
      rig.fleet.moveDelivery(id, { state: "delivered", deliveredAt: T0 + 1000 });
      const svc = await start();
      await until(() => answers().length === 1);
      expect(item(svc, "ship-1")).toBeUndefined();
      expect(back(svc)).toMatchObject({ status: "answered", decision: { delivery: { state: "delivered", at: T0 + 1000 } } });
    });

    it("given up: the ask, sighted again, is open, and nothing is recorded", async () => {
      const id = await away();
      rig.fleet.moveDelivery(id, { state: "given_up", why: "expired" });
      const svc = await start();
      await until(() => store.managerDelivery(id)?.state === "given_up");
      expect(back(svc)).toMatchObject({ status: "open", decision: null });
      expect(answers()).toEqual([]);
    });
  });

  it("B8: after restarts, a card's Decision carries only the Decision's own fields", async () => {
    const declared = ["at", "choice", "delivery", "endpointId", "sessionId", "via"];
    await ship(await start());
    let svc = await restart();
    expect(Object.keys(item(svc)?.decision ?? {}).sort()).toEqual(declared);
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9000 });
    await until(() => answers().length === 1);
    svc = await restart();
    expect(Object.keys(item(svc)?.decision ?? {}).sort()).toEqual(declared);
  });

  it("B9: words that are empty once control characters go are refused, and nothing is queued", async () => {
    const svc = await start();
    expect(await svc.answer(auth, "ny-7", { kind: "words", text: " \u001b\u0007\u0000\r\n " }, "r1")).toMatchObject({ ok: false, problem: "empty" });
    expect(rig.fleet.deliveryCalls).toEqual([]);
  });
});

// PR #55's review on the queue: the ask's earlier answers are settled once per answer, before it is queued, as main
// settles them before its inbox and its typed path (round 5.6).
describe("#55's earlier answers, on the queue", () => {
  it("another choice's answer typed directly and never started at its node: settled once, then this answer is queued", async () => {
    const other = "answer:ny-7:m1:option:hold";
    store.startAnswer(other, T0 - 1000, { workerId: MANAGER, request: "desk:r0", label: "Hold for a day" });
    store.setSendStore(other, "st-0");
    const svc = await start({ settle: async key => { store.dropSend(key); return null; } });   // never started there
    const ofAsk = vi.spyOn(store, "answersOfAsk");
    expect(await ship(svc)).toMatchObject({ ok: true, item: { status: "answered", decision: { delivery: { state: "queued" } } } });
    expect(store.send(other)).toBeNull();
    expect(ofAsk).toHaveBeenCalledTimes(1);
    expect(rig.fleet.deliveryCalls).toEqual([{ id: ID, lane: "manager", workerId: null, text: "[tap ny-7] ship (Ship it)" }]);
    expect(backend.typed).toEqual([]);
  });

  it("another choice's answer that its node did type: recorded as the answer, and nothing is queued (E8)", async () => {
    const other = "answer:ny-7:m1:option:hold";
    store.startAnswer(other, T0 - 1000, { workerId: MANAGER, request: "desk:r0", label: "Hold for a day" });
    store.setSendStore(other, "st-0");
    const svc = await start({ settle: async () => ({ ok: false, problem: "duplicate", at: T0 - 500 }) });
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "already_answered" });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" } } });
    expect(rig.fleet.deliveryCalls).toEqual([]);
  });
});

describe("the card's notice (#29's notices, on the queue)", () => {
  it("given up: Not delivered on the open card, still after a restart; answering again clears it", async () => {
    let svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "given_up", why: "expired" });
    await until(() => item(svc)?.status === "open");
    expect(item(svc)?.notice).toBe("Not delivered: the answer never reached the manager. Answer again.");
    for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
    svc = await start();
    expect(item(svc)?.notice).toMatch(/^Not delivered/);
    expect(await ship(svc, "r2")).toMatchObject({ ok: true });
    expect(item(svc)?.notice).toBeUndefined();
  });

  it("the same request again after it was given up: not delivered, nothing queued again", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "given_up", why: "cancelled" });
    await until(() => item(svc)?.status === "open");
    expect(await ship(svc)).toMatchObject({ ok: false, problem: "not_delivered", item: { status: "open" } });
    expect(rig.fleet.deliveryCalls).toHaveLength(1);
  });

  it("delivered late, for the ask before it was asked again: the new ask's card says so (negative control: a new ask after a delivery says nothing)", async () => {
    const svc = await start();
    await ship(svc);
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 61_000 });
    await until(() => answers().length === 1);
    expect(item(svc)).toMatchObject({ status: "open", notice: "This reached the manager late, as an answer to the earlier version of the question." });
    clock = T0 + 120_000;
    manager = [...manager, buttons("m3", T0 + 120_000)];                       // asked again after that delivery
    svc.poll();
    expect(item(svc)?.notice).toBeUndefined();
  });

  it("a given-up answer for an earlier ask says nothing on the new ask", async () => {
    const svc = await start();
    await ship(svc);
    clock = T0 + 60_000;
    manager = [buttons("m1", T0 - 60_000), buttons("m2", T0 + 30_000)];
    svc.poll();
    await until(() => rig.fleet.deliveries.get(ID)?.delivery.state === "given_up");
    await until(() => store.managerDelivery(ID)?.state === "given_up");
    expect(item(svc)).toMatchObject({ status: "open", askedAgain: true });
    expect(item(svc)?.notice).toBeUndefined();
  });
});

describe("an answer #29's inbox left queued (no delivery row here)", () => {
  it("may have been delivered: it stays answered, is never asked again, and nothing is typed or queued (ruling 82)", async () => {
    store.saveDecision("ny-7", { choice: { kind: "option", key: "ship", label: "Ship it" }, at: T0 - 5000, via: "here", endpointId: "ep1", sessionId: "s1", delivery: { state: "queued", at: null } });
    const svc = await start();
    expect(item(svc)).toMatchObject({ status: "answered", decision: { delivery: { state: "uncertain", at: null } } });
    expect(store.decisions()[0]?.decision).toMatchObject({ delivery: { state: "uncertain" } });
    expect(await svc.answer(auth, "ny-7", { kind: "option", key: "hold" }, "r2")).toMatchObject({ ok: false, problem: "already_answered" });
    expect(rig.fleet.deliveryCalls).toEqual([]);
    expect(backend.typed).toEqual([]);
  });
});

it("keeps a main-version time answer queued across a hub restart", async () => {
  manager = [];
  writeFileSync(ledgerPath, JSON.stringify({ needsYou: [
    { id: "ny-7", kind: "time", question: "Call the sample shop", addedAt: new Date(T0 - 60_000).toISOString() },
  ], needsYouClosed: [] }));
  const first = await start();
  expect(await first.answer(auth, "ny-7", { kind: "words", text: "Called." }, "sample-words")).toMatchObject({ ok: true });
  const id = rig.fleet.deliveryCalls[0]!.id;
  const row = store.managerDelivery(id)!;
  // The saved answer contains the version computed by main for this exact list card.
  store.db.prepare("UPDATE manager_deliveries SET choice = ? WHERE delivery_id = ?")
    .run(JSON.stringify({ ...JSON.parse(row.choice!), version: "v556cdf5342" }), id);
  for (const active of running.splice(0)) { active.queue.stop(); active.svc.stop(); }
  store.close();
  store = new Store(dir);
  const after = await start();
  expect(item(after)).toMatchObject({ status: "answered", decision: { delivery: { state: "queued" } } });
  rig.fleet.moveDelivery(id, { state: "delivered", deliveredAt: T0 + 1000 });
  await until(() => store.managerDelivery(id)?.state === "delivered");
  expect(rig.fleet.cancels).toEqual([]);
  expect(answers()).toHaveLength(1);
});

describe("withdrawn owner tasks whose items are still on the list", () => {
  it.each([
    { name: "a queued answer", queued: true, parked: false, restart: false, typed: false },
    { name: "a Later item", queued: false, parked: true, restart: false, typed: false },
    { name: "a queued answer and a Later item after restart", queued: true, parked: true, restart: true, typed: false },
    { name: "a typed answer and a Later item after restart", queued: true, parked: true, restart: true, typed: true },
  ])("preserves $name through an unreadable list", async ({ queued, parked, restart, typed }) => {
    const queuedAsk = { id: "ny-7", kind: "time", question: "Call the sample shop" };
    const parkedAsk = { id: "ny-8", kind: "time", question: "Collect the sample cover" };
    const asks = [...(queued ? [queuedAsk] : []), ...(parked ? [parkedAsk] : [])];
    const list = JSON.stringify({ needsYou: asks });
    writeFileSync(ledgerPath, list);
    manager = restart ? [
      { ...sampleAsk, id: "m7", text: "The sample shop is open.\n\n[buttons ny-7] called=Called | wait=Wait" },
      { ...sampleAsk, id: "m8", text: "The sample cover is ready.\n\n[buttons ny-8] picked=Picked up | wait=Wait" },
    ] : [];
    const filed: { service?: BriefService } = {};
    let svc = await start({ filed });
    const actor = { kind: "manager" as const, name: "manager", token: "sample-manager" };
    const briefs = filed.service!;
    for (const ask of asks) {
      expect(briefs.file({ kind: "markdown", text: `---
kind: task
topic: Sample cover pickup
due: 2026-10-10
minutes: 3
done: I called
ref: ${ask.id}
---
# Confirm the sample pickup

## Why only you
You placed the order.

## Steps
1. Call the shop.

## If you do nothing
The shop gives the slot away.
` }, actor, false).ok).toBe("filed");
      expect(briefs.withdraw(actor, ask.id, "The list has the current instructions.").ok).toBe(true);
      expect(item(svc, ask.id)).toMatchObject({ title: ask.question, status: "open" });
    }

    let later = new DecisionLater(store, () => clock, () => {});
    let watcher = watchDecisions(svc, () => clock, () => {}, later);
    let notices: ReturnType<typeof watchNotifications> | undefined;
    try {
      if (queued) {
        expect(await svc.answer(auth, queuedAsk.id, { kind: "words", text: "Called." }, "sample-call")).toMatchObject({ ok: true });
        expect(item(svc, queuedAsk.id)).toMatchObject({ status: "answered", decision: { delivery: { state: "queued" } } });
      }
      const deliveryId = rig.fleet.deliveryCalls[0]?.id;
      const deliveryState = typed ? "typed" : "queued";
      if (typed && deliveryId) {
        rig.fleet.moveDelivery(deliveryId, { state: "typed", typedAt: T0 });
        await until(() => store.managerDelivery(deliveryId)?.state === "typed");
      }
      const untilAt = T0 + 60 * 60_000;
      if (parked) {
        expect(later.set(item(svc, parkedAsk.id)!, { kind: "hour" })).toBe(true);
        later.reconcile(svc.board().items);
        expect(later.read()(item(svc, parkedAsk.id)!)).toBe(untilAt);
      }
      const before = svc.board().items;
      const laterRows = () => store.db.prepare("SELECT ask_id, version, until_at FROM decision_later").all();
      const savedLater = laterRows();

      writeFileSync(ledgerPath, "{ half-written");
      if (restart) {
        watcher.stop();
        later.stop();
        reopenStore();
        svc = await start({ filed });
        later = new DecisionLater(store, () => clock, () => {});
        watcher = watchDecisions(svc, () => clock, () => {}, later);
        // Wait for a readable list to reconstruct asks with saved state.
        expect(svc.board().items.filter(ask => ask.id !== sampleListItem.id)).toEqual([]);
        notices = watchNotifications(svc);
        manager.push({ ...sampleAsk, at: ++clock });
        svc.poll();
        expect.soft(item(svc, sampleListItem.id)).toMatchObject(sampleUnreadable);
        await notices.flush();
        expect.soft(notices.send).toHaveBeenCalledTimes(1);
      } else {
        svc.poll();
        expect(svc.board().items).toEqual(before.map(({ canUndo: _canUndo, ...ask }) => ({
          ...ask, source: "unreadable", answerable: ask.status === "open" ? "cant_check" : ask.answerable,
        })));
        if (parked) expect(later.read()(item(svc, parkedAsk.id)!)).toBe(untilAt);
      }
      expect(svc.board().ledger.ok).toBe(false);
      expect(laterRows()).toEqual(savedLater);
      if (deliveryId) expect(store.managerDelivery(deliveryId)?.state).toBe(deliveryState);

      writeFileSync(ledgerPath, restart ? JSON.stringify({ needsYou: [...asks, sampleListItem] }) : list);
      svc.poll();
      expect(svc.board().ledger.ok).toBe(true);
      expect(svc.board().items.filter(ask => ask.id !== sampleListItem.id)).toEqual(before);
      if (notices) {
        expect(item(svc, sampleListItem.id)).toMatchObject({ title: sampleListItem.question, source: "open", status: "open" });
        await notices.flush();
        expect(notices.send).toHaveBeenCalledTimes(1);
        notices.stop();
        notices = undefined;
      }
      expect(laterRows()).toEqual(savedLater);
      if (parked) expect(later.read()(item(svc, parkedAsk.id)!)).toBe(untilAt);
      if (deliveryId) {
        expect(store.managerDelivery(deliveryId)?.state).toBe(deliveryState);
        rig.fleet.moveDelivery(deliveryId, { state: "delivered", deliveredAt: T0 + 1000 });
        await until(() => store.managerDelivery(deliveryId)?.state === "delivered");
        expect(answers()).toHaveLength(1);
      }
      expect(rig.fleet.cancels).toEqual([]);
    } finally {
      notices?.stop();
      watcher.stop();
      later.stop();
    }
  });
});

const filedActor = { kind: "manager", name: "manager", token: "sample-filer" } as const;
const queueBrief = (ref?: string) => {
  const guide = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
  const text = guide.split("## An example")[1]!.split("```markdown\n")[1]!.split("\n```")[0]!;
  return {
    kind: "markdown" as const,
    text: text.replace(/\$[\d,]+/g, "two credits").replace("project: support", ref ? `project: support\nref: ${ref}` : "project: support"),
  };
};

it.each(["pending put", "queued", "typed"] as const)("isolates a %s answer when a filed brief is restated", async state => {
  const filed: { service?: BriefService } = {};
  const real = fleetDeliveries(rig.client);
  let release = (): void => {};
  const wait = new Promise<void>(r => { release = r; });
  const deliveries: Deliveries = { ...real, deliver: async d => {
    const out = await real.deliver(d);
    if (state === "pending put" && rig.fleet.deliveryCalls.length === 1) await wait;
    return out;
  } };
  const svc = await start({ filed, deliveries });
  const brief = queueBrief();
  expect(filed.service!.file(brief, filedActor, false)).toMatchObject({ ok: "filed", id: "d-1" });
  const before = item(svc, "d-1")!;
  const pending = svc.answer(auth, "d-1", { kind: "option", key: "b" }, "sample-queued-old", before.version);
  await until(() => rig.fleet.deliveryCalls.length === 1);
  const oldDelivery = rig.fleet.deliveryCalls[0]!.id;
  if (state !== "pending put") expect(await pending).toMatchObject({ ok: true });
  if (state === "typed") {
    rig.fleet.moveDelivery(oldDelivery, { state: "typed", typedAt: clock });
    await until(() => item(svc, "d-1")?.waiting === "typed");
  }
  expect(filed.service!.restate("d-1", brief, filedActor, false)).toMatchObject({ ok: "filed", version: 2 });
  release();
  if (state === "pending put") expect(await pending).toMatchObject({ ok: false, problem: "changed" });
  if (state !== "typed") {
    await until(() => store.managerDelivery(oldDelivery)?.state === "given_up");
    expect(rig.fleet.cancels).toContain(oldDelivery);
  } else {
    // The hub can read a pre-restatement tap after its version has changed.
    manager.push({ id: "sample-old-echo", at: before.askedAt, author: { kind: "principal", name: "You" }, kind: "text", text: "[tap d-1] b (Extend the triage script)" });
    rig.fleet.moveDelivery(oldDelivery, { state: "delivered", deliveredAt: clock });
    await until(() => store.managerDelivery(oldDelivery)?.state === "delivered");
    svc.poll();
  }
  expect(item(svc, "d-1")).toMatchObject({ status: "open", decision: null });
  const current = item(svc, "d-1")!;
  expect(current.version).not.toBe(before.version);
  expect(await svc.answer(auth, "d-1", { kind: "option", key: "b" }, "sample-queued-new", current.version)).toMatchObject({ ok: true });
  expect(rig.fleet.deliveryCalls[1]?.id).not.toBe(oldDelivery);
  expect(store.decisions().find(d => d.id === "d-1")?.decision).toMatchObject({ briefVersion: 2, choice: { key: "b" } });
  reopenStore();
  const after = await start({ filed });
  expect(item(after, "d-1")).toMatchObject({ status: "answered", decision: { briefVersion: 2, choice: { key: "b" } } });
});

type FixtureRow = Record<string, string | number | null>;
type FixtureCase = {
  briefRows: number[];
  at: number;
  history: Message[];
  tables: Record<string, FixtureRow[]>;
  queued: ManagerDeliveryRow[];
};
const legacy = JSON.parse(readFileSync(new URL("./fixtures/open-question-v012.json", import.meta.url), "utf8")) as {
  briefs: FixtureRow[];
  cases: Record<string, FixtureCase>;
};

function loadLegacy(name: string) {
  const snapshot = legacy.cases[name]!;
  clock = snapshot.at + 1;
  manager = [...snapshot.history];
  for (const [table, rows] of Object.entries({ decision_briefs: snapshot.briefRows.map(i => legacy.briefs[i]!), ...snapshot.tables })) {
    for (const row of rows) {
      const keys = Object.keys(row);
      store.db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row));
    }
  }
  for (const row of snapshot.queued) store.saveManagerDelivery(row);
  return snapshot.queued[0];
}

it.each(["answered", "restated", "takenBack"])("starts on the 0.12.0 %s database", async state => {
  loadLegacy(state);
  const filed: { service?: BriefService } = {};
  const svc = await start({ filed });
  expect(item(svc, "d-1")).toMatchObject(state === "answered"
    ? { status: "answered", decision: { choice: { key: "b", label: "Extend the triage script" } } }
    : { status: "open", decision: null });
  if (state === "takenBack") expect(item(svc, "d-1")).toMatchObject({ takeBacks: 1 });
});

it.each(["queued", "typed", "inDoubt", "differentKey", "differentLabel", "confirmedAtStart"])("follows the 0.12.0 %s delivery under its competing message", async state => {
  const starting = state === "confirmedAtStart";
  const row = loadLegacy(starting ? "inDoubt" : state)!;
  const port = fleetDeliveries(rig.client);
  const deliveries = starting ? port : { ...port, get: async () => "unavailable" as const };
  const filed: { service?: BriefService } = {};
  const warn = vi.spyOn(log, "warn");
  try {
    await port.deliver({ id: row.deliveryId, lane: "manager", text: row.body! });
    if (starting) rig.fleet.moveDelivery(row.deliveryId, { state: "delivered", deliveredAt: ++clock });
    const svc = await start({ filed, deliveries });
    const { key, label } = JSON.parse(row.choice!) as { key: string; label: string };
    const choice = { key, label };
    if (!starting) {
      // Let a cancellation sent by the first poll reach the fleet before it delivers.
      await port.get(row.deliveryId);
      if (state !== "inDoubt") expect.soft(item(svc, "d-1")).toMatchObject({ status: "answered", decision: { choice } });
      rig.fleet.moveDelivery(row.deliveryId, { state: "typed", typedAt: ++clock });
      rig.fleet.moveDelivery(row.deliveryId, { state: "delivered", deliveredAt: ++clock });
    }
    await until(() => store.managerDelivery(row.deliveryId)?.state === "delivered");
    expect.soft(rig.fleet.cancels).toEqual([]);
    expect.soft(item(svc, "d-1")).toMatchObject({ status: "answered", decision: { choice, delivery: { state: "delivered" } } });
    const different = state === "differentKey" || state === "differentLabel";
    expect(filed.service!.show(filedActor, "d-1")).toMatchObject({ ok: true, request: { answer: different ? null : choice } });
    if (different) expect(warn.mock.calls).toContainEqual(["Legacy answer used a different card for d-1"]);
  } finally { warn.mockRestore(); }
});

it("keeps a 0.12.0 settled answer when its open list item outlives the brief card", async () => {
  loadLegacy("settled");
  const filed: { service?: BriefService } = {};
  const svc = await start({ filed });
  expect(item(svc)).toMatchObject({ status: "settled", decision: { choice: { key: "b" } } });
  clock += 4 * 86_400_000;
  svc.poll();
  expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "b" } } });
  reopenStore();
  expect(item(await start({ filed }))).toMatchObject({ status: "answered", decision: { choice: { key: "b" } } });
});

it("finds the 0.12.0 in-doubt key of a same-tick restatement", async () => {
  const row = loadLegacy("sameTick")!;
  const port = fleetDeliveries(rig.client);
  const svc = await start({ filed: {}, deliveries: { ...port, get: async () => "unavailable" } });
  const result = await svc.answer(auth, "d-1", { kind: "option", key: "a" }, "sample-other-choice");
  expect(result).toMatchObject({ ok: false, problem: "answer_in_doubt" });
  expect(rig.fleet.deliveryCalls).toEqual([]);
  expect(store.managerDelivery(row.deliveryId)?.state).toBe("sending");
});

it("files a restatement after the old tap even in the same tick", async () => {
  const filed: { service?: BriefService } = {};
  const svc = await start({ filed });
  expect(filed.service!.file(queueBrief(), filedActor, false).ok).toBe("filed");
  manager.push({ ...tap("sample-v1-tap", clock), text: "[tap d-1] b (Extend the triage script)" });
  svc.poll();
  expect(item(svc, "d-1")?.decision?.choice).toMatchObject({ key: "b" });
  const revised = queueBrief();
  revised.text = revised.text.replaceAll("Extend the triage script", "Expand the triage script");
  expect(filed.service!.restate("d-1", revised, filedActor, false)).toMatchObject({ ok: "filed", version: 2 });
  expect(item(svc, "d-1")).toMatchObject({ status: "open", decision: null, askedAt: T0 + 1, messageId: null });
  expect(filed.service!.show(filedActor, "d-1")).toMatchObject({ ok: true, request: { answer: null } });
});

it.each([
  ["without competing buttons after restart", null, true],
  ["with competing d-1 buttons after restart", "d-1", true],
  ["with competing ny-7 buttons in the same run", "ny-7", false],
] as const)("takes a fresh tap after the original echo leaves history (%s)", async (_, competing, restart) => {
  const ref = competing === "ny-7" ? competing : undefined;
  const id = ref ?? "d-1";
  const brief = queueBrief(ref);
  const line = `[tap ${id}] b (Extend the triage script)`;
  const filed: { service?: BriefService } = {};
  let svc = await start({ filed });
  expect(filed.service!.file(brief, filedActor, false).ok).toBe("filed");
  clock++;
  expect(await svc.answer(auth, id, { kind: "option", key: "b" }, "sample-first-choice")).toMatchObject({ ok: true });
  const delivery = rig.fleet.deliveryCalls[0]!.id;
  rig.fleet.moveDelivery(delivery, { state: "typed", typedAt: ++clock });
  const deliveredAt = ++clock;
  rig.fleet.moveDelivery(delivery, { state: "delivered", deliveredAt });
  await until(() => store.managerDelivery(delivery)?.state === "delivered");
  manager.push({ ...tap("sample-v1-echo", deliveredAt), text: line });
  svc.poll();
  if (!restart) manager.pop();
  clock++;
  expect(filed.service!.restate(id, brief, filedActor, false)).toMatchObject({ ok: "filed", version: 2 });
  if (restart) {
    reopenStore();
    manager = competing === "d-1" ? [{
      ...buttons("sample-competing", T0),
      text: "Choose the sample bins.\n\n[buttons d-1] a=Keep the blue bins | b=Bring green bins",
    }] : [];
  }
  clock = deliveredAt + (competing ? 5001 : 2);
  manager.push({ ...tap("sample-v2-tap", clock), text: line });
  if (restart) svc = await start({ filed });
  else svc.poll();
  expect(item(svc, id)).toMatchObject({ status: "answered", decision: { via: "elsewhere", at: clock, briefVersion: 2 } });
});

it.each(["settled", "withdrawn", "withdrawn task"] as const)("reopens an answered %s brief only for a newer buttons question", async state => {
  manager = [];
  const filed: { service?: BriefService } = {};
  let svc = await start({ filed });
  const task = state === "withdrawn task";
  const request = task ? { kind: "markdown" as const, text: `---
kind: task
topic: Sample cover pickup
due: 2026-10-10
minutes: 3
ref: ny-7
---
# Confirm the sample pickup

## Why only you
You placed the order.

## Steps
1. Call the shop.

## If you do nothing
The shop gives the slot away.
` } : queueBrief("ny-7");
  expect(filed.service!.file(request, filedActor, false)).toMatchObject({ ok: "filed", id: "ny-7" });
  clock += 10;
  expect(await svc.answer(auth, "ny-7", task ? { kind: "words", text: "Called." } : { kind: "option", key: "b" }, "sample-first")).toMatchObject({ ok: true });
  const answeredAt = clock;
  const delivery = rig.fleet.deliveryCalls[0]!.id;
  rig.fleet.moveDelivery(delivery, { state: "typed", typedAt: ++clock });
  rig.fleet.moveDelivery(delivery, { state: "delivered", deliveredAt: ++clock });
  await until(() => item(svc)?.decision?.delivery?.state === "delivered");
  expect(state === "settled" ? filed.service!.settle(filedActor, "ny-7", null)
    : filed.service!.withdraw(filedActor, "ny-7", "The sample was handled.")).toMatchObject({ ok: true });

  if (!task) clock += 4 * 86_400_000;
  svc.poll();
  const answered = { status: "answered", decision: { at: answeredAt, briefVersion: 1 } };
  expect.soft(item(svc)).toMatchObject(answered);

  manager.push(buttons("sample-older-buttons", answeredAt - 1));
  svc.poll();
  expect.soft(item(svc)).toMatchObject(answered);

  const fresh = { ...buttons("sample-new-buttons", ++clock), text: "The sample is ready now.\n\n[buttons ny-7] send=Send the sample | wait=Wait" };
  manager.push(fresh);
  svc.poll();
  const open = { status: "open", answerable: null, decision: null, messageId: "sample-new-buttons" };
  expect.soft(item(svc)).toMatchObject(open);

  manager.pop();
  reopenStore();
  svc = await start({ filed });
  expect.soft(item(svc)).toMatchObject(answered);
  manager.push(fresh);
  reopenStore();
  svc = await start({ filed });
  expect.soft(item(svc)).toMatchObject(open);
  const verified = { ...auth, session: { ...auth.session, startedAt: clock, lastSeenAt: clock, verifiedAt: clock } };
  expect(await svc.answer(verified, "ny-7", { kind: "option", key: "send" }, "sample-follow-up")).toMatchObject({ ok: true });
});

it("keeps a restated ref open when a typed answer echoes beside competing buttons", async () => {
  const filed: { service?: BriefService } = {};
  const svc = await start({ filed });
  const brief = queueBrief("ny-7");
  expect(filed.service!.file(brief, filedActor, false)).toMatchObject({ ok: "filed", id: "ny-7" });
  expect(await svc.answer(auth, "ny-7", { kind: "option", key: "b" }, "sample-typed-choice")).toMatchObject({ ok: true });
  const delivery = rig.fleet.deliveryCalls[0]!.id;
  rig.fleet.moveDelivery(delivery, { state: "typed", typedAt: ++clock });
  await until(() => item(svc)?.waiting === "typed");
  clock++;
  expect(filed.service!.restate("ny-7", brief, filedActor, false)).toMatchObject({ ok: "filed", version: 2 });
  manager.push({ ...tap("sample-late-echo", ++clock), text: "[tap ny-7] b (Extend the triage script)" });
  rig.fleet.moveDelivery(delivery, { state: "delivered", deliveredAt: clock });
  await until(() => store.managerDelivery(delivery)?.state === "delivered");
  svc.poll();
  expect(item(svc)).toMatchObject({ status: "open", decision: null, briefVersion: 2 });
  expect(filed.service!.show(filedActor, "ny-7")).toMatchObject({ ok: true, request: { answer: null } });
});

it.each(["pane tap", "queued answer", "tap after a queued answer"] as const)("files the restatement after a later %s in the same tick", async source => {
  const filed: { service?: BriefService } = {};
  const svc = await start({ filed });
  expect(filed.service!.file(queueBrief(), filedActor, false).ok).toBe("filed");
  clock += 1000;
  if (source !== "pane tap") {
    expect(await svc.answer(auth, "d-1", { kind: "option", key: "b" }, "sample-older-choice")).toMatchObject({ ok: true });
    if (source === "tap after a queued answer") clock++;
  }
  if (source !== "queued answer") {
    manager.push({ ...tap("sample-last-tap", clock), text: "[tap d-1] a (Keep manual triage)" });
    if (source === "pane tap") svc.poll();
  }
  const last = clock;
  expect(filed.service!.restate("d-1", queueBrief(), filedActor, false)).toMatchObject({ ok: "filed", version: 2 });
  expect(store.brief("d-1")?.filedAt).toBe(last + 1);
  expect(item(svc, "d-1")).toMatchObject({ status: "open", decision: null, askedAt: last + 1 });
  const queued = rig.fleet.deliveryCalls[0];
  if (queued) await until(() => store.managerDelivery(queued.id)?.state === "given_up");
});
