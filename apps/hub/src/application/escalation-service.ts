import { OWNER_ID, letterQuestion, isLetterApproval, LETTER_RECEIPT_GRACE_SECONDS, LETTER_TOPIC, sameLetter, SIGN_LETTER, type LetterDelivery } from "@morndo/domain";
// Application service for the Escalation context (ADR-0006 addendum "Decisions"): gathers what waits for the principal
// from its sources, keeps the Escalations aggregate current, and delivers his Decision to the asker.
// Sources, each through its adapter: the manager's needs-you list (ledger), the manager's button messages and the taps
// seen in its conversation (manager protocol), and workers' open questions and menus (the transcript and screen
// adapters, read through Observation; nothing is decided from them, O4).
import { createHash } from "node:crypto";
import {
  DEFAULT_POLICY, Escalations, TAP_TTL_MS, WORKER_ASK_GRACE_MS, answered, askFromBrief, briefAcceptsChoice, isBriefId, isTaskBrief, TAKE_BACK_NOT_TOLD, askIdentity, askVersion, decidedChoice, endpointId, escalationId, mayCommand, refusal, sameDecision, sessionId, takeBackRefusal, viaFor,
  type AccessPolicy, type AnswerRefusal, type Ask, type Choice, type Decision, type FiledBrief, type EndpointId, type Escalation, type Message, type Note, type SessionId, type Sighting, type TakeBackRefusal,
} from "@morndo/domain";
import type { BriefSighting } from "./brief-service.ts";
import { memoryAsk } from "./memory-asks.ts";
import { menuEscalationId, parseSessionLaneId } from "@morndo/protocol";
import type { LedgerItem, LedgerRead } from "../adapters/ledger.ts";
import { isLedgerId, parseAnswer, parseTap, parseUntaps, tapLine, untapLine, wordsLine, type ButtonOption } from "../adapters/manager-protocol.ts";
import type { ManagerDeliveryRow, SendRow, Store, TakeBack } from "../adapters/store.ts";
import { menuIdentity, menuOnScreen, type SendProblem } from "@morndo/node-ops";
import type { Authenticated } from "./access-service.ts";
import { SendInDoubt, type SendOutcome, type SendRefused } from "./ports.ts";
import { cleanText, keepInDoubt, settleOutcome, type SendResult } from "./steering-service.ts";
import type { ManagerQueue, QueueView } from "./manager-queue.ts";
import { cockpitLaneId } from "./cockpit.ts";
import { sessionAnswerOf, sessionAskRefusal, sessionAskView, type SessionAnswer, type SessionAsk } from "./session-asks.ts";
import { log } from "../adapters/log.ts";

// What the service reads from Observation: who runs where, their conversations and screens.
export type Watch = {
  // `conflict`: the fleet's lane registry has this name in conflict (two windows claim it, Task 14); legacy never says.
  workers(): { id: string; name: string; conflict?: boolean }[];
  history(id: string): Message[];
  openQuestions(id: string): Message[];
  screen(id: string): string | undefined;
};

// `waiting`: while a Decision for the manager waits in the fleet's queue, why (a WaitingReason, or "typed", "held").
// `notice`: a sentence on an open card: its answer through the queue never reached the manager, or reached it late.
// `brief`, `briefVersion`, `draftedBy`: the brief the ask was filed from (ADR-0023), its version, and who drafted a
// forwarded one; null, 0 and null for a plain ask.
// `laneId`: the cockpit id of the session lane a session ask carries, open, settled or closed, so a client can
// open it. Absent for every other ask.
export type EscalationView = Escalation & {
  answerable: AnswerRefusal | null; version: string; waiting?: string; notice?: string; laneId?: string;
  brief: FiledBrief | null; briefVersion: number; draftedBy: string | null;
  // The answer given can still be taken back (E15). Absent: it can't.
  canUndo?: true;
  letterDelivery?: LetterDelivery;
};
type ButtonMessage = { message: Message; body: string; options: ButtonOption[] };
// A tap line read in the manager's pane.
type PaneTap = { key: string; label: string; at: number };
export type Board = { items: EscalationView[]; ledger: { configured: boolean; ok: boolean; at: number | null } };
// `duplicate`: a repeat of an answer in doubt that its node had typed after all; `at` is when, on that node's clock.
// `message`: the refusal in the person's words, when the hub has some for it.
export type AnswerResult =
  | { ok: true; item: EscalationView | null; duplicate?: true; at?: number }
  | { ok: false; problem: AnswerRefusal | SendProblem | "session_changed" | SendRefused | "node_offline" | "lane_conflict" | "step_up" | "in_progress" | "too_long" | "changed" | "uncertain" | "answer_in_doubt" | "not_delivered" | "letter_signature_required" | "letter_approval_mismatch"; item: EscalationView | null; rpcCode?: number; message?: string };
export type TakeBackResult =
  | { ok: true }
  | { ok: false; problem: TakeBackRefusal | "step_up" | "in_progress" | "changed" | "not_withdrawn" | "not_told" | "in_doubt"; message: string };
const TAKE_BACK_WORDS: Record<TakeBackRefusal | "step_up" | "in_progress" | "changed" | "not_withdrawn" | "not_told" | "in_doubt", string> = {
  unknown: "This decision is no longer available.",
  acted: "The asker has already acted on this answer, so it can't be taken back.",
  no_answer: "There is no answer to take back.",
  not_reversible: "This answer can't be taken back once it is sent.",
  uncertain: "The hub can't tell whether this answer arrived, so it can't be taken back.",
  cant_check: "The list can't be read now, so the hub can't tell whether the asker acted on this answer.",
  step_up: "This command needs a fresh passkey.",
  in_progress: "Something else is being done with this answer. Try again in a moment.",
  changed: "That question changed. Read it again.",
  not_withdrawn: "The queued answer could not be withdrawn, so it stands. Try again.",
  not_told: "The hub can't tell whether the asker was told, so the answer stands. Try again.",
  in_doubt: "The hub can't tell yet whether the asker was told. Your answer stands until it knows.",
};
const takeBackRefused = (problem: Extract<TakeBackResult, { ok: false }>["problem"]): TakeBackResult => ({ ok: false, problem, message: TAKE_BACK_WORDS[problem] });
// How a row in doubt is settled with its node: SteeringService's settle (a duplicate, uncertain, or null: the node never
// started it, so it is judged anew). Without a fleet nobody else knows: uncertain.
export type SettleInDoubt = (key: string, workerId: string) => Promise<SendResult | null>;
// A session lane's open actions and the answer to one (hub relay R6, R6a): the board shows each open action of each
// session lane in the roster, and answers it with session.answer as the principal, never by typing into a pane.
export type SessionAskSource = {
  asks(laneId: string): SessionAsk[];
  answerAsk(laneId: string, actionId: string, answer: SessionAnswer, key: string): Promise<
    { ok: true } | { ok: false; executed: "no" | "maybe"; rpcCode: number | null }>;
  /** The lead the hub names for this lane, when it is an agent. Absent, the roster name stays the asker. */
  lead?(laneId: string): string | null;
  /** The session lane's own conversation, from the text the hub already relays. Absent for a window. */
  conversation?(laneId: string): Message[];
};
// The fleet's key rule (apps/fleet op-body.ts). A board answer's key that does not fit it is hashed into one that does.
const FLEET_KEY = /^[a-z]{1,16}:[\x21-\x7e]{1,239}$/;
const fleetKey = (raw: string) => (FLEET_KEY.test(`hub:${raw}`) ? `hub:${raw}` : `hub:h${createHash("sha256").update(raw).digest("hex").slice(0, 40)}`);
// The session's own word for an action it no longer waits on: resolved, withdrawn or unknown.
const ACTION_GONE = -32010;

// What the escalation service needs of Memory (ADR-0031 round 2): the pending Notes whose Asks it files, and the
// app's answer to one. A getter, because the hub builds Memory after Decisions; absent, nothing changes.
export type MemoryAsks = {
  pending(): readonly Note[];
  decide(a: Authenticated, id: string, decision: "approve" | "reject"): { ok: true } | { ok: false; problem: "step_up" | "not_found" | "changed" };
};

// Sign-in cards the hub holds open (ADR-0039): the principal opens the sheet in the app; nothing is answered here.
export type SignInAsks = {
  asks(): ReturnType<import("./signin-service.ts").SignInService["asks"]>;
  settled(): ReturnType<import("./signin-service.ts").SignInService["settled"]>;
};

const MAX_WORDS = 4000;
const SCREEN_LINES = 14;
const REQUEST_TTL_MS = 10 * 60_000;
const ECHO_SLACK_MS = 5000;                           // an echo is no older than its answer's queueing, less this (clocks)
const SETTLED_LEDGER_MS = 3 * 24 * 3_600_000;        // closed list items shown under "Decided" for three days
const NOT_DELIVERED = "Not delivered: the answer never reached the manager. Answer again.";
const LATE_ANSWER = "This reached the manager late, as an answer to the earlier version of the question.";

const digest = (words: string) => createHash("sha256").update(words.trim()).digest("hex").slice(0, 16);
// An answer's choice in its queue row (manager_deliveries.choice): its option as decided, or its words' length and digest
// (E9: never the words).
type StoredChoice = ({ kind: "option"; key: string; label: string } | { kind: "words"; length: number; digest: string }) & {
  version?: string;
  briefVersion?: number;
  takeBacks?: number;                     // E15: the ask's count when this was queued
};
// The Decision an answer's row was queued as (A1: who answered, when, with what): what the queue's word on it moves.
function decisionOf(row: ManagerDeliveryRow): Decision {
  const c = JSON.parse(row.choice ?? "{}") as StoredChoice;
  return {
    choice: c.kind === "option" ? { kind: "option", key: c.key, label: c.label } : { kind: "words" }, at: row.queuedAt, via: "here",
    endpointId: endpointId(row.endpointId), sessionId: sessionId(row.sessionId), delivery: { state: "queued", at: null },
    ...(c.briefVersion === undefined ? {} : { briefVersion: c.briefVersion }),
  };
}
// [untap] lines read in the asker's conversation, and those still to be read. With an earlier line lost and unread, a
// line read after a second take-back counts for the newer one (accepted).
const linesRead = (back: TakeBack) => Math.max(...back.untaps.map(ids => ids.length));
const awaited = (back: TakeBack) => Math.max(0, back.owed - (linesRead(back) - back.readBefore));
const askingMessage = (ask: Pick<Ask, "messageId" | "askedAt">) => ask.messageId ?? `t${ask.askedAt}`;
// 0.12.0 could queue a standalone brief's answer under a competing message.
const legacyCard = (row: ManagerDeliveryRow, choice: StoredChoice, ask: Ask): boolean =>
  choice.briefVersion === undefined && ask.briefVersion !== undefined && ask.tracking === "hub"
  && row.ask !== null && !/^t\d+$/.test(row.ask) && row.queuedAt >= ask.askedAt;
const rowAnswers = (row: ManagerDeliveryRow, choice: StoredChoice, ask: Ask): boolean =>
  (row.ask === askingMessage(ask) && (choice.briefVersion === undefined || choice.briefVersion === ask.briefVersion))
  || legacyCard(row, choice, ask);
const takeBacksOf = (row: ManagerDeliveryRow): number => (JSON.parse(row.choice ?? "{}") as StoredChoice).takeBacks ?? 0;
const wordsOf = (row: ManagerDeliveryRow) => {
  const c = JSON.parse(row.choice ?? "{}") as StoredChoice;
  return c.kind === "words" ? { length: c.length, digest: c.digest } : {};
};
// What the record keeps of an answer in words beside its Decision (E9): their length and a hash, never the text.
const wordsKept = (choice: Choice): { length?: number; digest?: string } =>
  (choice.kind === "words" ? { length: choice.text.trim().length, digest: digest(choice.text) } : {});
// The key an answer carries to the asker's node (fleet core §3.1): one choice for one ask is one key, so a repeat after a
// dropped connection gets the node's outcome of the first instead of the line typed again. The ask is the message that
// asked it (its time when it has none): the same choice for a question asked again is a new answer, typed again. Words
// go by their digest.
// The manager's pane: the worker named so (the first, as the legacy hub always took it), or none while that name is in
// conflict in the fleet (two windows claim it, on one node or two, Task 14): which one asked can't be told, so its asks
// come from the ledger alone and an answer is refused (lane_conflict), never typed into either.
function sameOptions(a: readonly { key: string; label: string }[], b: readonly { key: string; label: string }[]): boolean {
  return a.length === b.length && a.every((o, i) => o.key === b[i]?.key && o.label === b[i]?.label);
}
// The same ask, seen from the window and from the session: one Decision, the earlier message. A different
// wording is the newer ask.
function sameCard(prev: ButtonMessage | undefined, next: ButtonMessage): prev is ButtonMessage {
  return prev !== undefined && prev.body === next.body && sameOptions(prev.options, next.options);
}
function earlierCard(a: ButtonMessage, b: ButtonMessage): ButtonMessage {
  return a.message.at <= b.message.at ? a : b;
}
function laterCard(prev: ButtonMessage | undefined, next: ButtonMessage): ButtonMessage {
  if (!prev || next.message.at >= prev.message.at) return next;
  return prev;
}

export function managerOf(workers: readonly { id: string; name: string; conflict?: boolean }[], managerName: string): string | null {
  const named = workers.filter(w => w.name === managerName);
  return named.some(w => w.conflict) ? null : named[0]?.id ?? null;
}
const choicePart = (choice: Choice) => (choice.kind === "option" ? `option:${choice.key}` : `words:${digest(choice.text)}`);
// One ask of one escalation (the message that asked it, or its time: askIdentity): every answer key to it starts so,
// whatever the choice.
export const askPrefix = (id: string, ask: { messageId: string | null; askedAt: number; takeBacks?: number | undefined }) => `answer:${id}:${askIdentity(ask)}:`;
export const answerKey = (id: string, ask: { messageId: string | null; askedAt: number; takeBacks?: number | undefined }, choice: Choice) =>
  `${askPrefix(id, ask)}${choicePart(choice)}`;
// Whether an answer key holds this choice for this escalation, in whichever version of its ask it was given.
const holdsChoice = (key: string, id: string, choice: Choice) => key.startsWith(`answer:${id}:`) && key.endsWith(`:${choicePart(choice)}`);
// The asking such a key was given for (askIdentity): what it holds between the escalation and the choice.
const askingOf = (key: string, id: string, choice: Choice) => key.slice(`answer:${id}:`.length, key.length - `:${choicePart(choice)}`.length);

// The question in one line, for asks that aren't on the list: the message's first real line, without markdown marks.
function headline(body: string): string {
  const line = body.split("\n").map(l => l.replace(/^[#>\-*\s]+|[*_`]+/g, "").trim()).find(l => l.length > 0) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || "A decision for you";
}

export class EscalationService {
  #x = new Escalations();
  #watch: Watch;
  #ledger: (() => LedgerRead) | null;
  #store: Store;
  #send: (pane: string, text: string, key: string) => Promise<SendOutcome>;
  #settle: SettleInDoubt;
  #managerName: string;
  #now: () => number;
  #policy: () => AccessPolicy;
  #listeners = new Set<(b: Board) => void>();
  #firstSeen = new Map<string, number>();
  // The answers in flight, one per escalation id (a second is refused, in_progress): the answer key being typed now (a
  // started row with no store yet), or null while it is judged, settled or queued (round 4.10 of the PR #55 review).
  #inFlight = new Map<string, string | null>();
  #held: { row: ManagerDeliveryRow; view: QueueView }[] = [];   // queue words that arrived while that answer was being given
  #seen = new Map<string, number>();
  #readingSince: number | undefined;
  #lastLedger: LedgerRead | null = null;
  #filed = new Map<string, LedgerItem>();              // the last readable list's items: wording while it can't be read
  #buttons = new Map<string, ButtonMessage>();         // each id's last button message: its options once it scrolls out
  #reservedButtons = new Set<string>();
  #legacyOtherCards = new Set<string>();
  #deferredButtons = new Map<string, string>();         // old messages withheld until their list item is seen open
  #echoed = new Map<string, string>();                 // delivery id → the message taken as its echo, so a later tap is not it
  // A menu on a worker's screen by escalation id: the menu itself (its question and choices, menuIdentity), what its
  // version is made of instead of the screen's last lines, which a redraw or a spinner changes (Stage-4 review, 2).
  #menus = new Map<string, string>();
  #timer: NodeJS.Timeout | null = null;
  // The fleet's delivery queue for the manager (fleet-clients §9.1), null without a fleet; `on` from MORNDO_MANAGER_QUEUE.
  #queue: ManagerQueue | null;
  #cancelling = new Set<string>();                    // deliveries being withdrawn (#withdrawStale), once each
  // Briefs filed through the hub (ADR-0023). Read at the start of each poll; the service does not store them.
  #briefs: (() => BriefSighting[]) | null;
  #briefOf = new Map<string, BriefSighting>();
  #paneTaps = new Map<string, PaneTap>();
  // The tap messages in view per id, and the answers taken back (E15): a tap typed by then never answers that ask again.
  #tapMessages = new Map<string, string[]>();
  #noticeRead = false;                    // an [untap] line read took a notice off: listeners are told
  #takenBack = new Map<string, TakeBack>();
  // Memory's pending Notes, when the hub has Memory (ADR-0031): their Asks ride the board like any hub-held ask.
  #memory: (() => MemoryAsks | null) | null;
  // Sign-in cards (ADR-0039): signed-out accounts and agent requests, held until the account works again.
  #signin: (() => SignInAsks | null) | null;
  // How long a worker's ask is held from the principal (N2): the constructor's override, else WORKER_ASK_GRACE_MS.
  #workerGraceMs: number;
  // The session lanes' open actions and their answers (hub relay R6a). Null without a fleet: no session lane asks.
  #sessions: SessionAskSource | null = null;
  // A session's own action, recorded when it was seen. A repeat is still that action after the session has closed
  // it. A [buttons] card is never recorded here, so its answer stays on the manager queue.
  #sessionAsks = new Set<string>();

  constructor(p: {
    watch: Watch; ledger: (() => LedgerRead) | null; store: Store; managerName: string;
    briefs?: () => BriefSighting[];
    // Typing the answer: the port's outcome, with the node's own typedAt (spec 3.1) and the store it went to.
    send: (pane: string, text: string, key: string) => Promise<SendOutcome>; now?: () => number; policy?: () => AccessPolicy;
    // How an answer in doubt is settled with its node (SteeringService.settleInDoubt). Absent: the legacy hub, which has
    // no node to ask, so an answer in doubt there (a throw while typing it) stays uncertain.
    settle?: SettleInDoubt;
    // The manager's queue (spec §9.1). Off or absent: answers to the manager are typed directly; one queued before the
    // switch went off is still followed (and was cancelled at start if it hadn't been typed).
    queue?: ManagerQueue | null;
    // Memory's asks (ADR-0031 round 2): a pending Note files an Ask the principal answers in the app. Absent: a hub
    // without Memory files none.
    memory?: () => MemoryAsks | null;
    // Sign-in cards (ADR-0039). Absent: no fleet, no cards.
    signin?: () => SignInAsks | null;
    // How long a worker's ask is held from the principal (N2); default WORKER_ASK_GRACE_MS. Tests only.
    workerGraceMs?: number | undefined;
  }) {
    this.#queue = p.queue ?? null;
    this.#queue?.subscribe(c => this.#onDelivery(c.row, c.view));
    this.#watch = p.watch;
    this.#ledger = p.ledger;
    this.#store = p.store;
    this.#send = p.send;
    this.#settle = p.settle ?? (async () => ({ ok: false, problem: "uncertain" }));
    this.#managerName = p.managerName;
    this.#now = p.now ?? Date.now;
    this.#policy = p.policy ?? (() => DEFAULT_POLICY);
    this.#briefs = p.briefs ?? null;
    this.#memory = p.memory ?? null;
    this.#signin = p.signin ?? null;
    this.#workerGraceMs = p.workerGraceMs ?? WORKER_ASK_GRACE_MS;
    this.#firstSeen = this.#store.askFirstSeen();
    // A row kept by the manager's inbox (PR #29, removed) may also carry its key and the words' hash: they were the
    // service's, never the Decision's, so they never reach the board (code review B8).
    const saved = this.#store.decisions().map(d => {
      const { inbox: _key, words: _words, ...decision } = d.decision as Decision & { inbox?: string; words?: unknown };
      return { id: d.id, decision: decision as Decision };
    });
    this.#x.restore(saved.map(d => ({ id: escalationId(d.id), decision: d.decision })));
    this.#takenBack = new Map(this.#store.takeBacks().map(t => [t.id, t]));
    this.#x.restoreTakeBacks([...this.#takenBack.values()].map(t => ({ id: escalationId(t.id), count: t.count })));
    // A Decision #29's manager inbox left queued has no delivery row here: that inbox may still type it, so it may have
    // been delivered. It stays given and is never asked again (E13, ruling 82), and the hub never types it.
    for (const d of saved) {
      if (d.decision.delivery?.state !== "queued" || this.#store.answerDelivery(d.id, d.decision.at, d.decision.briefVersion)) continue;
      this.#x.uncertain(d.id, d.decision);
      this.#store.replaceDecisionIf(d.id, d.decision.at, { ...d.decision, delivery: { state: "uncertain", at: null } }, d.decision.briefVersion);
      log.warn(`answer to ${d.id} was queued before the fleet's queue and isn't followed here: it may have been delivered`);
    }
  }

  subscribe(fn: (b: Board) => void) { this.#listeners.add(fn); return () => this.#listeners.delete(fn); }

  // The fleet's session lanes arrive after this service is built (the HTTP adapter makes them). Absent, the board has
  // no session lane asks.
  bindSessions(source: SessionAskSource): void { this.#sessions = source; }

  // Check the same list that the last poll used to decide whether the request is open.
  missingFromList(ref: string): boolean {
    return this.#lastLedger?.ok === true && !this.#filed.has(ref);
  }

  lastAnswerAt(id: string): number {
    const decision = this.#x.get(id)?.decision ?? this.#store.decision(id);
    let at = Math.max(decision?.at ?? -Infinity, decision?.delivery?.at ?? -Infinity, this.#paneTaps.get(id)?.at ?? -Infinity);
    const manager = managerOf(this.#watch.workers(), this.#managerName);
    if (manager === null) return at;
    for (const m of [...this.#watch.history(manager), ...this.#sessions?.conversation?.(manager) ?? []]) {
      if (m.author.kind === "principal" && parseTap(m.text)?.id === id) at = Math.max(at, m.at);
    }
    return at;
  }

  // The board as kept, with each Decision's own provenance via: what the hub records and stores, for callers that
  // count and log rather than show one client (notifications, the brief service). What a client is shown goes through
  // seenBy.
  board(): Board {
    const now = this.#now();
    const l = this.#lastLedger;
    return {
      items: this.#x.list().map(e => ({ ...e, answerable: refusal(e, now), version: this.#version(e), ...this.#waiting(e), ...this.#notice(e), ...this.#lane(e), ...this.#undo(e), ...this.#briefView(e.id) })),
      ledger: { configured: this.#ledger !== null, ok: l?.ok ?? false, at: l?.at ?? null },
    };
  }
  // What one endpoint is shown of an item: its Decision's via says where it stands for that endpoint (viaFor), "here"
  // only for the endpoint whose request accepted it, "elsewhere" for anyone else's, absent when the record can no
  // longer say whose it was. The stored record and its provenance are untouched; only the copy for this viewer says
  // it. What the feed and GET /api/escalations send goes through here.
  #forViewer(item: EscalationView, viewer: EndpointId): EscalationView {
    // This wire is shared by the phone and web. Their decision brief schema
    // stays the same, and a task's instructions already ride in details.
    const privateLetter = item.letterDelivery && (this.#store.endpoint(viewer)?.personId ?? OWNER_ID) !== OWNER_ID;
    const wire = privateLetter || item.brief && isTaskBrief(item.brief) ? { ...item, brief: null } : item;
    if (!item.decision) return wire;
    const { briefVersion: _version, letterApproval: _approval, letterApprovalRetired: _retired, ...decision } = item.decision;
    return { ...wire, decision: { ...decision, via: viaFor(item.decision, viewer) } };
  }
  // The board as one endpoint sees it.
  seenBy(viewer: EndpointId, b: Board = this.board()): Board {
    return { ...b, items: b.items
      .filter(i => !i.letterDelivery || (this.#store.endpoint(viewer)?.personId ?? OWNER_ID) === OWNER_ID)
      .map(i => this.#forViewer(i, viewer)) };
  }
  #view(id: string, viewer: EndpointId): EscalationView | null {
    const e = this.#x.get(id);
    if (!e) return null;
    return this.#forViewer({ ...e, answerable: refusal(e, this.#now()), version: this.#version(e), ...this.#waiting(e), ...this.#notice(e), ...this.#lane(e), ...this.#undo(e), ...this.#briefView(e.id) }, viewer);
  }
  #takeBackRefusal(e: Escalation | undefined): TakeBackRefusal | null {
    const why = takeBackRefusal(e);
    // A session's own question, a Memory note's and a sign-in card take no answer back: nothing types to them.
    if (why === null && e && (this.#sessionAsks.has(e.id) || this.#briefOf.get(e.id)?.letterDelivery || e.id.startsWith("mem-") || e.id.startsWith("signin-"))) return "not_reversible";
    return why;
  }
  #undo(e: Escalation): { canUndo?: true } { return this.#takeBackRefusal(e) === null ? { canUndo: true } : {}; }
  // A session ask keeps its lane for as long as the card does, including once it has settled or closed. The lane id
  // is the asker's worker id, which the escalation keeps; it does not depend on the action still being open.
  #lane(e: Escalation): { laneId?: string } {
    const workerId = e.asker.workerId;
    return workerId && parseSessionLaneId(workerId) !== null ? { laneId: cockpitLaneId(workerId) } : {};
  }
  #briefView(id: string): { brief: FiledBrief | null; briefVersion: number; draftedBy: string | null; letterDelivery?: LetterDelivery } {
    const b = this.#briefOf.get(id);
    return { brief: b?.brief ?? null, briefVersion: b?.version ?? 0, draftedBy: b?.draftedBy ?? null,
      ...(b?.letterDelivery ? { letterDelivery: b.letterDelivery } : {}) };
  }
  // A sentence on an open card (E15, E13). The first: the asker was never told of a take-back. The others, from the latest answer to it through the queue: given up for this ask (never typed,
  // so it reached no one) says Not delivered; delivered after the ask was asked anew, for the earlier one, says so. Read
  // from the rows, so a restart still says it; it goes once he answers again or the ask closes (#29's notices).
  #notice(e: Escalation): { notice?: string } {
    if (e.status !== "open") return {};
    if (this.#takenBack.get(e.id)?.untold) return { notice: TAKE_BACK_NOT_TOLD };
    if (!this.#queue || e.asker.kind !== "manager") return {};
    const last = this.#queue.answersTo(e.id).at(-1);
    if (!last || takeBacksOf(last) !== (e.takeBacks ?? 0)) return {};
    const ask = e.messageId ?? `t${e.askedAt}`;
    if (last.state === "given_up" && last.ask === ask) return { notice: NOT_DELIVERED };
    if (last.state === "delivered" && last.ask !== ask && last.updatedAt >= e.askedAt) return { notice: LATE_ANSWER };
    return {};
  }
  // Why a Decision queued for the manager still waits, as the queue says it (fleet-clients §9.1): its reason while queued,
  // "typed" or "held" once typed.
  #waiting(e: Escalation): { waiting?: string } {
    if (!this.#queue || e.decision?.delivery?.state !== "queued") return {};
    const row = this.#queue.answerRow(e.id, e.decision.at, e.decision.briefVersion);
    const v = row ? this.#queue.view(row.deliveryId) : null;
    const w = v?.state === "queued" ? v.reason : v?.state === "typed" || v?.state === "held" ? v.state : null;
    return w ? { waiting: w } : {};
  }
  // What the principal was shown of an ask, as one string (E12): for a menu on a screen, the menu, not the screen around it.
  #version(e: Escalation): string {
    const menu = e.contextKind === "screen" ? this.#menus.get(e.id) : undefined;
    return askVersion(menu === undefined ? e : { ...e, context: menu });
  }

  start(pollMs: number) {
    const loop = () => {
      try { this.poll(); }
      catch (e) { log.error("decisions poll failed", e); }   // next round tries again
      this.#timer = setTimeout(loop, pollMs);
    };
    loop();
  }
  stop() { if (this.#timer) clearTimeout(this.#timer); }

  poll() {
    const now = this.#now();
    const readingSince = this.#readingSince ??= now;
    const ledger = this.#ledger ? this.#ledger() : null;
    this.#lastLedger = ledger;
    const openLedger = new Set(ledger?.ok ? ledger.items.filter(item => item.open).map(item => item.id) : []);
    const briefs = this.#briefs?.() ?? [];
    const letterChanged = briefs.some(b => b.letterDelivery &&
      JSON.stringify(b.letterDelivery) !== JSON.stringify(this.#briefOf.get(b.id)?.letterDelivery));
    // Keep the last list-backed projection on a bad read. On a cold start,
    // there is no projection to keep until the list can be read.
    const refs = ledger?.ok === false
      ? [...this.#briefOf.values()].filter(b => b.ref !== null)
      : briefs.filter(b => b.ref !== null &&
        !(b.closed?.state === "withdrawn" && isTaskBrief(b.brief) && openLedger.has(b.ref)));
    this.#briefOf = new Map([...briefs.filter(b => b.ref === null), ...refs].map(b => [b.id, b]));
    const otherAsks = [...this.#workerSightings(now), ...this.#memorySightings(), ...this.#signinSightings()]
      .filter(s => !isBriefId(s.ask.id) && !this.#briefOf.has(s.ask.id));
    const sightings = [...this.#managerSightings(ledger, now, readingSince), ...otherAsks, ...this.#hubSightings()];
    const briefTaps = sightings.filter(s => s.answered && this.#briefOf.has(s.ask.id)
      && this.#x.get(s.ask.id)?.decision?.at !== s.answered.at);
    const changed = this.#x.reconcile(sightings, now, ledger?.ok ?? true) || letterChanged;
    for (const id of this.#briefOf.keys()) this.#warnLegacyAnswer(id);
    // Remember taps the brief accepted so they can be found after the board drops the item.
    for (const { ask, answered } of briefTaps) {
      const decision = this.#x.get(ask.id)?.decision;
      if (decision?.via === "elsewhere" && decision.at === answered?.at) this.#store.saveDecision(ask.id, decision);
    }
    for (const id of this.#buttons.keys()) if (!this.#x.get(id)) this.#buttons.delete(id);   // kept as long as its ask
    this.#followTakeBacks();
    this.#withdrawStale();
    if (changed) this.#notify();
    else if (this.#noticeRead) this.#notify();
    this.#noticeRead = false;
  }

  // A queued answer whose ask closed (settled, expired) or was asked again meanwhile answers a question the principal no
  // longer has (E11, E12; ADR-0010 B1, H2): its delivery is withdrawn, once. One typed already can't be: it is followed
  // to its end, and its record (once delivered) keeps its own Decision.
  #withdrawStale() {
    if (!this.#queue) return;
    for (const row of this.#queue.openAnswers()) {
      const id = row.escalationId;
      if (id === null || row.state !== "queued" || this.#inFlight.has(id) || this.#cancelling.has(row.deliveryId)) continue;
      const e = this.#x.get(id);
      if (!e) continue;                                  // not sighted since a restart: nothing to judge it by yet
      const closed = e.status === "settled" || e.status === "expired";
      const stored = JSON.parse(row.choice ?? "{}") as StoredChoice;
      // A 0.12.0 brief's hash could include list links or button text. Its asking still identifies the queued answer.
      const restated = e.briefVersion !== undefined || stored.briefVersion !== undefined
        ? !rowAnswers(row, stored, e)
        : stored.version !== undefined && stored.version !== this.#version(e);
      if (!closed && !restated && sameDecision(e.decision, decisionOf(row))) continue;
      this.#cancelling.add(row.deliveryId);
      log.info(`answer to ${id} withdrawn from the manager's queue: the ask ${closed ? "closed" : "changed"} since`);
      void this.#queue.cancel(row.deliveryId).finally(() => this.#cancelling.delete(row.deliveryId));
    }
  }

  // The queue's word on an answer (fleet-clients §9.1, E13). While an answer to this ask is still being given, the word
  // is kept and applied once that answer returns (#queueAnswer), so an older delivery is recorded even when this ask
  // holds that Decision no more.
  #onDelivery(row: ManagerDeliveryRow, view: QueueView) {
    if (row.deliveryId.startsWith("hub:untap:")) { this.#followTakeBacks(); return; }
    if (row.kind !== "answer" || row.escalationId === null) return;
    if (this.#inFlight.has(row.escalationId)) { this.#held.push({ row, view }); return; }
    // The first queue read can confirm a legacy delivery before the board's first poll.
    if (this.#readingSince === undefined && isBriefId(row.escalationId)) this.poll();
    this.#applyDelivery(row, view);
    this.#notify();
  }
  // Delivered: recorded (EscalationAnswered at the time it reached the manager, with the row's own provenance, A1), even
  // when the ask holds that Decision no more (asked again since: the manager has the answer all the same). Uncertain: it
  // stays given, never opened again, not recorded. Given up: nothing reached the manager, so the ask is open again. The
  // decisions row follows, only while it is still that Decision.
  #applyDelivery(row: ManagerDeliveryRow, view: QueueView) {
    const id = row.escalationId;
    if (id === null || row.choice === null) return;
    const expected = decisionOf(row);
    // An answer taken back (E15) is no Decision any more, whatever the queue says of it later. One that did reach the
    // manager is still recorded.
    if (takeBacksOf(row) < this.#x.takeBacks(id)) {
      if (view.state === "delivered") this.#store.record([{ ...answered(escalationId(id), { ...expected, delivery: { state: "delivered", at: view.at ?? this.#now() } }), ...wordsOf(row) }]);
      return;
    }
    // A put that went in doubt took no Decision (the row stayed "sending"). The queue's later word is that answer:
    // typed or held, it counts as given; delivered, it is recorded; uncertain, it stays given. A second choice is not queued.
    if (view.state !== "given_up") this.#takeInDoubt(id, row, expected, view.state === "queued");
    if (view.state === "delivered") {
      const at = view.at ?? this.#now();
      const event = this.#x.delivered(id, expected, at) ?? answered(escalationId(id), { ...expected, delivery: { state: "delivered", at } });
      this.#store.replaceDecisionIf(id, expected.at, { ...expected, delivery: { state: "delivered", at } }, expected.briefVersion);
      this.#store.record([{ ...event, ...wordsOf(row) }]);
      log.info(`answer to ${id} delivered to the manager`);
    } else if (view.state === "uncertain") {
      this.#x.uncertain(id, expected);
      this.#store.replaceDecisionIf(id, expected.at, { ...expected, delivery: { state: "uncertain", at: null } }, expected.briefVersion);
      log.warn(`answer to ${id} may have reached the manager (typed, never seen taken): it stays answered and is never typed again`);
    } else if (view.state === "given_up") {
      const saved = this.#settledBriefAnswer(id, expected);
      if (saved) {
        // Settlement can cancel the queue's copy before the Manager sees it.
        // The authenticated answer to the settled brief remains the owner's.
        const { delivery: _delivery, ...answer } = saved;
        this.#store.replaceDecisionIf(id, saved.at, answer, saved.briefVersion);
        const live = this.#x.get(id)?.decision;
        if (live && sameDecision(live, expected)) delete live.delivery;
        return;
      }
      this.#x.withdraw(id, expected);
      this.#store.dropDecisionIf(id, expected.at, expected.briefVersion);
      log.warn(`answer to ${id} not delivered (${view.why ?? "given up"}): the ask is open again`);
    }
  }
  #settledBriefAnswer(id: string, expected: Decision): Decision | null {
    if (expected.briefVersion === undefined) return null;
    const brief = this.#store.brief(id);
    if (brief?.state !== "settled" || brief.version !== expected.briefVersion) return null;
    const saved = this.#store.decision(id);
    return sameDecision(saved, expected) ? saved : null;
  }

  // The ask is still the one this row was queued for, and it holds no Decision: take this one, at the row's own time.
  #takeInDoubt(id: string, row: ManagerDeliveryRow, expected: Decision, queued: boolean) {
    const e = this.#x.get(id);
    if (!e || e.decision) return;
    const c = JSON.parse(row.choice ?? "{}") as StoredChoice;
    if ((c.takeBacks ?? 0) !== (e.takeBacks ?? 0) || !rowAnswers(row, c, e) || (queued && !legacyCard(row, c, e))) return;
    if (this.#x.receiveQueued(id, expected).ok) {
      this.#store.saveDecision(id, expected);
      this.#warnLegacyAnswer(id);
    }
  }
  // The queue's word on the lines that tell of a take-back (E15). A line that was in doubt may land all the same, and the
  // asker is then told: the take-back is completed the moment it is heard of, as if accepted at once, unless the asker
  // settled meanwhile. One given up was never typed, and one that ends uncertain may never be read: neither is waited for,
  // and the card says so. Read from the rows, so an event heard during a call, or before a restart, is not lost; and each
  // step is kept, so it happens once.
  #followTakeBacks(): void {
    for (const { name, row } of this.#queue?.takeBackLines() ?? []) {
      const [, id = "", ...rest] = name.split(":");
      const asking = rest.join(":");
      if (row.state === "sending" || this.#inFlight.has(id)) continue;
      const e = this.#x.get(id);
      if (row.state !== "given_up" && e?.decision && askIdentity(e) === asking && !this.#takenBack.get(id)?.told.includes(asking)) {
        if (e.status === "answered") {
          this.#takenBackNow({ endpointId: endpointId(row.endpointId), sessionId: sessionId(row.sessionId) }, id, { ...e.decision }, asking);
        } else if (e.status === "settled" || e.status === "expired") {
          const back = this.#takeBackRecord(id);
          this.#countLine(back, asking);
        }
      }
      const back = this.#takenBack.get(id);
      if (!back?.told.includes(asking)) continue;
      if (row.state === "given_up") {
        this.#keep({ ...back, told: back.told.filter(other => other !== asking), owed: back.owed - 1, untold: true, blocked: true });
        this.#notify();
      } else if (row.state === "uncertain" && !back.lost.includes(asking)) {
        const unread = awaited(back) > 0;
        this.#keep({ ...back, lost: [...back.lost, asking], ...(unread ? { owed: back.owed - 1, untold: true, blocked: true } : {}) });
        this.#notify();
      }
    }
  }
  #keep(back: TakeBack): void {
    this.#takenBack.set(back.id, back);
    this.#store.saveTakeBack(back);
  }
  // A new answer, or the ask closed: that the asker was not told no longer matters.
  #clearUntold(): void {
    for (const back of this.#takenBack.values()) {
      const e = back.untold ? this.#x.get(back.id) : undefined;
      if (e && (e.decision || e.status === "settled" || e.status === "expired")) this.#keep({ ...back, untold: false });
    }
  }

  #notify() { this.#clearUntold(); const b = this.board(); for (const l of this.#listeners) l(b); }

  #since(key: string, fallback: number) {
    const t = this.#firstSeen.get(key);
    if (t !== undefined) return t;
    this.#firstSeen.set(key, fallback);
    this.#store.setAskFirstSeen(key, fallback);
    return fallback;
  }

  // A card's time is the first time this hub saw that message, kept with the other first-seen times, so a
  // snapshot that stamps every line again does not make an old card new.
  #cardAt(id: string, message: Message): number {
    return this.#since(`card:${id}:${message.id}`, message.at);
  }

  // The same wording while the ask is open is one Decision, the earlier message, so the window and the session
  // stay one card. Once that ask was answered, expired, or a send for it is already on its way, a later posting
  // is a new ask and stays the ask.
  #pickCard(id: string, prev: ButtonMessage | undefined, next: ButtonMessage, now: number): ButtonMessage {
    if (!sameCard(prev, next)) return laterCard(prev, next);
    const earlier = earlierCard(prev, next);
    const later = earlier.message.id === next.message.id ? prev : next;
    if (earlier.message.id === later.message.id) return earlier;
    const known = this.#x.get(id);
    if (known?.messageId === later.message.id) return later;
    const closed = known !== undefined && known.messageId === earlier.message.id
      && (known.decision !== null || known.status === "answered" || known.status === "expired" || known.status === "settled");
    // A send for any earlier posting means this later one is a new ask, including one that arrives while that send
    // is still in flight. A card that is only open, seen from the window and the session, has no such send.
    const sent = this.#queue?.answersTo(id).some(r => r.state !== "given_up" && r.ask !== later.message.id) ?? false;
    if (closed || sent || now - this.#cardAt(id, earlier.message) >= TAP_TTL_MS) return later;
    return earlier;
  }

  // E15: the [untap] lines in the asker's conversation, in its order. A tap before one of its id was typed before that
  // take-back, however late it is read; `followed` are the taps after one. What was read is kept, so it counts after a
  // restart and once the lines have left the window.
  #readTakeBacks(sources: readonly (readonly Message[])[]): { followed: Set<string> } {
    const followed = new Set<string>();
    const passed = new Map<string, Set<string>>();
    const read = new Map<string, string[][]>();
    sources.forEach((source, at) => {
      const before = new Map<string, string[]>();
      const untapped = new Set<string>();
      for (const m of source) {
        if (m.author.kind !== "principal") continue;
        parseUntaps(m.text).forEach((id, line) => {
          passed.set(id, new Set([...passed.get(id) ?? [], ...before.get(id) ?? []]));
          const ids = read.get(id) ?? sources.map(() => []);
          ids[at]!.push(`${m.id}#${line}`);
          read.set(id, ids);
          untapped.add(id);
        });
        const t = parseTap(m.text);
        if (!t) continue;
        before.set(t.id, [...before.get(t.id) ?? [], m.id]);
        if (untapped.has(t.id)) followed.add(m.id);
      }
    });
    for (const [id, back] of this.#takenBack) {
      const taps = [...new Set([...back.taps, ...passed.get(id) ?? []])];
      const untaps = back.untaps.map((known, at) => [...new Set([...known, ...read.get(id)?.[at] ?? []])]) as TakeBack["untaps"];
      if (taps.length === back.taps.length && untaps.every((ids, at) => ids.length === back.untaps[at]!.length)) continue;
      // A line that was given no more wait, read after all: the asker was told.
      const next = { ...back, taps, untaps };
      const told = back.untold && back.lost.length > 0 && linesRead(next) > linesRead(back);
      if (told) this.#noticeRead = true;
      this.#keep({ ...next, ...(told ? { untold: false } : {}) });
    }
    return { followed };
  }
  // Whether this tap line answers nothing because an answer was taken back.
  #takenBackTap(id: string, m: Message, order: { followed: ReadonlySet<string> }): boolean {
    const back = this.#takenBack.get(id);
    if (!back) return false;
    if (back.taps.includes(m.id)) return true;
    // An [untap] line still unread comes after whatever is in view.
    if (awaited(back) > 0) return true;
    return !order.followed.has(m.id) && (m.at <= back.at || (back.blocked && back.lines.includes(m.text.trim())));
  }

  #warnReservedButtons(id: string) {
    if (this.#reservedButtons.has(id)) return;
    this.#reservedButtons.add(id);
    log.warn(`Buttons use a reserved brief id ${id}`);
  }

  #warnLegacyAnswer(id: string) {
    if (this.#legacyOtherCards.has(id)) return;
    const brief = this.#briefOf.get(id);
    const decision = this.#x.get(id)?.decision;
    if (!brief || !decision || decision.briefVersion !== undefined || briefAcceptsChoice(brief.brief, decision.choice)) return;
    this.#legacyOtherCards.add(id);
    log.warn(`Legacy answer used a different card for ${id}`);
  }

  // The manager's asks: button messages in its conversation joined with its list, by id.
  #managerSightings(ledger: LedgerRead | null, now: number, readingSince: number): Sighting[] {
    const managerId = managerOf(this.#watch.workers(), this.#managerName);
    const manager = managerId === null ? null : { id: managerId };
    const pane = manager ? this.#watch.history(manager.id) : [];
    const session = manager ? this.#sessions?.conversation?.(manager.id) ?? [] : [];
    const messages = [...pane, ...session];
    const buttons = new Map<string, ButtonMessage>();
    const taps = new Map<string, PaneTap>();
    for (const m of messages) {
      if (m.author.kind !== "agent" || m.kind !== "text") continue;
      const a = parseAnswer(m.text);
      if (!a.buttons) continue;
      if (isBriefId(a.buttons.id)) this.#warnReservedButtons(a.buttons.id);
      const next = { message: m, body: a.body, options: a.buttons.options };
      const prev = buttons.get(a.buttons.id) ?? this.#buttons.get(a.buttons.id);
      buttons.set(a.buttons.id, this.#pickCard(a.buttons.id, prev, next, now));
    }
    // ADR-0010 H1 (reconciliation ruling 27): an answer queued for an older ask of the same id, typed before its
    // withdrawal could stop it, answers that ask: its echo is never a tap on the newer one.
    const echoes = this.#echoesOfOlderAsks(messages, buttons);
    for (const id of buttons.keys()) if (isBriefId(id) || this.#briefOf.has(id)) buttons.delete(id);
    const order = this.#readTakeBacks([pane, session]);
    const tapMessages = new Map<string, string[]>();
    for (const m of messages) {
      if (m.author.kind !== "principal" || echoes.has(m.id)) continue;
      const t = parseTap(m.text);
      if (!t) continue;
      tapMessages.set(t.id, [...tapMessages.get(t.id) ?? [], m.id]);
      if (this.#takenBackTap(t.id, m, order)) continue;
      taps.set(t.id, { key: t.key, label: t.label, at: m.at });
    }
    this.#tapMessages = tapMessages;
    // The taps as read; whether one is this hub's own answer's paste, each ask's sighting judges for its own version
    // (#ownTapOf). The pane keeps every tap line for as long as the history window holds it, across ask versions.
    this.#paneTaps = taps;
    const items = new Map<string, LedgerItem>((ledger?.ok ? ledger.items : []).map(i => [i.id, i]));
    if (ledger?.ok) this.#filed = items;
    const ids = new Set<string>(buttons.keys());
    if (ledger?.ok === false) for (const id of taps.keys()) if (this.#x.get(id)?.tracking === "ledger") ids.add(id);
    for (const i of items.values()) {
      if (i.open || (i.closedAt !== null && now - i.closedAt < SETTLED_LEDGER_MS)) ids.add(i.id);
    }
    // A list item that is no longer on a readable list is no ask any more: its first-seen time goes (an open one is in `ids`).
    if (ledger?.ok) {
      for (const key of [...this.#firstSeen.keys()]) {
        if (key.startsWith("ledger:") && !ids.has(key.slice("ledger:".length))) { this.#firstSeen.delete(key); this.#store.dropAskFirstSeen(key); }
      }
    }
    // A brief that names a list item is that item (E10): one Escalation, the list still decides whether it is open.
    for (const b of this.#briefOf.values()) if (b.ref !== null) ids.add(b.id);
    // "mem-" is Memory's own (ADR-0031 round 2): a button message or a list item that carries such an id must not borrow
    // a note's Ask, or a tap on its text would approve the note it names. Such an id is no manager ask at all.
    for (const id of [...ids]) if (id.startsWith("mem-")) ids.delete(id);
    for (const id of [...ids]) if (id.startsWith("signin-") || isBriefId(id)) ids.delete(id);
    const out: Sighting[] = [];
    for (const [id, b] of buttons) this.#buttons.set(id, b);
    for (const id of ids) {
      const onList = isLedgerId(id);
      // Out of the history window, or one empty read: the message it was asked in still gives its options and time (E10).
      const b = this.#briefOf.has(id) ? undefined : buttons.get(id) ?? this.#buttons.get(id);
      const listUnreadable = onList && ledger?.ok === false;
      const l = items.get(id);
      const tap = taps.get(id) ?? null;
      let source: Sighting["source"] = !onList ? { kind: "open" }
        : !ledger || !ledger.ok ? { kind: "unreadable" }
        : !l ? { kind: "missing" }
        : l.open ? { kind: "open" } : { kind: "settled", resolution: l.resolution, at: l.closedAt };
      const filed = listUnreadable ? undefined : this.#briefOf.get(id);
      if (filed?.ref) {
        this.#deferredButtons.delete(id);
        const ask = this.#askFromBrief(filed);
        if (filed.closed) source = { kind: "settled", resolution: filed.closed.resolution, at: filed.closed.at };
        out.push({ ask, source, answered: isTaskBrief(filed.brief) ? null : this.#ownTapOf(ask, tap) });
        continue;
      }
      // On a bad read, known list asks keep their projection and can still take a pane tap for that version.
      // Saved answers and Later wait for a good read. An unseen ask needs a button posted after reading began.
      // Older buttons withheld during the outage stay out if the list reads closed.
      if (listUnreadable) {
        const known = this.#x.get(id);
        if (known) {
          if (known.tracking === "ledger" && known.status === "open" && known.answerBy === "tap"
            && tap && (!b || b.message.id === known.messageId) && !this.#store.hasSavedAskState(id)) {
            const answered = this.#ownTapOf(known, tap);
            if (answered) out.push({ ask: known, source: { kind: "unreadable" }, answered });
          }
          continue;
        }
        if (!b || this.#store.hasSavedAskState(id)) continue;
        if (this.#cardAt(id, b.message) <= readingSince) {
          this.#deferredButtons.set(id, b.message.id);
          continue;
        }
      } else {
        const deferred = this.#deferredButtons.get(id);
        if (deferred !== undefined && !l?.open && (l || b?.message.id === deferred)) continue;
      }
      this.#deferredButtons.delete(id);
      const words = listUnreadable ? undefined : l ?? this.#filed.get(id);
      const askedAt = b ? this.#cardAt(id, b.message) : words?.addedAt ?? this.#since(`ledger:${id}`, now);
      const ask: Ask = {
        id: escalationId(id),
        asker: { kind: "manager", name: "Manager", workerId: manager?.id ?? null },
        // The list's kind decides decision or task; a button message alone asks a decision (2026-10-04).
        need: words?.need ?? "decision",
        title: words?.title ?? headline(b?.body ?? ""),
        shortTitle: words?.shortTitle ?? null,
        summary: words?.summary ?? null,
        minutes: words?.minutes ?? null,
        ...(words?.doneLabel === undefined ? {} : { doneLabel: words.doneLabel }),
        link: words?.link ?? null,
        details: words?.details ?? null,
        context: b?.body.trim() ? b.body : null,
        contextKind: "markdown",
        // The button message's options when there is one (ADR-0006: "the message supplies the options"; they are what
        // every endpoint taps), else the list's own: the recommended first either way.
        options: (b?.options ?? (words?.options.length ? words.options : [])).map(o => ({ key: o.key, label: o.label, detail: null })),
        answerBy: words?.options.length || b ? "tap" : "words",
        recommendation: words?.recommendation ?? null,
        ifNoAnswer: words?.ifNoAnswer ?? null,
        deadline: words?.deadline ?? null,
        blocking: words?.blocking ?? false,
        project: words?.project ?? null,
        askedAt,
        messageId: b?.message.id ?? null,
        tracking: onList ? "ledger" : "age",
      };
      out.push({ ask, source, answered: this.#ownTapOf(ask, tap) });
    }
    return out;
  }

  // A tap in the manager's pane that the hub itself typed for one of its own answers is that answer arriving in the
  // pane, not an answer from elsewhere. Reported as a sighting it would settle the ask as "elsewhere" naming no
  // endpoint, and the answer's own recording, which names the endpoint that accepted it, would be refused as a second
  // answer (E8). So it is no sighting: the answer path records it (review of PR #55). The row that says so is this
  // ask's own answer key — the key carries the ask's version (the message that asked it), so an earlier version's row
  // is another answer to an ask asked again — and one still waiting to be recorded: being typed here, done, or in
  // doubt with a store to ask a node about. One row nothing can ever record — "started", no store, not being typed
  // (the hub stopped while typing it, or the port threw after the paste and no node can be asked) — would leave that
  // tap as the ask's only record: it settles the ask, as it did before the filter (rounds 2.1 and 2.2, PR #55 review).
  // No tap the hub read before it wrote the row is that row's paste, and none needs telling apart: the hub writes no
  // answer row after it read a tap that answers the ask (#settleEarlier), so a row's paste and a hand tap read only
  // after the row are the two left, and those the hub can't tell apart (docs/domain.md, E8's known limit). Nothing
  // here is kept in memory, so a restart judges every tap as before it (round 4.1). An ask is judged by its latest tap
  // alone, so one read of the row under that tap's key, by the primary key, is all it takes (round 4.7), and an ask
  // without a tap reads nothing. Being typed is that answer's own key, never the whole ask: a tap of another choice is
  // no paste of this one, and still refuses it (E8, round 3.1).
  #ownTapOf(ask: Ask, tap: PaneTap | null): Sighting["answered"] {
    if (tap === null) return null;
    const k = answerKey(ask.id, { ...ask, takeBacks: this.#x.takeBacks(ask.id) }, { kind: "option", key: tap.key });
    const row = this.#store.send(k);
    if (row !== null && (row.state === "done" || row.store !== null || this.#inFlight.get(ask.id) === k)) return null;
    return { key: tap.key, label: tap.label, at: tap.at };
  }

  #askFromBrief(b: BriefSighting): Ask {
    const brief = b.letterDelivery ? letterQuestion(b.brief.topic, b.brief.due) : b.brief;
    const ask = askFromBrief(b.id, brief, b.asker, b.version, b.at);
    return b.ref === null ? ask : { ...ask, messageId: `brief-v${b.version}`, tracking: "ledger" };
  }

  // Briefs the hub holds open itself (E14). A `ref` is sighted with its list item, above, not here.
  #hubSightings(): Sighting[] {
    const out: Sighting[] = [];
    for (const b of this.#briefOf.values()) {
      if (b.ref !== null) continue;
      const ask = this.#askFromBrief(b);
      out.push({
        ask,
        source: b.closed ? { kind: "settled", resolution: b.closed.resolution, at: b.closed.at } : { kind: "open" },
        answered: isTaskBrief(b.brief) || b.letterDelivery || LETTER_TOPIC.test(b.brief.topic) ? null : this.#ownTapOf(ask, this.#paneTaps.get(b.id) ?? null),
      });
    }
    return out;
  }

  // The Asks of Memory's pending Notes (ADR-0031 round 2): the hub holds each open (E14) until the note stops waiting
  // or the principal answers in the app. No `answered`: only this hub's own answer path records one.
  #memorySightings(): Sighting[] {
    return (this.#memory?.()?.pending() ?? []).map(note => ({ ask: memoryAsk(note), source: { kind: "open" } as const, answered: null }));
  }

  #signinSightings(): Sighting[] {
    const port = this.#signin?.();
    if (!port) return [];
    return [
      ...port.asks().map(ask => ({ ask, source: { kind: "open" } as const, answered: null })),
      ...port.settled().map(({ ask, at }) => ({ ask, source: { kind: "settled", resolution: "Works again", at } as const, answered: null })),
    ];
  }

  // The echoes of answers queued for an earlier asking whose id has buttons in view,
  // unless given up: each takes one, the first of its own tap line from its queueing on (ADR-0010 H1: another tap with
  // the same line is a new answer). An answer in words is no tap, so it has no echo to take.
  #echoesOfOlderAsks(messages: readonly Message[], buttons: ReadonlyMap<string, ButtonMessage>): Set<string> {
    const out = new Set<string>();
    if (!this.#queue) return out;
    for (const [id, b] of buttons) {
      const brief = this.#briefOf.get(id);
      const ask = brief && this.#askFromBrief(brief);
      for (const row of this.#queue.answersTo(id)) {
        if (row.state === "given_up" || row.choice === null) continue;
        const c = JSON.parse(row.choice) as StoredChoice;
        if (c.kind !== "option" || (ask ? rowAnswers(row, c, ask) : row.ask === b.message.id)) continue;
        const echoUntil = brief && row.state === "delivered" ? row.updatedAt + ECHO_SLACK_MS : Infinity;
        const taken = this.#echoed.get(row.deliveryId);
        if (taken !== undefined) { if (messages.some(m => m.id === taken && m.at <= echoUntil)) out.add(taken); continue; }
        const line = tapLine(id, { key: c.key, label: c.label });
        const echo = messages.find(m => m.author.kind === "principal" && !out.has(m.id)
          && m.at >= row.queuedAt - ECHO_SLACK_MS && m.at <= echoUntil && m.text.trim() === line);
        if (echo) { out.add(echo.id); this.#echoed.set(row.deliveryId, echo.id); }
      }
    }
    return out;
  }

  // Workers that wait for the principal: an open question (answered on its screen), or a menu on its screen. A worker's
  // ask waits WORKER_ASK_GRACE_MS first (N2): the manager answers most of them, so it reaches the principal only once
  // it has been open that long, and until then it is on no board and raises no Notification. The manager's own asks are immediate.
  #workerSightings(now: number): Sighting[] {
    const out: Sighting[] = [];
    for (const w of this.#watch.workers()) {
      const isManager = w.name === this.#managerName;
      if (!isManager) {
        for (const m of [...this.#watch.history(w.id), ...this.#sessions?.conversation?.(w.id) ?? []]) {
          if (m.author.kind !== "agent" || m.kind !== "text" || !/\[buttons\s+d-\d+\]/i.test(m.text)) continue;
          const id = parseAnswer(m.text).buttons?.id;
          if (id && isBriefId(id)) this.#warnReservedButtons(id);
        }
      }
      const asker = { kind: isManager ? "manager" as const : "worker" as const, name: isManager ? "Manager" : w.name, workerId: w.id };
      const base = { asker, need: "decision" as const, answerBy: "screen" as const, recommendation: null, ifNoAnswer: null,
        deadline: null, blocking: false, project: null, tracking: "source" as const,
        shortTitle: null, summary: null, minutes: null, link: null, details: null };
      // A session lane's asks are its open actions, from the lane's follow, each answered by its own kind (R6a). They
      // are the principal's at once (no pane for the manager to answer first, so no N2 grace), and there is no screen
      // to read. One the board does not answer (round 07: several questions, a permission too long to show) names
      // its lane.
      if (parseSessionLaneId(w.id) !== null) {
        const lead = this.#sessions?.lead?.(w.id) ?? null;
        const asking = lead ? { ...base, asker: { ...asker, name: lead }, project: w.name } : base;
        for (const action of this.#sessions?.asks(w.id) ?? []) {
          const view = sessionAskView(action);
          const id = escalationId(`q-${action.actionId}`);
          this.#sessionAsks.add(id);
          out.push({
            ask: {
              ...asking, answerBy: view.answerBy, id, title: view.title,
              context: view.context, contextKind: view.contextKind, options: view.options,
              askedAt: action.requestedAt > 0 ? action.requestedAt : now, messageId: action.actionId,
            },
            source: { kind: "open" }, answered: null,
          });
        }
        continue;
      }
      // N2: a worker's ask is held from the principal until the grace has passed since it was asked; the manager's never is.
      const held = (askedAt: number) => asker.kind === "worker" && now - askedAt < this.#workerGraceMs;
      const questions = this.#watch.openQuestions(w.id);
      const read = this.#watch.screen(w.id);              // undefined: never read, offline or failed; no news about its menu
      const screen = read ?? "";
      for (const q of questions) {
        if (held(q.at)) continue;                          // N2: open less than WORKER_ASK_GRACE_MS, so not for the principal yet
        const parts = q.questions ?? [];
        const first = parts[0];
        out.push({
          ask: {
            ...base, id: escalationId(`q-${q.questionId ?? q.id}`), title: first?.question ?? q.text,
            context: parts.length > 1 ? parts.slice(1).map(p => `- ${p.question}`).join("\n") : null, contextKind: "markdown",
            options: (first?.options ?? []).map((o, i) => ({ key: String(i + 1), label: o.label, detail: o.description })),
            askedAt: q.at, messageId: q.id,
          },
          source: { kind: "open" }, answered: null,
        });
      }
      const menuKey = `menu:${w.id}`;
      if (!questions.length && menuOnScreen(screen)) {
        const lines = screen.split("\n").map(l => l.trimEnd());
        while (lines.length && !lines.at(-1)) lines.pop();
        const id = menuEscalationId(w.id);                     // "menu-pc_3fa2c1d0_12"; a legacy "%4" stays "menu-4" (spec §4)
        // First sight persists even while the ask is held, so its clock survives a restart; a held menu is no sighting,
        // sets no #menus and must not reach the else below, which drops the first sight and would restart the clock.
        const askedAt = this.#since(menuKey, now);
        if (!held(askedAt)) {
          this.#menus.set(id, menuIdentity(screen) ?? "");
          out.push({
            ask: {
              ...base, id: escalationId(id), title: "Waiting at a prompt on its screen",
              context: lines.slice(-SCREEN_LINES).join("\n"), contextKind: "screen", options: [],
              askedAt, messageId: null,
            },
            source: { kind: "open" }, answered: null,
          });
        }
      } else if (read !== undefined) {                      // only a screen that was read can say the menu is gone
        if (this.#firstSeen.delete(menuKey)) this.#store.dropAskFirstSeen(menuKey);      // the menu is gone: a menu shown again is a new ask
        this.#menus.delete(menuEscalationId(w.id));
      }
    }
    return out;
  }

  // The principal's Decision (E8–E11), a Command under the access policy (AC7). Delivered to the asker first, recorded
  // only once it arrived there; the words themselves are never stored, only their length and a hash. `seen`: the
  // version of the ask he answered (askVersion); restated since, the answer is refused as "changed" (E12).
  // An answer keeps a row as a send does (S5): "started" before it is typed, with the worker and the request, its store
  // and store sequence once its node answers, "done" once typed. A refusal that says nothing reached the pane removes
  // it. An answer whose node may have typed it (SendInDoubt), or whose typing threw (the legacy port's, maybe after the
  // paste: ADR-0008, phase C), is "uncertain" (the hub's 409) and keeps its row. So does one the hub
  // stopped while typing: its row has no store. A repeat of either, by the same request or by the same answer key (a
  // new tap of the same choice for the same ask), is settled with that node before anything else, as a send's is
  // (fleet core §3.1; final review C1 and its follow-up): typed there → a duplicate, recorded now; never started there
  // (unknown from that same store, not behind) → judged anew and typed; anything else, a row with no store included →
  // still uncertain, nothing typed. Without that, an agent database lost between the two would know no key, and the
  // answer would be typed twice.
  async answer(a: Authenticated, id: string, choice: Choice, requestId: string, seen?: string): Promise<AnswerResult> {
    if (!mayCommand(a.session, this.#now(), this.#policy())) return { ok: false, problem: "step_up", item: this.#view(id, a.endpoint.id) };
    if (choice.kind === "words" && choice.text.length > MAX_WORDS) return { ok: false, problem: "too_long", item: this.#view(id, a.endpoint.id) };
    if (choice.kind === "words" && !cleanText(choice.text)) return { ok: false, problem: "empty", item: this.#view(id, a.endpoint.id) };
    const now = this.#now();
    for (const [k, t] of this.#seen) if (now - t > REQUEST_TTL_MS) this.#seen.delete(k);
    const key = `${a.session.id}:${requestId}`;
    if (seen !== undefined && (isBriefId(id) || this.#briefOf.has(id))) {
      this.poll();
      const current = this.#x.get(id);
      if (current && seen !== this.#version(current)) return { ok: false, problem: "changed", item: this.#view(id, a.endpoint.id) };
    }
    const filed = this.#briefOf.get(id);
    if (filed && !isTaskBrief(filed.brief)) {
      if (filed.brief.letter) return this.#answerLetter(a, id, choice, key, seen);
      if (LETTER_TOPIC.test(filed.brief.topic) && choice.kind === "option" && choice.key === "A") {
        return { ok: false, problem: "letter_signature_required", message: SIGN_LETTER, item: this.#view(id, a.endpoint.id) };
      }
    }
    const givenUp = this.#queue?.byRequest(a.endpoint.id, requestId) ?? null;
    if (givenUp?.kind === "answer" && givenUp.escalationId === id && givenUp.state === "given_up") {
      const saved = this.#settledBriefAnswer(id, decisionOf(givenUp));
      if (saved && saved.delivery === undefined) {
        this.poll();
        return { ok: true, item: this.#view(id, a.endpoint.id) };
      }
      // An answer given up and no longer kept must be answered with a new request (E13).
      return { ok: false, problem: "not_delivered", item: this.#view(id, a.endpoint.id) };
    }
    if (this.#seen.has(key)) return { ok: true, item: this.#view(id, a.endpoint.id) };
    if (this.#inFlight.has(id)) return { ok: false, problem: "in_progress", item: this.#view(id, a.endpoint.id) };
    this.#inFlight.set(id, null);
    try {
      // A session's own action, as it was when the hub saw it (R6a): a repeat reaches the session after the
      // session has closed it. A [buttons] card the Manager wrote is not one of those.
      if (this.#sessionAsks.has(id) && this.#sessions) return await this.#answerSession(a, id, choice, key, seen);
      // A repeat of this request's answer in doubt first: whatever became of the ask since — gone from the board, or
      // asked again — it must learn what became of that answer (its row names the answer: this escalation, this choice,
      // as asked when the row was written; round 3.5 of the PR #55 review). Typed there, it is that earlier version's
      // answer (#settleAnswer); never started, the same choice is a new answer to the ask as it stands, judged and
      // typed anew (the answer key's own rule, round 2.8).
      const request = `${a.endpoint.id}:${requestId}`;
      const earlier = this.#store.sendOfRequest(request);
      if (earlier && holdsChoice(earlier.key, id, choice)) {
        const settled = await this.#settleAnswer(a, id, choice, earlier, key);
        if (settled) return settled;
      }
      this.poll();                                       // the list may have closed it a moment ago
      // A repeat of this request's answer through the manager's queue (spec §9.1): it reached the manager, may have, or
      // is queued as this ask's Decision: so it is, whatever the switch says now. Anything else (in doubt, given up, or
      // queued while its Decision was never taken: the fleet's event came, its answer didn't) is judged again below.
      const queued = this.#queue?.byRequest(a.endpoint.id, requestId) ?? null;
      if (queued?.kind === "answer" && queued.escalationId === id) {
        const held = sameDecision(this.#x.get(id)?.decision, decisionOf(queued));
        if (queued.state === "delivered" || queued.state === "uncertain" || (held && queued.state !== "sending" && queued.state !== "given_up")) {
          this.#seen.set(key, this.#now());
          return { ok: true, item: this.#view(id, a.endpoint.id) };
        }
        // Still in doubt while the switch is off: it may be queued, so it is never typed by hand (ruling 49).
        if (queued.state === "sending" && this.#queue && !this.#queue.on) return { ok: false, problem: "uncertain", item: this.#view(id, a.endpoint.id) };
      }
      const c = this.#x.check(id, choice, this.#now());
      if (!c.ok) return { ok: false, problem: c.error, item: this.#view(id, a.endpoint.id) };
      let e = c.value;
      if (seen !== undefined && seen !== this.#version(e)) return { ok: false, problem: "changed", item: this.#view(id, a.endpoint.id) };
      const k = answerKey(e.id, e, choice);
      // ... or of the same answer from another request, or another answer to this ask (E8), before anything is queued
      // or typed (review #29.2): an earlier answer this hub may have typed must block a second one, or the manager can
      // be given both. Once per answer, for the queue and the typed path alike (round 5.6 of the PR #55 review). What
      // follows is the ask as it judged it afresh (round 5.1).
      const judged = await this.#settleEarlier(a, id, choice, e, k, key);
      if ("refused" in judged) return judged.refused;
      e = judged.e;
      // A new answer: its take-back's line may be read before the hub hears it was accepted, so what is read from here on
      // counts for it.
      const back = this.#takenBack.get(e.id);
      if (back) this.#keep({ ...back, owed: awaited(back), readBefore: linesRead(back) });
      // A Memory note's Ask (ADR-0031 round 2): answered in the app, decided by Memory itself; never typed, never queued.
      if (e.id.startsWith("mem-")) return this.#answerMemory(a, e, choice, key);
      if (e.id.startsWith("signin-")) return { ok: false, problem: "bad_option", item: this.#view(id, a.endpoint.id) };
      if (this.#queue?.on && e.asker.kind === "manager") return await this.#queueAnswer(a, e, choice, requestId, key);
      if (!e.asker.workerId) {
        const conflict = e.asker.kind === "manager" && this.#watch.workers().some(w => w.name === this.#managerName && w.conflict);
        return { ok: false, problem: conflict ? "lane_conflict" : "no_pane", item: this.#view(id, a.endpoint.id) };
      }
      // ... and one queued for the manager before the switch went off, still in doubt: it may be queued (E8, ruling 49).
      if (this.#sendingFor(e).length) {
        log.warn(`answer to ${id} refused: an answer to it through the manager's queue is in doubt; nothing is typed directly`);
        return { ok: false, problem: "answer_in_doubt", item: this.#view(id, a.endpoint.id) };
      }
      const decided = decidedChoice(choice, e.options);
      const option = decided.kind === "option" ? decided : null;
      const line = option ? tapLine(e.id, option) : wordsLine(e.id, choice.kind === "words" ? choice.text : "");
      // Written before the first await, as a send's is: a hub that stops while this is typed leaves it "started".
      if (!this.#store.startAnswer(k, now, { workerId: e.asker.workerId, request, session: a.session.id, label: option?.label ?? null })) return { ok: false, problem: "uncertain", item: this.#view(id, a.endpoint.id) };
      let outcome: SendOutcome;
      // A node that may have typed it (SendInDoubt): "uncertain", the hub's 409, never a 500 the app reads as a refusal
      // (final review I1), and kept for its repeat with the store it went to. Any other throw keeps its row too (below).
      this.#inFlight.set(id, k);
      try { outcome = await this.#send(e.asker.workerId, line, k); }
      catch (err) {
        // Any other throw (the legacy port's tmux command list, which can fail after the paste) may have typed it too:
        // its row stays, with no store, so a repeat is uncertain and it is never typed twice (ADR-0008, phase C).
        if (!(err instanceof SendInDoubt)) {
          log.warn(`answer to ${e.id} in doubt: typing it threw, maybe after the paste; a repeat stays uncertain`, err);
          return { ok: false, problem: "uncertain", item: this.#view(id, a.endpoint.id) };
        }
        keepInDoubt(this.#store, k, err);
        log.warn(`answer to ${e.id} in doubt: its node may have typed it; a repeat asks the node`, err);
        return { ok: false, problem: "uncertain", item: this.#view(id, a.endpoint.id) };
      } finally { this.#inFlight.set(id, null); }
      settleOutcome(this.#store, k, outcome);                           // a retry may type it; "not_submitted" keeps its row
      if (outcome.problem) {
        log.warn(`answer to ${e.id} not delivered: ${outcome.problem}`);
        return { ok: false, problem: outcome.problem, item: this.#view(id, a.endpoint.id) };
      }
      const row = this.#store.send(k);
      if (e.briefVersion !== undefined && row && this.#deliveredEarlier(a, id, choice, row, key, outcome.typedAt, null)) {
        return { ok: false, problem: "changed", item: this.#view(id, a.endpoint.id) };
      }
      return this.#delivered(a, id, choice, key, option?.label ?? null);
    } finally { this.#release(id); }
  }

  #answerLetter(a: Authenticated, id: string, choice: Choice, key: string, seen?: string): AnswerResult {
    const item = () => this.#view(id, a.endpoint.id);
    const row = this.#store.brief(id);
    const ask = this.#x.get(id);
    if (!row || isTaskBrief(row.brief) || !row.brief.letter || !ask) return { ok: false, problem: "unknown", item: item() };
    if (seen !== undefined && seen !== this.#version(ask)) return { ok: false, problem: "changed", item: item() };
    if ((a.person ?? a.endpoint.personId ?? OWNER_ID) !== OWNER_ID) {
      return { ok: false, problem: "letter_signature_required", message: SIGN_LETTER, item: item() };
    }
    const sends = choice.kind === "option" && choice.key === "A";
    const proof = choice.kind === "option" ? choice.letterApproval : undefined;
    if (sends && (a.endpoint.kind !== "app" || !isLetterApproval(proof))) {
      return { ok: false, problem: "letter_signature_required", message: SIGN_LETTER, item: item() };
    }
    if (proof && (!sends || !sameLetter(row.brief.letter, proof.letter))) {
      return { ok: false, problem: "letter_approval_mismatch", message: "The signed letter differs from the filed letter.", item: item() };
    }
    const now = this.#now();
    if (this.#seen.has(key)) return { ok: true, item: item() };
    const before = { ...ask };
    const accepted = this.#x.record(id, choice, { endpointId: a.endpoint.id, sessionId: a.session.id }, now);
    if (!accepted.ok) return { ok: false, problem: accepted.error, item: item() };
    try {
      this.#store.transaction(() => {
        this.#store.saveDecision(id, { ...ask.decision!, ...(proof ? { letterApproval: proof } : {}) });
        this.#store.record([{ ...accepted.value, ...wordsKept(choice) }]);
        if (sends) {
          this.#store.setLetterDelivery(id, row.version, {
            state: "on_its_way", reason: null, accepted_at: null,
            deliverable_until: proof ? proof.expires_at + LETTER_RECEIPT_GRACE_SECONDS : null,
          });
        } else {
          this.#store.retireLetterContents(row, { state: "not_sent", reason: "declined", accepted_at: null, deliverable_until: null });
          this.#store.setBriefState(id, row.version, "settled", null, now);
        }
      });
    } catch (error) {
      Object.assign(ask, before);
      throw error;
    }
    this.#seen.set(key, now);
    this.poll();
    return { ok: true, item: item() };
  }

  // The answer in flight for this ask is done: what the queue said meanwhile is applied now.
  #release(id: string): void {
    this.#inFlight.delete(id);
    const held = this.#held.filter(c => c.row.escalationId === id);
    if (held.length > 0) this.#held = this.#held.filter(c => c.row.escalationId !== id);
    for (const c of held) this.#applyDelivery(c.row, c.view);
    if (held.length > 0) this.#notify();
    this.#followTakeBacks();
  }

  // The principal takes his answer back (E15), under the same access policy and one-at-a-time guard as an answer. One
  // still queued is withdrawn, so nothing was typed and nothing is said. One typed is followed by a line that says so,
  // on the answer's own route, and the ask opens only once that line is accepted: until then the answer stands.
  async takeBack(a: Authenticated, id: string, requestId: string, seen?: string): Promise<TakeBackResult> {
    if (!mayCommand(a.session, this.#now(), this.#policy())) return takeBackRefused("step_up");
    if (this.#inFlight.has(id)) return takeBackRefused("in_progress");
    this.#inFlight.set(id, null);
    try {
      this.poll();                                       // the list may have closed it a moment ago
      const e = this.#x.get(id);
      if (e && seen !== undefined && seen !== this.#version(e)) return takeBackRefused("changed");
      const why = this.#takeBackRefusal(e);
      if (why || !e?.decision) return takeBackRefused(why ?? "no_answer");
      const decision = { ...e.decision };
      const by = { endpointId: a.endpoint.id, sessionId: a.session.id };
      if (decision.delivery?.state === "queued") {
        const row = this.#queue?.answerRow(id, decision.at, decision.briefVersion) ?? null;
        if (!this.#queue || !row) return takeBackRefused("not_withdrawn");
        const cancelled = await this.#queue.cancel(row.deliveryId);
        if (cancelled.ok && cancelled.view.state === "given_up") return this.#takenBackNow(by, id, decision);
        if (cancelled.ok || cancelled.problem !== "already_typed") return takeBackRefused("not_withdrawn");
      }
      const asking = askIdentity(e);
      const told = await this.#tellTakenBack(a, e, decision, requestId);
      if (!told.ok) return told;
      this.poll();
      const now = this.#x.get(id);
      // Settled while the line was on its way: the asker acted first, and the answer stands. The line is still to be read.
      if (now && askIdentity(now) === asking && (now.status === "settled" || now.status === "expired")) {
        this.#countLine(this.#takeBackRecord(id), asking);
        return takeBackRefused("acted");
      }
      return this.#takenBackNow(by, id, decision, asking);
    } finally { this.#release(id); }
  }

  async #tellTakenBack(a: Authenticated, e: Escalation, decision: Decision, requestId: string): Promise<TakeBackResult> {
    const id = e.id as string;
    const line = untapLine(id, decision.choice);
    const name = `untap:${id}:${askIdentity(e)}`;
    if (this.#queue?.on) {
      // Its row names no escalation: it is no answer, so nothing that follows answers touches it.
      const r = await this.#queue.put({
        deliveryId: this.#queue.idFor(name), kind: "answer", escalationId: null, ask: null, choice: null,
        endpointId: a.endpoint.id, sessionId: a.session.id, requestId, queuedAt: this.#now(),
      }, line);
      if (!r.ok && r.problem === "uncertain") {
        log.warn(`answer to ${id}: the line that takes it back may be queued; it is followed`);
        return takeBackRefused("in_doubt");
      }
      if (!r.ok || r.view.state === "given_up") {
        log.warn(`answer to ${id} not taken back: the manager's queue did not take the line that says so`);
        return takeBackRefused("not_told");
      }
      return { ok: true };
    }
    const workerId = e.asker.workerId;
    if (!workerId) return takeBackRefused("not_told");
    const earlier = this.#store.send(name);
    if (earlier) {
      if (earlier.state === "done") return { ok: true };
      // In doubt: only its node can say. Typed there, the asker knows; never started, it is typed now.
      const settled = earlier.workerId === null ? { ok: false as const, problem: "uncertain" as const } : await this.#settle(name, earlier.workerId);
      if (settled !== null) return !settled.ok && settled.problem === "duplicate" ? { ok: true } : takeBackRefused("not_told");
    }
    if (!this.#store.startAnswer(name, this.#now(), { workerId, request: `${a.endpoint.id}:${requestId}`, session: a.session.id })) return takeBackRefused("not_told");
    let outcome: SendOutcome;
    try { outcome = await this.#send(workerId, line, name); }
    catch (err) {
      if (err instanceof SendInDoubt) keepInDoubt(this.#store, name, err);
      log.warn(`answer to ${id} not taken back: the line that says so may or may not have been typed`, err);
      return takeBackRefused("not_told");
    }
    settleOutcome(this.#store, name, outcome);
    if (outcome.problem) {
      log.warn(`answer to ${id} not taken back: ${outcome.problem}`);
      return takeBackRefused("not_told");
    }
    return { ok: true };
  }

  #takeBackRecord(id: string): TakeBack {
    return this.#takenBack.get(id) ?? { id, count: 0, at: 0, taps: [], lines: [], untaps: [[], []], untold: false, blocked: false, told: [], lost: [], owed: 0, readBefore: 0 };
  }

  // A line accepted for the asker is owed a reading, once per asking.
  #countLine(back: TakeBack, asking: string): void {
    if (!back.told.includes(asking)) this.#keep({ ...back, told: [...back.told, asking], owed: back.owed + 1 });
  }
  // The Decision goes, here and in the store, and the ask is open again. `told`: the asking whose line says so, on its way
  // to the asker (a queued answer that was cancelled typed nothing, and has none).
  #takenBackNow(by: { endpointId: EndpointId; sessionId: SessionId }, id: string, decision: Decision, told?: string): TakeBackResult {
    const at = this.#now();
    this.#x.takeBack(id, decision);
    const back = this.#takeBackRecord(id);
    const line = decision.choice.kind === "option" ? [tapLine(id, decision.choice)] : [];
    const record: TakeBack = {
      ...back, count: this.#x.takeBacks(id), at, untold: false,
      owed: back.owed + Number(told !== undefined && !back.told.includes(told)),
      told: [...new Set([...back.told, ...told === undefined ? [] : [told]])],
      taps: [...new Set([...back.taps, ...this.#tapMessages.get(id) ?? []])], lines: [...new Set([...back.lines, ...line])],
    };
    this.#takenBack.set(id, record);
    this.#store.takeBack(record);
    this.#store.record([{ type: "AnswerTakenBack", escalationId: id, ...by, at }]);
    log.info(`answer to ${id} taken back`);
    this.poll();
    this.#notify();
    return { ok: true };
  }

  // A session lane's ask, answered with session.answer as the principal (hub relay R6, R6a). The answer fits the
  // action's kind (sessionAnswerOf); it is the principal's Decision only once the session took it, so a refusal leaves
  // the ask open and the next answer is the session's to judge again. An ask the session no longer waits on, answered
  // here or in the lane, answers the session's own -32010. One choice for one asking is one key, so a repeat after a
  // lost answer gets the node's outcome of the first.
  async #answerSession(a: Authenticated, id: string, choice: Choice, key: string, seen: string | undefined): Promise<AnswerResult> {
    const sessions = this.#sessions;
    const item = () => this.#view(id, a.endpoint.id);
    this.poll();
    const c = this.#x.check(id, choice, this.#now());
    if (!c.ok) {
      if (c.error === "already_answered" || c.error === "settled") return { ok: false, problem: "changed", item: item(), rpcCode: ACTION_GONE };
      // An ask the board does not answer (several questions): refused here, and nothing reaches the session (round 07).
      const asked = this.#x.get(id);
      const pending = asked?.asker.workerId && asked.messageId ? sessions?.asks(asked.asker.workerId).find(x => x.actionId === asked.messageId) ?? null : null;
      const message = pending ? sessionAskRefusal(pending) : null;
      return { ok: false, problem: c.error, item: item(), ...(message === null ? {} : { message }) };
    }
    const e = c.value;
    if (seen !== undefined && seen !== this.#version(e)) return { ok: false, problem: "changed", item: item() };
    const laneId = e.asker.workerId;
    const actionId = e.messageId;
    const action = laneId && actionId ? sessions?.asks(laneId).find(x => x.actionId === actionId) ?? null : null;
    if (!sessions || !laneId || !actionId || !action) return { ok: false, problem: "changed", item: item(), rpcCode: ACTION_GONE };
    const answer = sessionAnswerOf(action, choice);
    if (!answer) return { ok: false, problem: "bad_option", item: item() };
    const out = await sessions.answerAsk(laneId, actionId, answer, fleetKey(answerKey(e.id, e, choice)));
    if (out.ok) {
      const label = choice.kind === "option" ? e.options.find(o => o.key === choice.key)?.label ?? null : null;
      return this.#delivered(a, id, choice, key, label);
    }
    log.warn(`answer to ${id} not taken by its session${out.rpcCode === null ? "" : ` (${out.rpcCode})`}`);
    if (out.rpcCode === ACTION_GONE) return { ok: false, problem: "changed", item: item(), rpcCode: ACTION_GONE };
    if (out.rpcCode !== null) return { ok: false, problem: "not_a_choice", item: item(), rpcCode: out.rpcCode };
    return { ok: false, problem: out.executed === "maybe" ? "uncertain" : "node_offline", item: item() };
  }

  // The principal's answer to a Memory note's Ask (ADR-0031 round 2; M4, M5, M8): approve or reject, decided by Memory
  // itself under step-up — `answer()` judged the session already (AC7) and `decide` judges it again. Nothing is typed
  // and no queue is touched: the hub holds the ask, so the Decision is recorded as any answer is (E8), and the feed and
  // every endpoint learn it. A note that stopped waiting answers "changed" (E12): the Ask no longer says what he was
  // shown. Nothing is recorded on a refusal.
  #answerMemory(a: Authenticated, e: Escalation, choice: Choice, key: string): AnswerResult {
    const item = this.#view(e.id, a.endpoint.id);
    if (choice.kind !== "option" || (choice.key !== "approve" && choice.key !== "reject")) return { ok: false, problem: "bad_option", item };
    const noteId = e.id.slice(4).toUpperCase();                  // mem-n-12 → N-12
    const memory = this.#memory?.() ?? null;
    if (!memory) return { ok: false, problem: "changed", item };
    // The Ask answered is the Ask Memory files for that note now, word for word (E12): whatever else carries the id, or
    // whatever the note became, a tap approves only what Memory itself showed him.
    const note = memory.pending().find(n => n.id === noteId);
    if (!note || e.asker.name !== "memory" || this.#version(e) !== askVersion(memoryAsk(note))) return { ok: false, problem: "changed", item };
    const r = memory.decide(a, noteId, choice.key);
    if (!r.ok) return { ok: false, problem: r.problem === "step_up" ? "step_up" : "changed", item };
    log.info(`memory note ${noteId} ${choice.key === "approve" ? "approved" : "rejected"} in the app`);   // the id only, never the body or a code
    return this.#delivered(a, e.id as string, choice, key, e.options.find(o => o.key === choice.key)?.label ?? null);
  }

  #sendingFor(e: Escalation) {
    const queue = this.#queue;
    if (!queue) return [];
    return e.briefVersion === undefined ? queue.sendingOf(`hub:${askPrefix(e.id, e)}`)
      : queue.answersTo(e.id).filter(row => row.state === "sending" && rowAnswers(row, JSON.parse(row.choice ?? "{}") as StoredChoice, e)
        && takeBacksOf(row) === (e.takeBacks ?? 0));
  }

  // The manager's answer through the fleet's queue (spec §9.1, E13): queued, it counts as given (E8) and the card says
  // so, with why it waits; the queue's later word moves it on (#onDelivery). Its id is its key (`hub:<key>`), so the
  // switch never types it twice. A manager mid-restart is no refusal: its sticky name waits on its node (spec §4.6).
  async #queueAnswer(a: Authenticated, e: Escalation, choice: Choice, requestId: string, key: string): Promise<AnswerResult> {
    const queue = this.#queue as ManagerQueue;
    const id = e.id as string;
    const k = answerKey(e.id, e, choice);
    // An answer typed directly before the queue was on, still in doubt, was settled with its node already (answer(),
    // #settleEarlier), as every earlier answer to this ask is, before anything is queued.
    // Another answer to this ask whose delivery is in doubt (the fleet took it and never answered) may be queued (E8).
    const deliveryId = queue.idFor(k);
    if (this.#sendingFor(e).some(r => r.deliveryId !== deliveryId)) {
      log.warn(`answer to ${id} refused: another answer to it may be queued for the manager (its delivery is in doubt)`);
      return { ok: false, problem: "answer_in_doubt", item: this.#view(id, a.endpoint.id) };
    }
    const option = choice.kind === "option" ? e.options.find(o => o.key === choice.key) : undefined;
    const line = option ? tapLine(e.id, option) : wordsLine(e.id, choice.kind === "words" ? choice.text : "");
    const version = this.#version(e);
    const asked = { version, ...(e.briefVersion === undefined ? {} : { briefVersion: e.briefVersion }), ...(e.takeBacks ? { takeBacks: e.takeBacks } : {}) };
    const stored: StoredChoice = option ? { kind: "option", key: option.key, label: option.label, ...asked }
      : { kind: "words", length: choice.kind === "words" ? choice.text.trim().length : 0, digest: digest(choice.kind === "words" ? choice.text : ""), ...asked };
    const r = await queue.put({
      deliveryId, kind: "answer", escalationId: id, ask: askingMessage(e), choice: JSON.stringify(stored),
      endpointId: a.endpoint.id, sessionId: a.session.id, requestId, queuedAt: this.#now(),
    }, line);
    const nowAsk = this.#x.get(id);
    if (!nowAsk || this.#version(nowAsk) !== version) {
      if (r.ok) {
        log.warn(`answer to ${id} was queued for an ask that was restated meanwhile; its delivery is withdrawn`);
        void queue.cancel(r.row.deliveryId);
      }
      return { ok: false, problem: "changed", item: this.#view(id, a.endpoint.id) };
    }
    if (!r.ok) {
      log.warn(`answer to ${id} not queued for the manager: ${r.problem}`);
      return { ok: false, problem: r.problem === "timeout" ? "busy" : r.problem, item: this.#view(id, a.endpoint.id) };
    }
    // The Decision as its row has it: a repeat in doubt keeps its first attempt's time and provenance.
    const expected = decisionOf(r.row);
    const q = this.#x.receiveQueued(id, expected);
    if (!q.ok) {                       // closed or asked again while it was queued: the next poll withdraws it
      log.warn(`answer to ${id} queued, but its ask no longer takes it (${q.error}); its delivery is withdrawn`);
      return { ok: false, problem: q.error, item: this.#view(id, a.endpoint.id) };
    }
    this.#store.saveDecision(id, q.value);
    this.#seen.set(key, this.#now());
    log.info(`answer to ${id} queued for the manager`);
    this.#applyDelivery(r.row, queue.view(deliveryId) ?? r.view);   // the latest word: a repeat may find it delivered already
    this.#notify();
    return { ok: true, item: this.#view(id, a.endpoint.id) };
  }

  // An answer in doubt, settled with the node it went to (SteeringService's settle, on its row): typed there → delivered,
  // a duplicate at the node's time; null → the node never started it (its row is gone), so the answer is judged anew;
  // anything else → uncertain. A row already done was settled before: delivered. Whose duplicate it is, the row says
  // (A1): another endpoint's row, done or settled now, is not this caller's answer — its result says what its view
  // says, answered from elsewhere, not a duplicate of its own (rounds 2.5 and 3.4). A row that names no request is
  // recorded under the caller, whose answer key it holds, and stays its duplicate.
  async #settleAnswer(a: Authenticated, id: string, choice: Choice, row: SendRow, key: string): Promise<AnswerResult | null> {
    const requester = this.#requesterOf(row);
    const others = requester !== null && requester.endpointId !== a.endpoint.id;
    if (row.state === "done") {
      // Another endpoint's row, done, is its answer and never this caller's duplicate: the same rule as a settled one
      // (round 3.4). Typed, it is recorded for that endpoint; queued, its inbox records it once delivered (E13).
      if (others) {
        this.#record(id, choice, requester, row.label);
        return { ok: false, problem: "already_answered", item: this.#view(id, a.endpoint.id) };
      }
      this.#seen.set(key, this.#now());
      return { ok: true, item: this.#view(id, a.endpoint.id), duplicate: true, at: row.typedAt ?? row.at };
    }
    const settled = row.workerId === null ? { ok: false as const, problem: "uncertain" as const } : await this.#settle(row.key, row.workerId);
    if (settled === null) return null;
    if (!settled.ok && settled.problem === "duplicate") {
      if (!others) {
        // Its own request's row, for a version of the ask that is gone or was asked again since: delivered, but an
        // answer to that earlier version, never to the ask as it stands (E11, E12; round 3.5). Which it is, the
        // aggregate says (round 4.6); for the ask as it stands, it is the ask's own Decision.
        return this.#deliveredEarlier(a, id, choice, row, key, settled.at, requester)
          ?? this.#delivered(a, id, choice, key, row.label, settled.at, requester ?? undefined);
      }
      // Recorded for its own endpoint. This caller's request delivered nothing, so it is not remembered as delivered:
      // a retry of it is told the same, never ok (round 3.3).
      this.#record(id, choice, requester, row.label);
      return { ok: false, problem: "already_answered", item: this.#view(id, a.endpoint.id) };
    }
    log.warn(`answer to ${id} in doubt: its node can't say it never typed it; it stays uncertain`);
    return { ok: false, problem: "uncertain", item: this.#view(id, a.endpoint.id) };
  }

  // Every answer to this ask that its node may have typed, settled with that node before this one is typed or queued
  // (E8): the same choice's row first (a repeat by another request), then another choice's. Each ends in a result for
  // the caller, or in nothing when its node never started it, and then its row is gone. A tap that row hid as its own
  // paste was no paste: a hand typed it, and it answers the ask. So once a row went, the ask is judged again from a
  // fresh read before anything is typed (the conservative outcome, E8): the hub never writes its own row after a tap
  // that answers the ask, and no order of what it read and wrote is needed (round 4.1 of the PR #55 review). Asked
  // again or restated meanwhile, the answer is refused as changed (E12), with or without a `seen` (round 5.1): never
  // typed under the earlier version's key, nor with a label he did not see. Meanwhile is since the caller judged `e`
  // (and held `seen` to it): a poll updates an escalation in place, so its version is taken before the first await.
  // Otherwise the result is the ask as judged afresh, which the caller goes on with.
  async #settleEarlier(a: Authenticated, id: string, choice: Choice, e: Escalation, k: string, key: string): Promise<{ refused: AnswerResult } | { e: Escalation }> {
    const version = this.#version(e);
    const prefix = askPrefix(e.id, e);
    const own = this.#store.send(k);
    const others = this.#store.answersOfAsk(prefix).filter(r => r.key !== k);
    if (own === null && others.length === 0) return { e };
    if (own) {
      const settled = await this.#settleAnswer(a, id, choice, own, key);
      if (settled) return { refused: settled };
    }
    const other = await this.#otherAnswer(a, id, prefix, others);
    if (other) return { refused: other };
    this.poll();
    const current = this.#x.get(id);
    if (current && (answerKey(current.id, current, choice) !== k || this.#version(current) !== version)) {
      return { refused: { ok: false, problem: "changed", item: this.#view(id, a.endpoint.id) } };
    }
    const c = this.#x.check(id, choice, this.#now());
    return c.ok ? { e: c.value } : { refused: { ok: false, problem: c.error, item: this.#view(id, a.endpoint.id) } };
  }

  // Another answer to the same ask (another choice, another request) that its node may have typed (E8 while an answer is
  // in doubt; fleet core §3.1). It is settled with that node first, as a repeat of it would be: never started there →
  // its row is gone and this answer is judged as usual (null); typed there, now or before → it was his answer, recorded
  // now, and this one is refused as a second answer; anything else → this one is refused as in doubt. Nothing is typed
  // in either refusal.
  async #otherAnswer(a: Authenticated, id: string, prefix: string, rows: readonly SendRow[]): Promise<AnswerResult | null> {
    for (const other of rows) {
      const settled = other.state === "done" ? { ok: false as const, problem: "duplicate" as const, at: other.typedAt ?? other.at }
        : other.workerId === null ? { ok: false as const, problem: "uncertain" as const }
        : await this.#settle(other.key, other.workerId);
      if (settled === null) continue;
      if (!settled.ok && settled.problem === "duplicate") {
        this.#typedEarlier(other, id, other.key.slice(prefix.length), { endpointId: a.endpoint.id, sessionId: a.session.id });
        return { ok: false, problem: "already_answered", item: this.#view(id, a.endpoint.id) };
      }
      log.warn(`answer to ${id} refused: another answer to it is in doubt (its node can't say it never typed it)`);
      return { ok: false, problem: "answer_in_doubt", item: this.#view(id, a.endpoint.id) };
    }
    return null;
  }

  // Who sent the answer a row in doubt holds (A1): the endpoint its request names ("<endpoint>:<request id>") and the
  // session under it when this hub wrote the row down. The split is at the last colon: the request id is the uuid, the
  // part known to carry no colon, while an endpoint id may take a prefixed form with one of its own (round 2.6). Null
  // when the row names no request.
  #requesterOf(row: SendRow): { endpointId: EndpointId; sessionId: SessionId | null } | null {
    const at = row.request?.lastIndexOf(":") ?? -1;
    if (at <= 0) return null;
    return { endpointId: endpointId(row.request!.slice(0, at)), sessionId: row.requestSession === null ? null : sessionId(row.requestSession) };
  }

  // An answer found typed at the asker (an answer in doubt that its node had typed): his Decision (E8), once, as it was
  // decided: its option, with the label it was typed with (#shown), or words, whose digest its key carries (their
  // length isn't kept). The row it was found under names whose answer it was, not whoever's repeat settled it (review
  // of PR #55). A row that names no requester — from before requests were kept — is recorded under whoever's repeat
  // learnt it, as before the request column: unrecorded, the ask could never close, every answer refused as already
  // answered (round 2.3).
  #typedEarlier(row: SendRow, id: string, part: string, by: { endpointId: EndpointId; sessionId: SessionId | null }) {
    const requester = this.#requesterOf(row) ?? by;
    const e = this.#x.get(id);
    if (!e || e.status !== "open") return;
    const option = part.startsWith("option:") ? part.slice("option:".length) : null;
    const chosen = option === null ? { kind: "words" as const } : { kind: "option" as const, key: option };
    const r = this.#x.recordTyped(id, decidedChoice(chosen, this.#shown(id, chosen, row.label)), requester, this.#now());
    if (!r.ok) { log.warn(`answer to ${id} found typed but not recorded: ${r.error}`); return; }
    const decision = this.#x.get(id)?.decision;
    if (decision) this.#store.saveDecision(id, decision);
    this.#store.record([{ ...r.value, ...(option === null ? { digest: part.slice("words:".length) } : {}) }]);
    this.#notify();
  }

  // The answer arrived: recorded as his Decision (E8), once. `label`: its row's, the one it was typed with (#shown).
  // `at`: a duplicate's time on the node that typed it. `by` defaults to the caller; an answer in doubt that another
  // endpoint's repeat settled is recorded for its row's own requester — the endpoint whose answer it was — not whoever's
  // repeat learnt it (review of PR #55).
  #delivered(a: Authenticated, id: string, choice: Choice, key: string, label: string | null, at?: number, by?: { endpointId: EndpointId; sessionId: SessionId | null }): AnswerResult {
    this.#seen.set(key, this.#now());
    this.#record(id, choice, by ?? { endpointId: a.endpoint.id, sessionId: a.session.id }, label);
    return { ok: true, item: this.#view(id, a.endpoint.id), ...(at === undefined ? {} : { duplicate: true as const, at }) };
  }
  // A request's answer found typed for a version of the ask that is gone from the board or was asked again since: it
  // reached the asker, so the caller is told so (a duplicate at the node's time) and it is recorded with its provenance
  // (A1), as an answer to that earlier version, as the inbox records a late one, with the label that version showed:
  // its row's (#shown; E9, round 4.5). The ask as it stands is not answered by it (E11, E12): asked again, it stays
  // open. The aggregate records it, as every answered event (round 4.6), and says null when the row's asking is the ask
  // as it stands: no earlier answer.
  #deliveredEarlier(a: Authenticated, id: string, choice: Choice, row: SendRow, key: string, at: number, by: { endpointId: EndpointId; sessionId: SessionId | null } | null): AnswerResult | null {
    const event = this.#x.recordEarlier(id, askingOf(row.key, id, choice), decidedChoice(choice, this.#shown(id, choice, row.label)), by ?? { endpointId: a.endpoint.id, sessionId: a.session.id }, this.#now());
    if (!event) return null;
    this.#seen.set(key, this.#now());
    this.#store.record([{ ...event, ...wordsKept(choice) }]);
    log.info(`answer to ${id} found typed, for an earlier version of its ask: recorded as that version's answer`);
    return { ok: true, item: this.#view(id, a.endpoint.id), duplicate: true, at };
  }
  // The Decision itself, for the endpoint whose answer it was, without saying anything to whoever learnt it. `label`:
  // its row's (#shown).
  #record(id: string, choice: Choice, by: { endpointId: EndpointId; sessionId: SessionId | null }, label: string | null) {
    const r = this.#x.record(id, choice, by, this.#now(), this.#shown(id, choice, label));
    if (r.ok) {
      const decision = this.#x.get(id)?.decision;
      if (decision) this.#store.saveDecision(id, decision);
      this.#store.record([{ ...r.value, ...wordsKept(choice) }]);
    } else {
      log.warn(`answer to ${id} delivered but not recorded: ${r.error}`);
    }
    this.#notify();
  }
  // The options an answer is labelled from (E9), one rule for every record of it (rounds 5.2 and 5.3 of the PR #55
  // review): the label its row kept, the one the hub typed, whatever the ask was restated as since (round 4.5). A row
  // from before labels were kept (migration 22) has none: the label is then the held ask's own for that option, as
  // before the column, and the key only when the ask no longer has it. Never the request's.
  #shown(id: string, choice: { kind: "option"; key: string } | { kind: "words" }, label: string | null): readonly { key: string; label: string }[] {
    return choice.kind === "option" && label !== null ? [{ key: choice.key, label }] : this.#x.get(id)?.options ?? [];
  }
}
