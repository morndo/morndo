// Filing a decision brief (ADR-0023 §5): an agent token, the same lint the CLI runs, then one row per version. A worker's
// brief is a draft the manager forwards or declines (owner decision Q1). An open brief is an Ask the escalation
// service sights (`tracking: "hub"`, or the list item a `ref` names). The audit records the id, version, asker and
// token, never the text. A refusal is a log line of its codes, not an audit row.
import {
  HUB_TTL_MS, KEEP_SETTLED_MS, OWNER_ID, LETTER_RECEIPT_GRACE_SECONDS, LETTER_TOPIC, isLetter, sameLetter, letterHasRedactedField, letterQuestion, letterBrief, letterCanStillArrive,
  type Letter, type LetterApproval, type LetterDelivery, type LetterAnswerContext, type LetterSummary,
  BRIEF_REF, briefAcceptsChoice, briefPictures, briefQuestionScore, decidedChoice, isTaskBrief, zonedClock,
  type Asker, type BoardActor, type BriefProblem, type FiledBrief,
} from "@morndo/domain";
import { createHash } from "node:crypto";
import { redactKeyMaterial, redactText } from "@morndo/protocol";
import { lintRequestForFiling, parseBriefMarkdown } from "../adapters/brief-template.ts";
import { preparePictures } from "../adapters/brief-pictures.ts";
import { log } from "../adapters/log.ts";
import { wordsLinePrefix } from "../adapters/manager-protocol.ts";
import type { BriefAudit, BriefRecord, BriefState, Store } from "../adapters/store.ts";
import type { EscalationService } from "./escalation-service.ts";
import { hubTimeZone } from "./time-zone.ts";

export type Filing = ({ kind: "markdown"; text: string } | { kind: "json"; value: unknown }) & { pictures?: unknown };
const signedBrief = (brief: FiledBrief) => !isTaskBrief(brief) && Boolean(brief.letter || brief.letterSummary);
const visibleBrief = (brief: FiledBrief): FiledBrief =>
  !isTaskBrief(brief) && (brief.letter || brief.letterSummary) ? letterBrief(brief) : brief;
function replyContext(input: unknown): LetterAnswerContext | null {
  if (!input || typeof input !== "object") return null;
  const { subject, opening } = input as Record<string, unknown>;
  if (typeof subject !== "string" || typeof opening !== "string") return null;
  const clean = (text: string) => Array.from(redactText(text, "")
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800\u{1d159}]/gu, " ")).slice(0, 200).join("");
  return { subject: clean(subject), opening: clean(opening) };
}
const MAX_OPEN = 20;
const WHY_CAP = 300;
const EARLIER_ANSWER_MS = 180 * 86_400_000;
const DAY = 86_400_000;

const SAME_QUESTION = 0.6;
// C0 controls and DEL, except tab and newline. Checked by code point so the pattern is not a control-character regex.
const hasControl = (text: string) => {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 8 || c === 11 || c === 12 || (c >= 13 && c <= 31) || c === 127) return true;
  }
  return false;
};

// What one poll sights. `ref` set: this joins that list item (the list decides E10) instead of a hub-tracked ask.
// `closed`: the asker withdrew or settled it. Withdrawing a task with an open ref restores the underlying list item.
export type BriefSighting = {
  id: string;
  ref: string | null;
  brief: FiledBrief;
  version: number;
  at: number;
  asker: Asker;
  draftedBy: string | null;
  letterDelivery?: LetterDelivery;
  closed: { state: "withdrawn" | "settled" | "expired"; resolution: string | null; at: number } | null;
};

type Filer = { kind: "manager" | "worker"; name: string; token: string };
type Warning = BriefProblem;
type BriefRefusal = { ok: "refused"; problems: BriefProblem[] };

export type FileResult =
  | { ok: "filed"; id: string; version: number; warnings: Warning[] }
  | { ok: "dry"; warnings: Warning[] }
  | BriefRefusal
  | { ok: false; problem: "bad_ref" | "ref_taken" | "too_many_open" | "not_allowed" | "no_ledger" };

export type BriefAction =
  | { ok: true; id: string; version: number; status: BriefState; warnings?: Warning[] }
  | BriefRefusal
  | { ok: false; problem: "unknown" | "not_allowed" | "reason_needed" | "too_long" | "bad_text" | "too_many_open" | "not_open" | "bad_ref" | "ref_taken" | "due_past" | "no_ledger" };

export type BriefAnswer = { kind: "option"; key: string; label: string } | { kind: "words" } | null;
export type BriefSummary = {
  id: string; version: number; topic: string; headline: string; status: BriefState | "expired";
  answer: BriefAnswer; draftedBy: string | null; asker: { kind: "manager" | "worker"; name: string };
  resolution: string | null;
};
export type BriefDetail = Omit<BriefSummary, "answer"> & {
  answer: (NonNullable<BriefAnswer> & { version?: number; byOwner: boolean; letterApproval?: LetterApproval }) | null;
  brief: FiledBrief;
  letter?: Letter;
  letterSummary?: LetterSummary;
  answers?: LetterAnswerContext | null;
  letterDelivery?: LetterDelivery;
  picturesRemoved?: true;
};

const filer = (actor: BoardActor): Filer | null =>
  actor.kind === "principal" ? null : { kind: actor.kind, name: actor.name, token: actor.token };

function refusePictures(text: string) {
  return { ok: "refused" as const, problems: [{ level: "error" as const, code: "bad_block", where: "blocks", text }] };
}

export class BriefService {
  #store: Store;
  #escalations: EscalationService;
  #now: () => number;
  #managerName: string;
  #managerWorkerId: () => string | null;
  #hasLedger: boolean;
  // Filing a draft and asking the question are separate events. The permanent audit records the
  // claimed id and version in the forwarding transaction, including when a withdrawn ref is reused.
  #forwarded = new Map<string, { version: number; at: number }>();

  constructor(p: {
    store: Store; escalations: EscalationService; managerName: string;
    managerWorkerId?: () => string | null; now?: () => number; hasLedger?: boolean;
  }) {
    this.#store = p.store;
    this.#escalations = p.escalations;
    this.#now = p.now ?? Date.now;
    this.#managerName = p.managerName;
    this.#managerWorkerId = p.managerWorkerId ?? (() => null);
    this.#hasLedger = p.hasLedger ?? false;
    if (this.#hasLedger) {
      for (const event of this.#store.auditOf("BriefForwarded", -1)) {
        if (event.type === "BriefForwarded" && BRIEF_REF.test(event.id)) {
          this.#forwarded.set(event.id, { version: event.version, at: event.at });
        }
      }
    }
  }

  // Open and recently closed briefs. A withdrawn task with an open ref yields to the list item in the escalation
  // poll. Drafts stay with the manager. Called from the escalation poll; it must not poll again.
  sightings(): BriefSighting[] {
    const now = this.#now();
    const out: BriefSighting[] = [];
    for (const row of this.#store.currentBriefs()) {
      const letter = signedBrief(row.brief);
      if (row.state === "open" && row.ref === null && now >= row.brief.due + HUB_TTL_MS &&
          (!letter || !this.#store.decision(row.id))) {
        row.state = "expired";
        row.closedAt = row.brief.due + HUB_TTL_MS;
        this.#store.setBriefState(row.id, row.version, row.state, null, row.closedAt);
      }
      if (letter) {
        let delivery = this.#letterDelivery(row)!;
        if (delivery.state === "on_its_way" && delivery.deliverable_until === null) {
          delivery = { state: "not_sent", reason: "signature_expired", accepted_at: null, deliverable_until: null };
          this.#store.transaction(() => {
            this.#store.retireLetterContents(row, delivery);
            this.#store.setBriefState(row.id, row.version, "settled", null, now);
          });
          row.state = "settled";
          row.closedAt = now;
        } else if ((delivery.state === "sent" || delivery.state === "not_sent") && delivery.deliverable_until === null) {
          this.#store.retireLetterContents(row, delivery);
        }
        if (row.state === "open" || row.closedAt !== null && now - row.closedAt <= 30 * DAY) out.push(this.#sight(row));
        continue;
      }
      // A draft the manager never forwarded was never an ask: not on the board, and not a settlement of a list item.
      // A withdrawn or settled row is sighted only when the principal was the asker (he filed it, or it was forwarded).
      const shown = row.state === "open" || (row.askerKind === "manager" && (row.state === "withdrawn" || row.state === "settled"));
      if (!shown) continue;
      if ((row.state === "withdrawn" || row.state === "settled") && row.closedAt !== null && now - row.closedAt > KEEP_SETTLED_MS) continue;
      out.push(this.#sight(row));
    }
    this.#store.checkpointRetiredLetters();
    return out;
  }

  #sight(row: BriefRecord): BriefSighting {
    const asker: Asker = row.askerKind === "manager"
      ? { kind: "manager", name: "Manager", workerId: this.#managerWorkerId() }
      : { kind: "worker", name: row.askerName, workerId: null };
    const closed = row.state === "withdrawn" || row.state === "settled" || row.state === "expired"
      ? { state: row.state, resolution: row.resolution, at: row.closedAt ?? row.filedAt }
      : null;
    // A restatement files a new version with its own opening time.
    const forwarded = this.#forwarded.get(row.id);
    const at = forwarded?.version === row.version ? forwarded.at : row.filedAt;
    return {
      id: row.id, ref: row.ref, brief: visibleBrief(row.brief), version: row.version, at, asker,
      draftedBy: row.draftedBy, closed,
      ...(this.#letterDelivery(row) ? { letterDelivery: this.#letterDelivery(row)! } : {}),
    };
  }

  file(body: Filing, actor: BoardActor, dry: boolean, again: string | null = null): FileResult {
    const who = filer(actor);
    if (!who) return { ok: false, problem: "not_allowed" };
    const { draft, problems } = body.kind === "markdown" ? parseBriefMarkdown(body.text, hubTimeZone(this.#store).zone) : { draft: body.value, problems: [] as BriefProblem[] };
    const topic = (draft as { topic?: unknown } | null)?.topic;
    if (draft && typeof draft === "object" && Object.hasOwn(draft, "letter")) {
      if (!this.#isLetterBridge(who)) return { ok: false, problem: "not_allowed" };
      const letter = (draft as { letter: unknown }).letter;
      if (!isLetter(letter) || typeof topic !== "string" || !LETTER_TOPIC.test(topic) ||
          (draft as { ref?: unknown }).ref != null || (draft as { kind?: unknown }).kind === "task") {
        return { ok: "refused", problems: [{ level: "error", code: "bad_letter", where: "letter", text: "File a v1 letter snapshot as its own bridge decision." }] };
      }
      if (letterHasRedactedField(letter, redactKeyMaterial)) {
        return { ok: "refused", problems: [{ level: "error", code: "letter_redacted", where: "letter", text: "The letter contains something that looks like a key." }] };
      }
      const reference = letter.sender_line.split("#")[0] + "/" + letter.id;
      const expectedTopic = "Letter 1-" + createHash("sha256").update(reference).digest("hex").slice(0, 48);
      if (topic !== expectedTopic) return { ok: false, problem: "not_allowed" };
      return this.#store.transaction(() => {
        const first = this.#store.firstSignedLetterBrief(topic, who.token);
        if (!dry && first) {
          if (isTaskBrief(first.brief) || !first.brief.letter || !sameLetter(first.brief.letter, letter)) {
            return { ok: "refused" as const, problems: [{ level: "error" as const, code: "letter_changed", where: "letter", text: "A changed letter needs a new draft and decision." }] };
          }
          return { ok: "filed" as const, id: first.id, version: 1, warnings: [] };
        }
        const answers = letter.reply === null ? null : replyContext((draft as { answers?: unknown }).answers);
        return this.#accept({ ...letterQuestion(topic, this.#now() + DAY), letter, answers }, [], undefined, who, dry, null);
      }, "immediate");
    }
    if (dry || who.kind !== "manager" || typeof topic !== "string" || !LETTER_TOPIC.test(topic)) {
      return this.#accept(draft, problems, body.pictures, who, dry, null, again);
    }
    // The reserved topic identifies one draft. A retry finds the first filing
    // even after a restatement. The hub's clock sets the first review deadline.
    return this.#store.transaction(() => {
      const row = this.#store.firstLetterBrief(topic, who.name, this.#now() - 30 * DAY);
      return row ? { ok: "filed" as const, id: row.id, version: 1, warnings: [] }
        : this.#accept({ ...(draft as object), due: this.#now() + DAY }, problems, body.pictures, who, dry, null, again);
    }, "immediate");
  }

  firstLetterFiling(actor: BoardActor, topic: string): { id: string; due: number } | null {
    const who = filer(actor);
    if (who?.kind !== "manager" || !LETTER_TOPIC.test(topic)) return null;
    if (!this.#isLetterBridge(who)) return this.#store.firstLetterBrief(topic, who.name, this.#now() - 30 * DAY);
    const row = this.#store.firstSignedLetterBrief(topic, who.token);
    return row && { id: row.id, due: row.brief.due };
  }

  restate(id: string, body: Filing, actor: BoardActor, dry: boolean): FileResult | { ok: false; problem: "unknown" | "not_allowed" | "not_open" | "letter_immutable" } {
    const who = filer(actor);
    if (!who) return { ok: false, problem: "not_allowed" };
    const row = this.#store.brief(id);
    if (!row || !this.#canSee(row, who)) return { ok: false, problem: "unknown" };
    if (!this.#isAsker(row, who)) return { ok: false, problem: "not_allowed" };
    if (signedBrief(row.brief) ||
        (body.kind === "json" && body.value !== null && typeof body.value === "object" && Object.hasOwn(body.value, "letter"))) {
      return { ok: false, problem: "letter_immutable" };
    }
    if (row.state !== "open" && row.state !== "draft") return { ok: false, problem: "not_open" };
    const { draft, problems } = body.kind === "markdown" ? parseBriefMarkdown(body.text, hubTimeZone(this.#store).zone) : { draft: body.value, problems: [] as BriefProblem[] };
    return this.#accept(draft, problems, body.pictures, who, dry, row);
  }

  #accept(draft: unknown, adapterProblems: BriefProblem[], pictures: unknown, who: Filer, dry: boolean, previous: BriefRecord | null, again: string | null = null): FileResult {
    const now = this.#now();
    const lint = lintRequestForFiling(draft, now);
    const errors = [...adapterProblems.filter(p => p.level === "error"), ...lint.problems.filter(p => p.level === "error")];
    if (errors.length || !lint.brief) {
      log.info(`brief refused (${errors.length}): ${[...new Set(errors.map(p => p.code))].join(", ")}`);
      return { ok: "refused", problems: errors };
    }
    if (!previous && (isTaskBrief(lint.brief) || !lint.brief.letter)) {
      const earlier = this.#earlierRefusal(lint.brief, who, again);
      if (earlier) return earlier;
    }
    const warnings = lint.problems.filter(p => p.level === "warning");
    let prepared;
    try { prepared = preparePictures(lint.brief, pictures === undefined ? {} : pictures); }
    catch (e) { return refusePictures((e as Error).message); }
    const { brief, rows } = prepared;
    const state: BriefState = previous ? previous.state : who.kind === "worker" ? "draft" : "open";
    // Only an open brief claims a ref. A draft keeps the ref in its text for a later forward, and holds no id.
    const ref = state === "open" ? brief.ref : null;
    const early = this.#filingRefusal(brief, state, ref, previous, who);
    if (early) return early;
    const result = this.#store.transaction(() => {
      if (rows.length) {
        const replacing = previous?.state === "draft" ? previous.id : null;
        const usage = this.#store.pictureSpace(state === "draft" ? who.name : null, replacing);
        const size = rows.reduce((total, row) => total + this.#store.seals.sealedSize(row.bytes.byteLength), 0);
        if (usage.drafts >= 5) return refusePictures("this lane has five drafts with pictures; forward one or remove its pictures and restate it");
        if (usage.bytes + size > 512 * 1024 * 1024) return refusePictures("picture storage is full; wait for space or file the decision without pictures");
      }
      if (dry) return { ok: "dry" as const, warnings };
      const taken = ref !== null && !previous ? this.#store.brief(ref) : null;
      if (taken && this.#holdsRef(taken)) return { ok: false as const, problem: "ref_taken" as const };
      const askerKind = previous?.askerKind ?? who.kind;
      const askerName = previous?.askerName ?? who.name;
      if (state === "open" && !previous && this.#store.openBriefCount(askerKind, askerName) >= MAX_OPEN) return { ok: false as const, problem: "too_many_open" as const };
      const n = ref === null && !previous ? this.#store.peekBriefNumber() : null;
      const id = previous?.id ?? ref ?? `d-${n}`;
      const version = previous ? previous.version + 1 : (taken?.version ?? 0) + 1;
      const earlier = previous ?? taken;
      const forwarded = this.#forwarded.get(id);
      const previousAt = forwarded && forwarded.version === earlier?.version ? forwarded.at : earlier?.filedAt;
      const lastAnswerAt = previous?.state === "open" ? this.#escalations.lastAnswerAt(id) : -Infinity;
      const filedAt = Math.max(now, (previousAt ?? -Infinity) + 1, lastAnswerAt + 1);
      const row: BriefRecord = {
        id, version, ref, askerKind, askerName, tokenId: who.token,
        filedByKind: previous?.filedByKind ?? who.kind, filedByName: previous?.filedByName ?? who.name,
        brief, state, filedAt, resolution: null, draftedBy: previous?.draftedBy ?? null, closedAt: null,
      };
      if (previous?.state === "draft") this.#store.removeDraftPictures(previous.id, previous.version);
      this.#store.insertBrief(row);
      this.#store.saveBriefPictures(id, version, rows);
      if (n !== null) this.#store.takeBriefNumber(n);
      this.#audit(previous ? "BriefRestated" : "BriefFiled", row, who, now, again);
      return { ok: "filed" as const, id, version, warnings };
    });
    if (result.ok === "filed") {
      this.#refresh();
      warnings.push(...this.#refWarnings(brief.ref, previous ? "restating" : "filing", state));
    }
    return result;
  }

  list(actor: BoardActor, o: { open: boolean; drafts: boolean }): { ok: true; requests: BriefSummary[] } | { ok: false; problem: "not_allowed" } {
    const who = filer(actor);
    if (!who) return { ok: false, problem: "not_allowed" };
    this.#refresh();
    const board = this.#escalations.board();
    const rows = this.#store.currentBriefs().filter(r => this.#listed(r, who, o.drafts));
    const requests = rows.filter(r => !o.open || r.state === "open").map(r => this.#summary(r, board));
    return { ok: true, requests };
  }

  picture(actor: BoardActor, id: string, position: number) {
    const shown = this.show(actor, id);
    if (!shown.ok) return null;
    return this.#store.briefPicture(id, shown.request.version, position);
  }

  show(actor: BoardActor, id: string): { ok: true; request: BriefDetail } | { ok: false; problem: "unknown" | "not_allowed" } {
    const who = filer(actor);
    if (!who) return { ok: false, problem: "not_allowed" };
    this.#refresh();
    const row = this.#store.brief(id);
    if (!row || !this.#canSee(row, who)) return { ok: false, problem: "unknown" };
    const removed = briefPictures(row.brief).length > 0 && !this.#store.hasBriefPictures(row.id, row.version);
    const board = this.#escalations.board();
    const summary = this.#summary(row, board);
    const visible = board.items.find(item => item.id === row.id)?.decision;
    const letter = !isTaskBrief(row.brief) ? row.brief.letter : undefined;
    const letterSummary = !isTaskBrief(row.brief) ? row.brief.letterSummary : undefined;
    const saved = letter || letterSummary ? this.#store.decision(row.id)
      : visible ?? (row.state === "settled" ? this.#store.decision(row.id) : null);
    const endpoint = saved?.endpointId ? this.#store.endpoint(saved.endpointId) : null;
    // Transcript choices have no authenticated endpoint. Legacy owner devices have no person id.
    const byOwner = saved?.via === "here" && endpoint !== null && (endpoint.personId ?? OWNER_ID) === OWNER_ID;
    const answer = saved?.briefVersion === row.version ? { ...saved.choice, version: row.version, byOwner,
        ...(letter && row.tokenId === who.token && this.#isLetterBridge(who) && saved.letterApproval ? { letterApproval: saved.letterApproval } : {}) }
      : summary.answer && { ...summary.answer, byOwner: false };
    return { ok: true, request: { ...summary, answer, brief: visibleBrief(row.brief),
      ...(letter ? { letter, answers: !isTaskBrief(row.brief) ? row.brief.answers ?? null : null } : {}),
      ...(letterSummary ? { letterSummary, answers: null } : {}),
      ...(letter || letterSummary ? { letterDelivery: this.#letterDelivery(row)! } : {}),
      ...(removed ? { picturesRemoved: true as const } : {}) } };
  }

  #isLetterBridge(who: Filer) {
    return who.kind === "manager" && this.#store.agentToken(who.token)?.scopes.includes("post-bridge") === true;
  }

  #letterDelivery(row: BriefRecord): LetterDelivery | undefined {
    if (!signedBrief(row.brief)) return undefined;
    if (row.letterDelivery) {
      const delivery = row.letterDelivery;
      const expiry = delivery.deliverable_until === undefined && delivery.state === "on_its_way"
        ? this.#store.decision(row.id)?.letterApproval?.expires_at : undefined;
      const until = expiry === undefined ? delivery.deliverable_until : expiry + LETTER_RECEIPT_GRACE_SECONDS;
      return { ...delivery, deliverable_until: letterCanStillArrive(until, this.#now()) ? until : null };
    }
    if (row.state === "expired") return { state: "not_sent", reason: "unanswered", accepted_at: null, deliverable_until: null };
    if (row.state === "withdrawn") return { state: "not_sent", reason: "declined", accepted_at: null, deliverable_until: null };
    return { state: "open", reason: null, accepted_at: null, deliverable_until: null };
  }

  reportLetter(actor: BoardActor, id: string, value: Record<string, unknown>) {
    const who = filer(actor);
    if (!who || !this.#isLetterBridge(who)) return { ok: false as const, problem: "not_allowed" };
    const result = this.#store.transaction(() => {
      const row = this.#store.brief(id);
      if (!row || !signedBrief(row.brief)) return { ok: false as const, problem: "unknown" };
      if (row.tokenId !== who.token) return { ok: false as const, problem: "not_allowed" };
      if (row.version !== value.version) return { ok: false as const, problem: "not_open" };
      const { state, reason, accepted_at } = value;
      const waiting = state === "on_its_way" && (reason === "stopped" || reason === "mailbox_unreachable" || reason === "mailbox_busy" || reason === "mailbox_receipt_pending");
      const failed = state === "not_sent" && (reason === "draft_changed" || reason === "signature_expired" ||
        reason === "wrong_owner" || reason === "approval_refused");
      const sent = state === "sent" && reason === null && typeof accepted_at === "number" &&
        Number.isSafeInteger(accepted_at) && accepted_at > 0;
      if ((!waiting && !failed && !sent) || (!sent && accepted_at !== null)) return { ok: false as const, problem: "bad_text" };
      const previous = this.#letterDelivery(row)!;
      const delivery = { state, reason, accepted_at, deliverable_until: sent ? null : previous.deliverable_until ?? null } as LetterDelivery;
      if (previous.state === "sent" || (previous.state === "not_sent" && !sent)) {
        return previous.state === state && previous.reason === reason && previous.accepted_at === accepted_at
          ? { ok: true as const } : { ok: false as const, problem: "not_open" };
      }
      if (sent) {
        const answer = this.#store.decision(row.id);
        if (!(answer?.letterApproval || answer?.letterApprovalRetired) || answer.briefVersion !== row.version) return { ok: false as const, problem: "not_open" };
      }
      if (waiting && previous.state !== "on_its_way") return { ok: false as const, problem: "not_open" };
      if (previous.state === "open" && (!failed || reason !== "draft_changed")) return { ok: false as const, problem: "not_open" };
      if (!waiting && !isTaskBrief(row.brief) && row.brief.letter) {
        this.#store.retireLetterContents(row, delivery);
      } else {
        this.#store.setLetterDelivery(row.id, row.version, delivery);
      }
      if (!waiting) this.#store.setBriefState(row.id, row.version, "settled", null, this.#now());
      return { ok: true as const };
    }, "immediate");
    if (result.ok) this.#refresh();
    return result;
  }

  withdraw(actor: BoardActor, id: string, why: string): BriefAction {
    return this.#close(actor, id, "withdrawn", why, "BriefWithdrawn", false);
  }
  settle(actor: BoardActor, id: string, note: string | null): BriefAction {
    const why = this.#why(note ?? "", true);
    if (typeof why !== "string") return { ok: false, problem: why.problem };
    return this.#close(actor, id, "settled", why || null, "BriefSettled", true);
  }
  decline(actor: BoardActor, id: string, why: string): BriefAction {
    const who = filer(actor);
    if (!who || who.kind !== "manager") return { ok: false, problem: "not_allowed" };
    const text = this.#why(why, false);
    if (typeof text !== "string") return { ok: false, problem: text.problem };
    const row = this.#store.brief(id);
    if (!row) return { ok: false, problem: "unknown" };
    if (row.state !== "draft") return { ok: false, problem: "not_open" };
    const now = this.#now();
    this.#store.setBriefState(id, row.version, "declined", text, now);
    this.#audit("BriefDeclined", row, who, now);
    return { ok: true, id, version: row.version, status: "declined" };
  }
  forward(actor: BoardActor, id: string, again: string | null = null): BriefAction {
    const who = filer(actor);
    if (!who || who.kind !== "manager") return { ok: false, problem: "not_allowed" };
    const row = this.#store.brief(id);
    if (!row) return { ok: false, problem: "unknown" };
    if (row.state !== "draft") return { ok: false, problem: "not_open" };
    const earlier = this.#earlierRefusal(row.brief, who, again);
    if (earlier) return earlier;
    const now = this.#now();
    if (row.brief.due <= now) return { ok: false, problem: "due_past" };
    const ref = row.brief.ref;
    if (ref !== null && !BRIEF_REF.test(ref)) return { ok: false, problem: "bad_ref" };
    if (ref !== null && !this.#hasLedger) return { ok: false, problem: "no_ledger" };
    if (ref !== null) {
      const taken = this.#store.brief(ref);
      if (taken && this.#holdsRef(taken)) return { ok: false, problem: "ref_taken" };
    }
    if (this.#store.openBriefCount("manager", this.#managerName) >= MAX_OPEN) return { ok: false, problem: "too_many_open" };
    const claimed = this.#store.transaction(() => {
      const opened = ref === null ? { id, version: row.version }
        : this.#store.claimForward(id, row.version, ref, this.#managerName, who.token, row.askerName);
      if (ref === null) this.#store.forwardBrief(id, row.version, this.#managerName, who.token, row.askerName);
      this.#audit("BriefForwarded", { ...row, ...opened }, who, now, again);
      return opened;
    });
    if (ref !== null) this.#forwarded.set(ref, { version: claimed.version, at: now });
    this.#refresh();
    return { ok: true, id: claimed.id, version: claimed.version, status: "open", warnings: this.#refWarnings(ref, "forwarding", "open") };
  }

  #close(actor: BoardActor, id: string, state: "withdrawn" | "settled", why: string | null, type: BriefAudit["type"], openOnly: boolean): BriefAction {
    const who = filer(actor);
    if (!who) return { ok: false, problem: "not_allowed" };
    if (state === "withdrawn") {
      const text = this.#why(why ?? "", false);
      if (typeof text !== "string") return { ok: false, problem: text.problem };
      why = text;
    }
    const row = this.#store.brief(id);
    if (!row || !this.#canSee(row, who)) return { ok: false, problem: "unknown" };
    if (!this.#isAsker(row, who)) return { ok: false, problem: "not_allowed" };
    if (signedBrief(row.brief)) {
      why = null;
      if (row.tokenId !== who.token) return { ok: false, problem: "not_allowed" };
      if (openOnly || this.#letterDelivery(row)?.state !== "open") return { ok: false, problem: "not_open" };
    }
    if (openOnly && row.state !== "open") return { ok: false, problem: "not_open" };
    if (!openOnly && row.state !== "open" && row.state !== "draft") return { ok: false, problem: "not_open" };
    const now = this.#now();
    this.#store.setBriefState(id, row.version, state, why, now);
    this.#audit(type, row, who, now);
    this.#refresh();
    return { ok: true, id, version: row.version, status: state };
  }

  #why(text: string, optional: boolean): string | { problem: "reason_needed" | "too_long" | "bad_text" } {
    const t = text.trim();
    if (!t) return optional ? "" : { problem: "reason_needed" };
    if (t.length > WHY_CAP) return { problem: "too_long" };
    if (hasControl(t)) return { problem: "bad_text" };
    return t;
  }

  #earlierRefusal<P>(brief: FiledBrief<P>, who: Filer, again: string | null): BriefRefusal | null {
    // The manager's list can close an ask between requests, including during a dry run.
    this.#refresh();
    const now = this.#now();
    const since = now - EARLIER_ANSWER_MS;
    const task = isTaskBrief(brief);
    const matches = this.#store.answeredBriefs(since).flatMap(({ row, decision }) => {
      if (!this.#canSee(row, who) || isTaskBrief(row.brief) !== task) return [];
      const at = decision?.at ?? (row.state === "settled" && row.resolution?.trim() ? row.closedAt : null);
      if (at === null || at < since || at > now) return [];
      const score = briefQuestionScore(brief, row.brief);
      return score >= SAME_QUESTION ? [{ row, decision, at, score }] : [];
    }).sort((a, b) => b.score - a.score || b.at - a.at || a.row.id.localeCompare(b.row.id)).slice(0, 3);

    if (!matches.length) {
      if (again === null) return null;
      log.info("brief refused (1): bad_again");
      return { ok: "refused", problems: [{
        level: "error", code: "bad_again", where: "again", text: "Use --again only when the hub names an earlier decision.",
      }] };
    }
    if (matches.some(({ row }) => row.id === again)) return null;
    log.info(`brief refused (${matches.length}): already_answered (${matches.map(({ row }) => row.id).join(", ")})`);
    const zone = hubTimeZone(this.#store).zone;
    const problems = matches.map(({ row, decision, at }): BriefProblem => {
      const { id, brief: earlier, resolution } = row;
      const { year, month, day } = zonedClock(at, zone);
      const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const choice = decision ? decidedChoice(decision.choice, isTaskBrief(earlier) ? [] : earlier.options) : null;
      const words = who.kind === "manager" ? `look for "${wordsLinePrefix(id)}" in your conversation` : "ask the manager what was said";
      const answer = choice === null ? "settled" : choice.kind === "option" ? `${choice.key}: ${choice.label}` : `answered in words, ${words}`;
      const withoutRef = brief.ref === id && this.#holdsRef(row) ? "without the ref and " : "";
      const advice = `If it is really open again, file it ${withoutRef}with --again ${id}`;
      const text = [id, date, earlier.headline, answer, resolution?.trim(), advice]
        .filter(Boolean).join(" · ").replace(/\s+/g, " ");
      return { level: "error", code: "already_answered", where: "headline", text };
    });
    return { ok: "refused", problems };
  }

  // Open, settled and expired rows hold the ref. A draft never does, and neither does a withdrawn or declined row.
  #holdsRef(row: BriefRecord): boolean {
    return row.state !== "draft" && row.state !== "withdrawn" && row.state !== "declined";
  }

  // The checks filing and a dry run share. A dry run returns without creating a brief.
  #filingRefusal(brief: FiledBrief, state: BriefState, ref: string | null, previous: BriefRecord | null, who: Filer): FileResult | null {
    if (brief.ref !== null && !BRIEF_REF.test(brief.ref)) return { ok: false, problem: "bad_ref" };
    if (brief.ref !== null && !this.#hasLedger) return { ok: false, problem: "no_ledger" };
    if (previous && brief.ref !== previous.brief.ref) return { ok: false, problem: "bad_ref" };
    const taken = ref !== null && !previous ? this.#store.brief(ref) : null;
    if (taken && this.#holdsRef(taken)) return { ok: false, problem: "ref_taken" };
    const askerKind = previous?.askerKind ?? who.kind;
    const askerName = previous?.askerName ?? who.name;
    if (state === "open" && !previous && this.#store.openBriefCount(askerKind, askerName) >= MAX_OPEN) return { ok: false, problem: "too_many_open" };
    return null;
  }

  #isAsker(row: BriefRecord, who: Filer): boolean {
    return row.askerKind === who.kind && row.askerName === who.name;
  }
  #canSee(row: BriefRecord, who: Filer): boolean {
    if (signedBrief(row.brief)) return row.tokenId === who.token && this.#isLetterBridge(who);
    if (who.kind === "manager") return true;
    return row.filedByKind === "worker" && row.filedByName === who.name;
  }
  #listed(row: BriefRecord, who: Filer, drafts: boolean): boolean {
    if (signedBrief(row.brief)) return this.#canSee(row, who);
    if (who.kind === "worker") return row.filedByKind === "worker" && row.filedByName === who.name;
    if (row.state === "draft") return drafts;
    return row.askerKind === "manager" && row.askerName === who.name;
  }

  #summary(row: BriefRecord, board: ReturnType<EscalationService["board"]>): BriefSummary {
    const onBoard = board.items.find(i => i.id === row.id);
    let status: BriefSummary["status"] = row.state;
    if (row.state === "open" && onBoard && (onBoard.status === "settled" || onBoard.status === "expired")) status = onBoard.status;
    const decision = onBoard?.decision;
    const choice = decision && (decision.briefVersion === undefined
      ? briefAcceptsChoice(row.brief, decision.choice) : decision.briefVersion === row.version) ? decision.choice : null;
    const answer: BriefAnswer = choice === null ? null : choice.kind === "option" ? { kind: "option", key: choice.key, label: choice.label } : { kind: "words" };
    return {
      id: row.id, version: row.version, topic: row.brief.topic, headline: row.brief.headline, status,
      answer, draftedBy: row.draftedBy, asker: { kind: row.askerKind, name: row.askerName }, resolution: row.resolution,
    };
  }

  #audit(type: BriefAudit["type"], row: BriefRecord, who: Filer, at: number, again: string | null = null) {
    const event: BriefAudit = { type, id: row.id, version: row.version, asker: { kind: who.kind, name: who.name }, token: who.token, at,
      ...(again === null ? {} : { again }) };
    this.#store.record([event]);
  }

  #refWarnings(ref: string | null, action: "filing" | "forwarding" | "restating", state: BriefState): Warning[] {
    if (ref === null || !this.#escalations.missingFromList(ref)) return [];
    const draft = state === "draft";
    const timing = draft
      ? "The draft can wait for the manager to forward it. The request closes ten minutes after forwarding"
      : `The request closes ten minutes after ${action}`;
    const advice = `To ask without a reference, withdraw the ${draft ? "draft" : "request"} and file it again without the ref line.`;
    return [{
      level: "warning", code: "ref_missing", where: "ref",
      text: `${ref} is missing from the manager's list. ${timing} unless the manager adds the item. ${advice}`,
    }];
  }

  // The board after this poll. A ref the list has actually closed is closed on the row too (E10), so it stops counting
  // as open. A "missing" item the grace window has temporarily called settled is not a decision and is not stored.
  #refresh() {
    this.#escalations.poll();
    for (const item of this.#escalations.board().items) {
      const row = this.#store.brief(item.id);
      if (!row || row.state !== "open") continue;
      const settled = item.source === "settled";
      const expired = item.status === "expired" && item.source !== "missing";
      if (!settled && !expired) continue;
      this.#store.setBriefState(row.id, row.version, settled ? "settled" : "expired", item.resolution, item.settledAt ?? this.#now());
    }
  }
}
