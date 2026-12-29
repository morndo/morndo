// Taking an answer back (E15): one still queued is withdrawn and nothing is typed; one typed is followed by a line that
// says so, on the same route, and the question opens only once that line is accepted. Each asking after that types its
// answer again, and no restart or late word from the queue brings the old answer back. Over the fake fleet on a real Unix
// socket; a synthetic list and conversation.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endpointId, sessionId, type Message } from "@morndo/domain";
import { Store } from "../src/adapters/store.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import type { Delivery } from "@morndo/protocol";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { watchDecisions } from "../src/application/cockpit-views/decisions.ts";
import { EscalationService, type SettleInDoubt, type Watch } from "../src/application/escalation-service.ts";
import { ManagerQueue } from "../src/application/manager-queue.ts";
import { SendInDoubt, type Deliveries, type SendOutcome } from "../src/application/ports.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { localNode, memoryBackend, until } from "./helpers/fake-fleet.ts";
import { fleetRig, type FleetRig } from "./helpers/hub-mode.ts";

const T0 = Date.UTC(2026, 9, 8, 9);
const MANAGER = "pc.aaaaaaaa.0";
const ID = "hub:answer:ny-7:m1:option:ship";
const UNTAP = "[untap ny-7] The answer \"ship (Ship it)\" is taken back. Do not act on it; the question is open again. If you already acted on it, say so now.";
let dir: string;
let store: Store;
let ledgerPath: string;
let rig: FleetRig;
let clock: number;
let manager: Message[];
let typed: string[];
let running: { queue: ManagerQueue; svc: EscalationService }[] = [];

const auth: Authenticated = {
  session: { id: sessionId("s1"), endpointId: endpointId("ep1"), startedAt: T0, lastSeenAt: T0, verifiedAt: T0 + 1e9, endedAt: null, endReason: null },
  endpoint: { id: endpointId("ep1"), name: "Mac", credential: { id: "c", publicKey: new Uint8Array([1]), counter: 0, transports: [] }, pairedAt: 0, pairedWith: "t" as never, lastSeenAt: T0, revokedAt: null },
};
const buttons: Message = { id: "m1", at: T0 - 60_000, author: { kind: "agent", name: "manager" }, kind: "text", text: "Ready to ship.\n\n[buttons ny-7] ship=Ship it | hold=Hold for a day" };
const tapped = (id: string, at: number): Message => ({ id, at, author: { kind: "principal", name: "You" }, kind: "text", text: "[tap ny-7] ship (Ship it)" });
const untapped = (id: string, at: number): Message => ({ id, at, author: { kind: "principal", name: "You" }, kind: "text", text: UNTAP });
const watch: Watch = {
  workers: () => [{ id: MANAGER, name: "manager" }],
  history: id => (id === MANAGER ? manager : []),
  openQuestions: () => [],
  screen: () => undefined,
};
const list = (closed: boolean) => writeFileSync(ledgerPath, JSON.stringify(closed
  ? { needsYou: [], needsYouClosed: [{ id: "ny-7", kind: "tap", question: "Ship the demo release tonight?", closedAt: new Date(T0).toISOString(), resolution: "Shipped" }] }
  : { needsYou: [{ id: "ny-7", kind: "tap", question: "Ship the demo release tonight?",
    options: [{ key: "ship", label: "Ship it" }, { key: "hold", label: "Hold for a day" }] }], needsYouClosed: [] }));

beforeEach(async () => {
  clock = T0;
  dir = mkdtempSync(join(tmpdir(), "morndo-takeback-"));
  store = new Store(dir);
  ledgerPath = join(dir, "ledger.json");
  list(false);
  manager = [buttons];
  typed = [];
  rig = await fleetRig([localNode("pc", "aaaaaaaa", memoryBackend({ "%0": { name: "manager", cwd: "/w/manager", screen: "❯ ", sessionId: "s-manager" } }))]);
});
afterEach(async () => {
  for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
  await rig.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

type Send = (pane: string, text: string, key: string) => Promise<SendOutcome>;
const accepts: Send = async (_pane, text) => { typed.push(text); return { problem: null, typedAt: clock }; };
async function start(o: { on?: boolean; send?: Send; settle?: SettleInDoubt; deliveries?: Deliveries } = {}) {
  const queue = new ManagerQueue({ store, deliveries: o.deliveries ?? fleetDeliveries(rig.client), lane: "manager", on: o.on ?? true, now: () => clock, pollMs: 60_000 });
  const svc = new EscalationService({
    watch, ledger: ledgerReader(ledgerPath, () => clock), store, managerName: "manager", now: () => clock,
    send: o.send ?? accepts, queue, ...(o.settle ? { settle: o.settle } : {}),
  });
  await queue.start();
  svc.poll();
  running.push({ queue, svc });
  return svc;
}
const item = (svc: EscalationService) => svc.board().items.find(i => i.id === "ny-7");
const audit = (type: string) => store.audit(50).filter(a => a.type === type).map(a => a.body);
const answer = (svc: EscalationService, key: string, request: string) => svc.answer(auth, "ny-7", { kind: "option", key }, request);
const takeBack = (svc: EscalationService, request: string) => svc.takeBack(auth, "ny-7", request);
const calls = () => rig.fleet.deliveryCalls.map(c => [c.id, c.text]);

describe("through the manager's queue", () => {
  it("an answer still queued is cancelled: nothing is typed or said, and the same option goes again under a new key", async () => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    expect(item(svc)?.canUndo).toBe(true);
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    expect(rig.fleet.deliveries.get(ID)?.delivery.state).toBe("given_up");
    expect(calls()).toEqual([[ID, "[tap ny-7] ship (Ship it)"]]);
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
    expect(item(svc)?.notice).toBeUndefined();
    expect(item(svc)?.canUndo).toBeUndefined();
    expect(await answer(svc, "ship", "r2")).toMatchObject({ ok: true, item: { status: "answered" } });
    expect(calls().at(-1)).toEqual(["hub:answer:ny-7:m1+u1:option:ship", "[tap ny-7] ship (Ship it)"]);
  });

  it("an answer delivered is followed by one take-back line on the same route", async () => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9 });
    await until(() => item(svc)?.decision?.delivery?.state === "delivered");
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    expect(calls()).toEqual([[ID, "[tap ny-7] ship (Ship it)"], ["hub:untap:ny-7:m1", UNTAP]]);
    expect(typed).toEqual([]);
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
    expect(await takeBack(svc, "u2")).toMatchObject({ ok: false, problem: "no_answer", message: "There is no answer to take back." });
    expect(calls()).toHaveLength(2);
    expect(audit("AnswerTakenBack")).toEqual([{ type: "AnswerTakenBack", escalationId: "ny-7", endpointId: "ep1", sessionId: "s1", at: T0 }]);
  });

  it("an answer in words is named, never quoted", async () => {
    const svc = await start();
    await svc.answer(auth, "ny-7", { kind: "words", text: "After the smoke test" }, "r1");
    rig.fleet.moveDelivery(calls()[0]![0]!, { state: "delivered", deliveredAt: T0 + 9 });
    await until(() => item(svc)?.decision?.delivery?.state === "delivered");
    await takeBack(svc, "u1");
    expect(calls().at(-1)?.[1]).toContain("The answer \"your owner's words\" is taken back.");
  });

  it("an answer typed already is told, and its later delivery neither answers again nor goes unrecorded", async () => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    expect(calls().at(-1)?.[1]).toBe(UNTAP);
    rig.fleet.moveDelivery(ID, { state: "delivered", deliveredAt: T0 + 9 });
    await until(() => audit("EscalationAnswered").length === 1);
    svc.poll();
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
    expect(store.decisions()).toEqual([]);
  });

  it("an answer whose delivery is uncertain stays", async () => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    rig.fleet.moveDelivery(ID, { state: "uncertain" });
    await until(() => item(svc)?.decision?.delivery?.state === "uncertain");
    expect(item(svc)?.canUndo).toBeUndefined();
    expect(await takeBack(svc, "u1")).toMatchObject({ ok: false, problem: "uncertain" });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "ship" } } });
    expect(calls()).toHaveLength(1);
  });
});

describe("typed directly", () => {
  it("A, taken back, B, taken back, A: every answer is typed, and only the last one stands", async () => {
    const svc = await start({ on: false });
    for (const [key, request] of [["ship", "r1"], ["hold", "r2"], ["ship", "r3"]] as const) {
      expect(await answer(svc, key, request)).toMatchObject({ ok: true, item: { status: "answered" } });
      if (request !== "r3") expect(await takeBack(svc, `undo-${request}`)).toEqual({ ok: true });
    }
    expect(typed.map(line => line.startsWith("[untap ") ? "untap" : line.split(" ")[2])).toEqual(["ship", "untap", "hold", "untap", "ship"]);
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "ship" } } });
  });

  it("a restarted hub shows the question open, though the old tap line is still in the pane", async () => {
    const svc = await start({ on: false });
    await answer(svc, "ship", "r1");
    manager = [buttons, tapped("m2", T0 + 1)];
    clock = T0 + 5000;
    await takeBack(svc, "u1");
    for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
    // A pane read anew may stamp its old lines again: the line seen before the take-back still answers nothing.
    manager = [buttons, tapped("m2", T0 + 60_000)];
    clock = T0 + 120_000;
    const after = await start({ on: false });
    expect(item(after)).toMatchObject({ status: "open", decision: null });
    // A tap typed by hand after the take-back is a new answer: it follows the untap line.
    manager = [...manager, untapped("m3", T0 + 5000), tapped("m4", T0 + 90_000)];
    after.poll();
    expect(item(after)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
    expect(item(after)?.canUndo).toBeUndefined();
  });

  it("a take-back line that may not have arrived leaves the answer; its node's word settles it, typed once", async () => {
    let lose = true;
    const send: Send = async (pane, text, key) => {
      if (text.startsWith("[untap") && lose) { lose = false; typed.push(text); throw new SendInDoubt("store-1", "lost", { storeSeq: 1 }); }
      return accepts(pane, text, key);
    };
    const svc = await start({ on: false, send, settle: async () => ({ ok: false, problem: "duplicate", at: T0 }) });
    await answer(svc, "ship", "r1");
    expect(await takeBack(svc, "u1")).toMatchObject({ ok: false, problem: "not_told" });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "ship" } } });
    expect(await takeBack(svc, "u2")).toEqual({ ok: true });
    expect(typed.filter(line => line === UNTAP)).toHaveLength(1);
    expect(item(svc)).toMatchObject({ status: "open", decision: null });
  });

  it("a refused line leaves the answer in place", async () => {
    const send: Send = async (pane, text, key) => text.startsWith("[untap") ? { problem: "busy" } as SendOutcome : accepts(pane, text, key);
    const svc = await start({ on: false, send });
    await answer(svc, "ship", "r1");
    expect(await takeBack(svc, "u1")).toMatchObject({ ok: false, problem: "not_told" });
    expect(item(svc)).toMatchObject({ status: "answered", canUndo: true });
    expect(audit("AnswerTakenBack")).toEqual([]);
  });

  it("while a take-back is being typed, a second one and a new answer are refused", async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send: Send = async (pane, text, key) => { if (text.startsWith("[untap")) await gate; return accepts(pane, text, key); };
    const svc = await start({ on: false, send });
    await answer(svc, "ship", "r1");
    const first = takeBack(svc, "u1");
    expect(await takeBack(svc, "u2")).toMatchObject({ ok: false, problem: "in_progress" });
    expect(await answer(svc, "hold", "r2")).toMatchObject({ ok: false, problem: "in_progress" });
    release();
    expect(await first).toEqual({ ok: true });
    expect(typed.filter(line => line === UNTAP)).toHaveLength(1);
  });

  it("an asker that settles while the line is on its way keeps the answer", async () => {
    const send: Send = async (pane, text, key) => { if (text.startsWith("[untap")) list(true); return accepts(pane, text, key); };
    const svc = await start({ on: false, send });
    await answer(svc, "ship", "r1");
    expect(await takeBack(svc, "u1")).toMatchObject({ ok: false, problem: "acted" });
    expect(item(svc)).toMatchObject({ status: "settled", decision: { choice: { key: "ship" } } });
  });
});

const open = (svc: EscalationService) => expect(item(svc)).toMatchObject({ status: "open", decision: null });
const see = (svc: EscalationService, ...lines: Message[]) => { manager = [buttons, ...lines]; svc.poll(); };
const restart = async (o: Parameters<typeof start>[0]) => {
  for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
  return start(o);
};

describe("an answer line read after the take-back", () => {
  it.each(["typed", "delivered"] as const)("an answer %s whose line is read late never answers the question again", async state => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    rig.fleet.moveDelivery(ID, state === "typed" ? { state, typedAt: T0 + 5 } : { state, deliveredAt: T0 + 9 });
    await until(() => (state === "typed" ? item(svc)?.waiting === "typed" : item(svc)?.decision?.delivery?.state === "delivered"));
    clock = T0 + 5000;
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    see(svc, tapped("m2", T0 + 50_000));
    open(svc);
    see(svc, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000));
    open(svc);
    // Another reading of the same lines, without the untap line's place in it.
    see(svc, tapped("m2", T0 + 50_000));
    open(svc);
  });

  it("the untap line read once counts across a restart and after it left the window", async () => {
    const svc = await start({ on: false });
    await answer(svc, "ship", "r1");
    clock = T0 + 5000;
    await takeBack(svc, "u1");
    const unread = await restart({ on: false });
    see(unread, tapped("m2", T0 + 50_000));
    open(unread);
    see(unread, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000));
    const after = await restart({ on: false });
    see(after);
    see(after, tapped("m4", T0 + 90_000));
    expect(item(after)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });

  it("A, taken back, B, with A's lines read late: B stands", async () => {
    const svc = await start({ on: false });
    await answer(svc, "ship", "r1");
    clock = T0 + 5000;
    await takeBack(svc, "u1");
    expect(await answer(svc, "hold", "r2")).toMatchObject({ ok: true });
    see(svc, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000));
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, via: "here" }, canUndo: true });
  });

  it("two take-backs wait for two untap lines", async () => {
    const svc = await start({ on: false });
    for (const request of ["r1", "r2"]) {
      await answer(svc, "ship", request);
      clock += 1000;
      await takeBack(svc, `undo-${request}`);
    }
    see(svc, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000), tapped("m4", T0 + 52_000));
    open(svc);
    see(svc, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000), tapped("m4", T0 + 52_000), untapped("m5", T0 + 53_000));
    open(svc);
  });

  it("the answer and the take-back recorded as one message answer nothing", async () => {
    const svc = await start({ on: false });
    await answer(svc, "ship", "r1");
    clock = T0 + 5000;
    await takeBack(svc, "u1");
    see(svc, { ...tapped("m2", T0 + 50_000), text: `[tap ny-7] ship (Ship it)\n${UNTAP}` });
    open(svc);
    // The untap line in it was read: a later tap is a new answer.
    see(svc, { ...tapped("m2", T0 + 50_000), text: `[tap ny-7] ship (Ship it)\n${UNTAP}` }, tapped("m3", T0 + 60_000));
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });

  it("a take-back cancelled in the queue typed nothing and waits for no line", async () => {
    const svc = await start();
    await answer(svc, "ship", "r1");
    clock = T0 + 5000;
    await takeBack(svc, "u1");
    see(svc, tapped("m2", T0 + 50_000));
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });
});

describe("an asker that was never told of a take-back", () => {
  const NOT_TOLD = "The asker was not told that you took your answer back. Tell them yourself.";
  const UNTAP_ID = "hub:untap:ny-7:m1";
  async function told(svc: EscalationService) {
    await answer(svc, "ship", "r1");
    rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
    clock = T0 + 5000;
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    expect(item(svc)?.notice).toBeUndefined();
  }
  const view = (svc: EscalationService) => {
    const watched = watchDecisions(svc, () => clock, () => {});
    const queued = item(svc)!;
    const got = watched.read(`ny-7--${queued.version}`);
    watched.stop();
    return got;
  };

  it("says so on the open question when the fleet gives the line up, until a new answer", async () => {
    const svc = await start();
    await told(svc);
    rig.fleet.moveDelivery(UNTAP_ID, { state: "given_up", why: "expired" });
    await until(() => item(svc)?.notice === NOT_TOLD);
    expect(view(svc)?.ifNoAnswer).toBe(NOT_TOLD);
    // The old answer, still in the asker's input, is read after all: it answers nothing.
    see(svc, tapped("m2", T0 + 50_000));
    open(svc);
    expect(await answer(svc, "hold", "r2")).toMatchObject({ ok: true });
    expect(item(svc)?.notice).toBeUndefined();
  });

  it("says so when a start with the queue off cancels the line, and keeps saying it across restarts", async () => {
    const svc = await start();
    await told(svc);
    const off = await restart({ on: false });
    await until(() => item(off)?.notice === NOT_TOLD);
    const again = await restart({ on: false });
    expect(item(again)?.notice).toBe(NOT_TOLD);
    list(true);
    again.poll();
    expect(item(again)).toMatchObject({ status: "settled" });
    expect(item(again)?.notice).toBeUndefined();
  });
});

const DOUBT = "The hub can't tell yet whether the asker was told. Your answer stands until it knows.";
const NOT_TOLD = "The asker was not told that you took your answer back. Tell them yourself.";
type Deliver = Parameters<Deliveries["deliver"]>[0];
// The fleet, except for the take-back line: what it answers to that one, and what it says of it later, are the test's.
function untapLine(how: (d: Deliver, hear: (state: Delivery["state"]) => void) => Awaited<ReturnType<Deliveries["deliver"]>>) {
  const real = fleetDeliveries(rig.client);
  let listener: (d: Delivery) => void = () => {};
  const puts: string[] = [];
  const hear = (state: Delivery["state"]) => listener({
    id: puts.at(-1)!, node: "pc", target: { lane: "manager" }, state, queuedAt: T0, notAfter: T0 + 86_400_000,
  });
  const deliveries: Deliveries = {
    ...real,
    deliver: async d => { if (!d.id.startsWith("hub:untap:")) return real.deliver(d); puts.push(d.id); return how(d, hear); },
    subscribe: (on, onOpen) => { listener = on; return real.subscribe(on, onOpen); },
    get: async id => (id.startsWith("hub:untap:") ? "unavailable" : real.get(id)),
  };
  return { deliveries, hear, puts };
}
const inDoubt = () => ({ ok: false as const, inDoubt: true as const });
async function typedAnswer(svc: EscalationService) {
  await answer(svc, "ship", "r1");
  rig.fleet.moveDelivery(ID, { state: "typed", typedAt: T0 + 5 });
  await until(() => item(svc)?.waiting === "typed");
  clock = T0 + 5000;
}
const answered = (svc: EscalationService) => expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "ship" } } });
const takenBack = () => expect(audit("AnswerTakenBack")).toEqual([{ type: "AnswerTakenBack", escalationId: "ny-7", endpointId: "ep1", sessionId: "s1", at: clock }]);

describe("a take-back line in doubt", () => {
  async function doubted() {
    const line = untapLine(inDoubt);
    const svc = await start({ deliveries: line.deliveries });
    await typedAnswer(svc);
    expect(await takeBack(svc, "u1")).toEqual({ ok: false, problem: "in_doubt", message: DOUBT });
    answered(svc);
    expect(await answer(svc, "hold", "r2")).toMatchObject({ ok: false, problem: "already_answered" });
    return { svc, line };
  }

  it("heard as queued: the take-back is completed then, once, and the listeners are told", async () => {
    const { svc, line } = await doubted();
    let heard = 0;
    svc.subscribe(board => { if (board.items.find(i => i.id === "ny-7")?.status === "open") heard++; });
    line.hear("queued");
    open(svc);
    expect(heard).toBeGreaterThan(0);
    line.hear("typed");
    line.hear("delivered");
    svc.poll();
    open(svc);
    takenBack();
    expect(store.decisions()).toEqual([]);
    see(svc, tapped("m2", T0 + 50_000));
    open(svc);
  });

  it("a new undo puts the same line again", async () => {
    const { svc, line } = await doubted();
    expect(await takeBack(svc, "u2")).toMatchObject({ ok: false, problem: "in_doubt" });
    expect(line.puts).toEqual(["hub:untap:ny-7:m1", "hub:untap:ny-7:m1"]);
    answered(svc);
  });

  it("given up: nothing was taken back, the answer stays and no notice appears", async () => {
    const { svc, line } = await doubted();
    line.hear("given_up");
    svc.poll();
    answered(svc);
    expect(item(svc)?.notice).toBeUndefined();
    expect(audit("AnswerTakenBack")).toEqual([]);
  });

  it("a restarted hub completes it when the line is delivered", async () => {
    const { line } = await doubted();
    const again = untapLine(inDoubt);
    const svc = await restart({ deliveries: again.deliveries });
    answered(svc);
    again.puts.push(line.puts[0]!);
    again.hear("delivered");
    open(svc);
    takenBack();
  });

  it("a restarted hub completes it when the line was delivered before the ask was sighted", async () => {
    await doubted();
    for (const r of running.splice(0)) { r.queue.stop(); r.svc.stop(); }
    store.setManagerDeliveryState("hub:untap:ny-7:m1", "delivered", clock);
    const svc = await start();
    open(svc);
    takenBack();
  });

  it("the asker settled meanwhile: the answer stands, also when the list opens the ask again", async () => {
    const { svc, line } = await doubted();
    list(true);
    svc.poll();
    line.hear("delivered");
    expect(item(svc)).toMatchObject({ status: "settled", decision: { choice: { key: "ship" } } });
    list(false);
    svc.poll();
    answered(svc);
    expect(audit("AnswerTakenBack")).toEqual([]);
  });

  it("taken back again after it was counted as standing: one line is waited for, not two", async () => {
    const { svc } = await doubted();
    list(true);
    svc.poll();
    store.setManagerDeliveryState("hub:untap:ny-7:m1", "delivered", clock);
    svc.poll();
    list(false);
    svc.poll();
    const again = await restart({});
    expect(await takeBack(again, "u3")).toEqual({ ok: true });
    see(again, untapped("m2", T0 + 50_000), tapped("m3", T0 + 60_000));
    expect(item(again)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });

  it("heard inside the running call: completed once", async () => {
    const line = untapLine((_d, hear) => { hear("queued"); return inDoubt(); });
    const svc = await start({ deliveries: line.deliveries });
    await typedAnswer(svc);
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    svc.poll();
    open(svc);
    takenBack();
    expect(await answer(svc, "ship", "r2")).toMatchObject({ ok: true });
    svc.poll();
    answered(svc);
    takenBack();
  });
});

describe("a take-back line that ends uncertain", () => {
  async function lost(svc: EscalationService) {
    open(svc);
    expect(item(svc)?.notice).toBe(NOT_TOLD);
    see(svc, tapped("m2", T0 + 50_000));
    open(svc);
    // A hand tap of the other option is a new answer: no line is waited for.
    see(svc, tapped("m2", T0 + 50_000), { ...tapped("m3", T0 + 60_000), text: "[tap ny-7] hold (Hold for a day)" });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, via: "elsewhere" } });
  }

  it("heard as an event: no line is waited for and the card says the asker was not told", async () => {
    const svc = await start();
    await typedAnswer(svc);
    await takeBack(svc, "u1");
    rig.fleet.moveDelivery("hub:untap:ny-7:m1", { state: "uncertain" });
    await until(() => item(svc)?.notice === NOT_TOLD);
    await lost(svc);
  });

  it("as the state put returns: the take-back is made, with the same notice", async () => {
    const line = untapLine(d => ({ ok: true, delivery: { id: d.id, node: "pc", target: { lane: "manager" }, state: "uncertain", queuedAt: T0, notAfter: T0 + 86_400_000 } }));
    const svc = await start({ deliveries: line.deliveries });
    await typedAnswer(svc);
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    await lost(svc);
  });

  it("the notice goes when the line is read after all, and stays gone", async () => {
    const svc = await start();
    await typedAnswer(svc);
    await takeBack(svc, "u1");
    rig.fleet.moveDelivery("hub:untap:ny-7:m1", { state: "uncertain" });
    await until(() => item(svc)?.notice === NOT_TOLD);
    let told = 0;
    svc.subscribe(board => { if (board.items.find(i => i.id === "ny-7")?.notice === undefined) told++; });
    see(svc, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000));
    expect(item(svc)?.notice).toBeUndefined();
    expect(told).toBeGreaterThan(0);
    svc.poll();
    const again = await restart({});
    see(again, tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000));
    expect(item(again)?.notice).toBeUndefined();
    open(again);
  });
});

describe("lines counted over several take-backs", () => {
  const L2 = "hub:untap:ny-7:m1+u1";
  const line = (id: string) => (svc: EscalationService) => { rig.fleet.moveDelivery(id, { state: "uncertain" }); return until(() => item(svc)?.notice === NOT_TOLD); };
  async function answerAgain(svc: EscalationService, request: string, asking: string) {
    expect(await answer(svc, "ship", request)).toMatchObject({ ok: true });
    const id = `hub:answer:ny-7:${asking}:option:ship`;
    rig.fleet.moveDelivery(id, { state: "typed", typedAt: T0 + 5 });
    await until(() => item(svc)?.waiting === "typed");
  }
  // The first line is read, before or after its delivery ends uncertain; then a second take-back is accepted.
  async function twice(readFirst: boolean) {
    const svc = await start();
    await typedAnswer(svc);
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    const read = [tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000)];
    if (readFirst) {
      see(svc, ...read);
      rig.fleet.moveDelivery("hub:untap:ny-7:m1", { state: "uncertain" });
      await until(() => rig.fleet.deliveries.get("hub:untap:ny-7:m1")?.delivery.state === "uncertain"
        && store.managerDeliveriesWithPrefix("hub:untap:")[0]?.state === "uncertain");
      expect(item(svc)?.notice).toBeUndefined();
    } else {
      await line("hub:untap:ny-7:m1")(svc);
      see(svc, ...read);
      expect(item(svc)?.notice).toBeUndefined();
    }
    await answerAgain(svc, "r2", "m1+u1");
    expect(await takeBack(svc, "u2")).toEqual({ ok: true });
    return { svc, read };
  }

  for (const readFirst of [false, true]) {
    it(`a second line that ends uncertain shows the notice, the first read ${readFirst ? "before" : "after"} its own end`, async () => {
      const { svc } = await twice(readFirst);
      await line(L2)(svc);
      open(svc);
      const again = await restart({});
      open(again);
      expect(item(again)?.notice).toBe(NOT_TOLD);
    });
  }

  it("a late tap line answers nothing until the second line is read", async () => {
    const { svc, read } = await twice(true);
    const late = [...read, tapped("m4", T0 + 60_000)];
    see(svc, ...late);
    open(svc);
    see(svc, ...late, untapped("m5", T0 + 61_000), tapped("m6", T0 + 70_000));
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });

  it("three take-backs with every line read: nothing is awaited and a hand tap counts", async () => {
    const svc = await start();
    const read: Message[] = [];
    for (const [n, asking] of ["m1", "m1+u1", "m1+u2"].entries()) {
      await answerAgain(svc, `r${n}`, asking);
      expect(await takeBack(svc, `u${n}`)).toEqual({ ok: true });
      read.push(tapped(`t${n}`, T0 + 1000 * n + 1), untapped(`n${n}`, T0 + 1000 * n + 2));
      see(svc, ...read);
      open(svc);
    }
    see(svc, ...read, tapped("hand", T0 + 90_000));
    expect(item(svc)).toMatchObject({ status: "answered", decision: { via: "elsewhere" } });
  });

  // The second take-back's line shows in the conversation before the hub hears it was accepted.
  const L1_READ = [tapped("m2", T0 + 50_000), untapped("m3", T0 + 51_000)];
  const BOTH_READ = [...L1_READ, tapped("m4", T0 + 60_000), untapped("m5", T0 + 61_000)];
  function handTapAnswers(svc: EscalationService) {
    open(svc);
    see(svc, ...BOTH_READ, { ...tapped("m6", T0 + 90_000), text: "[tap ny-7] hold (Hold for a day)" });
    expect(item(svc)).toMatchObject({ status: "answered", decision: { choice: { key: "hold" }, via: "elsewhere" } });
  }

  it("typed directly, the line read while the call still runs", async () => {
    let svc: EscalationService;
    let lines = 0;
    const send: Send = async (pane, text, key) => {
      if (text === UNTAP && ++lines === 2) see(svc, ...BOTH_READ);
      return accepts(pane, text, key);
    };
    svc = await start({ on: false, send });
    await answer(svc, "ship", "r1");
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    see(svc, ...L1_READ);
    await answer(svc, "ship", "r2");
    expect(await takeBack(svc, "u2")).toEqual({ ok: true });
    handTapAnswers(svc);
  });

  const queuedThenDoubt = () => untapLine(d => d.id === L2 ? inDoubt()
    : { ok: true, delivery: { id: d.id, node: "pc", target: { lane: "manager" }, state: "queued", queuedAt: T0, notAfter: T0 + 86_400_000 } });
  async function readInDoubt() {
    const line = queuedThenDoubt();
    const svc = await start({ deliveries: line.deliveries });
    await typedAnswer(svc);
    expect(await takeBack(svc, "u1")).toEqual({ ok: true });
    see(svc, ...L1_READ);
    await answerAgain(svc, "r2", "m1+u1");
    expect(await takeBack(svc, "u2")).toMatchObject({ ok: false, problem: "in_doubt" });
    see(svc, ...BOTH_READ);
    return { svc, line };
  }

  it("through the queue, in doubt, the line read, then heard as delivered", async () => {
    const { svc, line } = await readInDoubt();
    line.hear("delivered");
    handTapAnswers(svc);
  });

  it("through the queue, with a restart between reading and hearing", async () => {
    await readInDoubt();
    const again = queuedThenDoubt();
    const svc = await restart({ deliveries: again.deliveries });
    again.puts.push(L2);
    again.hear("delivered");
    handTapAnswers(svc);
  });
});
