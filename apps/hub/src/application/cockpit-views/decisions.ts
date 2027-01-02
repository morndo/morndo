import { createHash } from "node:crypto";
import type { BriefDecision, DecisionQueueView, DecisionState, DecisionView, Event } from "@morndo/cockpit-api";
import { briefPictures, briefSections, letterNote, cardOf, isTaskBrief, quickDecisionLabel, readableBlocks, stripInlineMarkdown, TAKE_BACK_NOT_TOLD, type Ask } from "@morndo/domain";
import type { EscalationService, EscalationView } from "../escalation-service.ts";
import { cockpitLaneId, stamp } from "./common.ts";
import { laterOffers } from "@morndo/cockpit-api";
import { redactKeyMaterial } from "@morndo/protocol";
import { hubTimeZone } from "../time-zone.ts";
import type { DecisionLater } from "../decision-later.ts";

function decisionBase(id: string): string {
  // Leave room for the version. Legacy menus and tool ids can contain underscores.
  return /^[a-z0-9][a-z0-9-]{0,159}$/.test(id) ? id : `ask-${createHash("sha256").update(id).digest("hex")}`;
}

export function decisionIdOf(ask: { id: string; version: string }): string {
  return `${decisionBase(ask.id)}--${ask.version}`;
}

function isDecisionAsk(ask: EscalationView): boolean { return !ask.id.startsWith("signin-"); }

export function askForDecision(asks: readonly EscalationView[], decisionId: string) {
  const versioned = /^(.+)--(v[0-9a-f]+)$/.exec(decisionId);
  if (!versioned) return null;
  const seen = versioned[2]!;
  const ask = asks.find(item => isDecisionAsk(item) && decisionBase(item.id) === versioned[1]);
  return ask ? { ask, seen } : null;
}

export function recommendedOption(ask: Pick<Ask, "recommendation" | "options">) {
  return ask.options.find(option => option.key === ask.recommendation)
    ?? ask.options.find(option => option.label === ask.recommendation)
    ?? ask.options[0];
}

// Every option a tap can choose, the recommended one first (the one `decision.approve` sends).
function choices(ask: EscalationView): NonNullable<DecisionView["options"]> {
  const recommended = recommendedOption(ask);
  if (ask.answerBy !== "tap" || !recommended) return [];
  return [recommended, ...ask.options.filter(option => option !== recommended)]
    .map(option => {
      // Use the session option description budget. Redact before clipping so a
      // clipped secret cannot lose the shape that the view redactor recognizes.
      const line = option.detail?.replace(/[\s\p{Cc}]+/gu, " ").trim();
      const detail = line ? Array.from(redactKeyMaterial(line)).slice(0, 400).join("").trimEnd() : "";
      return { key: option.key, label: option.label, recommended: option === recommended, ...(detail ? { detail } : {}) };
    });
}

function awaitsOwner(ask: EscalationView): boolean {
  return isDecisionAsk(ask) && ask.status === "open" && (ask.answerable === null || ask.answerable === "on_screen");
}

export type LaterFor = (ask: EscalationView) => number | null;
const noLater: LaterFor = () => null;

function orderedOpen(asks: readonly EscalationView[], later: LaterFor): EscalationView[] {
  return asks.filter(awaitsOwner).sort((a, b) => {
    const aLater = later(a), bLater = later(b);
    const group = (ask: EscalationView, until: number | null) => until !== null ? 2 : ask.need === "time" ? 1 : 0;
    return group(a, aLater) - group(b, bLater)
      || (aLater ?? 0) - (bLater ?? 0)
      || Number(b.blocking) - Number(a.blocking)
      || (a.deadline ?? Infinity) - (b.deadline ?? Infinity)
      || a.askedAt - b.askedAt;
  });
}

function openCard(ask: EscalationView, until: number | null) {
  const hasOptions = ask.answerBy === "tap" && ask.options.length > 0;
  return {
    need: ask.need === "time" ? "task" as const : "decision" as const,
    laterUntil: until === null ? null : stamp(until),
    doneLabel: ask.need === "time" && ask.answerBy !== "screen" && !hasOptions ? (ask.doneLabel ?? "Done") : null,
    id: decisionIdOf(ask),
    title: ask.shortTitle ?? ask.title,
    topicName: ask.project ?? ask.asker.name,
    canDecide: ask.answerBy !== "screen",
    state: "open" as const,
    proposer: null,
  };
}

function inlineApprovalLabel(surface: "brief" | "decide", ask: EscalationView, card: ReturnType<typeof openCard>): string {
  const brief = ask.brief && !isTaskBrief(ask.brief) ? ask.brief : null;
  const { quickAnswers } = cardOf({ ...ask, brief });
  return quickDecisionLabel(surface, {
    need: card.need, doneLabel: card.doneLabel, rule: cardDetails(ask).rule,
    options: choices(ask), blocks: ask.brief ? readableBlocks(ask.brief) : [],
    approveLabel: quickAnswers.length ? recommendedOption(ask)?.label ?? "" : "",
    letter: brief?.letter, letterSummary: brief?.letterSummary, letterDelivery: ask.letterDelivery,
  });
}

function cardDetails(ask: EscalationView) {
  return {
    topicId: "owner-asks",
    laneId: ask.laneId ?? (ask.asker.workerId === null ? null : cockpitLaneId(ask.asker.workerId)),
    // The cockpit Timestamp is required. The epoch stands for an ask without a deadline.
    dueAt: stamp(ask.deadline ?? 0),
    minutes: ask.minutes ?? 0,
    whyYours: ask.answerBy === "screen" ? "Answer on the asker's screen." : "",
    rule: null,
  };
}

export function decisionsView(asks: readonly EscalationView[], later: LaterFor = noLater): DecisionQueueView {
  const open = orderedOpen(asks, later);
  const items = [...open, ...asks.filter(ask => ask.letterDelivery && ask.letterDelivery.state !== "open")].map(ask => {
    const card = openCard(ask, awaitsOwner(ask) ? later(ask) : null);
    return { ...card, state: decisionState(ask), canDecide: card.canDecide && awaitsOwner(ask),
      approveLabel: awaitsOwner(ask) ? inlineApprovalLabel("decide", ask, card) : "",
      ...(ask.letterDelivery ? { letterDelivery: ask.letterDelivery } : {}),
      dueAt: ask.deadline === null ? null : stamp(ask.deadline), minutes: ask.minutes, ifNoAnswer: ask.ifNoAnswer,
      target: { kind: "decision" as const, id: card.id }, goalChange: null };
  });
  return { items, open: items.filter(item => item.state === "open" && item.laterUntil === null).length, total: items.length };
}

export function briefDecisions(asks: readonly EscalationView[], later: LaterFor = noLater): BriefDecision[] {
  return orderedOpen(asks.filter(ask => later(ask) === null), noLater).map(ask => {
    const card = openCard(ask, null);
    return { ...card, ...cardDetails(ask), approveLabel: inlineApprovalLabel("brief", ask, card),
      doneNote: "", context: ask.summary ?? ask.context ?? "" };
  });
}

const numberText = (text: string) => stripInlineMarkdown(text).replaceAll("\\|", "|");

function decisionView(open: readonly EscalationView[], index: number, ask: EscalationView, now: number, later: LaterFor, zone: string): DecisionView {
  const card = openCard(ask, index >= 0 ? later(ask) : null);
  const detail = cardDetails(ask);
  const context = ask.context ?? ask.summary;
  const details = ask.details?.trim();
  const body = ask.brief ? briefSections(ask.brief) : {
    context,
    sections: details && details !== context?.trim() ? [{ title: "Details", text: details }] : [],
  };
  const due = ask.deadline === null ? "No deadline" : `Due ${new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: zone, timeZoneName: "short",
  }).format(ask.deadline)}`;
  const brief = ask.brief && !isTaskBrief(ask.brief) ? ask.brief : null;
  const numbers = brief?.numbers ?? [];
  const { quickAnswers } = cardOf({ ...ask, brief });
  return {
    ...card, ...detail, ...(index >= 0 ? laterOffers(ask, now, zone) : {}), shortTitle: card.title, state: decisionState(ask),
    canDecide: card.canDecide && awaitsOwner(ask), doneNote: answerNote(ask),
    ...(ask.letterDelivery ? {
      letterDelivery: ask.letterDelivery,
      answers: brief?.answers ?? null,
      ...(brief?.letter ? { letter: brief.letter } : {}),
      ...(brief?.letterSummary ? { letterSummary: brief.letterSummary } : {}),
    } : {}),
    position: { index: index + 1, of: open.length, open: open.length },
    ...body, contextKind: ask.brief ? "markdown" : ask.contextKind,
    blocks: ask.brief ? readableBlocks(ask.brief) : [], cardContext: ask.summary ?? ask.context ?? "",
    contextLine: `${card.topicName} · ${due}`,
    // The cockpit shows no notice of its own: this one goes where the decision's bar is read.
    ifNoAnswer: ask.notice === TAKE_BACK_NOT_TOLD ? [ask.notice, ask.ifNoAnswer].filter(Boolean).join(" ") : ask.ifNoAnswer,
    approveLabel: quickAnswers.length ? recommendedOption(ask)?.label ?? "" : "",
    options: choices(ask), canUndo: ask.canUndo === true,
    goalChange: null, release: null, changeRequest: null, provenance: null,
    numbers: numbers.map(({ label, value, checkedBy, where }) => ({
      label: numberText(label), value: numberText(value),
      sub: checkedBy === null ? "Not checked" : `Checked by ${numberText(checkedBy)}, ${numberText(where ?? "")}`,
      money: null,
    })),
    proof: null, opportunity: null, risk: null, suggestion: null, guardrail: null, nextSteps: [],
  };
}

function decisionState(ask: EscalationView): DecisionState {
  return ask.decision || ask.letterDelivery && ask.letterDelivery.state !== "open" ? "answered" : "open";
}

function answerNote(ask: EscalationView): string {
  if (ask.letterDelivery) return letterNote(ask.letterDelivery);
  const { decision } = ask;
  if (!decision) return "";
  const label = decision.choice.kind === "option" ? decision.choice.label : "Written answer";
  if (decision.delivery?.state === "queued") return `Queued: ${label}`;
  if (decision.delivery?.state === "uncertain") return `Delivery uncertain: ${label}`;
  return `Sent: ${label}`;
}

const ANSWER_VISIBLE_MS = 24 * 60 * 60 * 1000;
const isRecent = (ask: EscalationView, now: number): boolean =>
  ask.letterDelivery ? ask.letterDelivery.state !== "open"
    : ask.decision !== null && now - ask.decision.at < ANSWER_VISIBLE_MS;

export function watchDecisions(
  board: Pick<EscalationService, "board" | "subscribe">,
  now: () => number,
  publish: (events: Event[]) => void,
  later?: DecisionLater,
) {
  // Keep an answered version reachable if the source disappears or asks again.
  const answered = new Map<string, EscalationView>();
  const snapshot = (items: readonly EscalationView[]) => {
    const at = now();
    for (const [id, ask] of answered) if (ask.letterDelivery || !isRecent(ask, at)) answered.delete(id);
    const open = new Map<string, EscalationView>();
    for (const ask of items) {
      if (!isDecisionAsk(ask)) continue;
      const id = decisionIdOf(ask);
      if (isRecent(ask, at)) answered.set(id, ask);
      if (awaitsOwner(ask)) {
        answered.delete(id);
        open.set(id, ask);
      }
    }
    return new Map([...open, ...answered]);
  };
  const initial = board.board().items;
  let before = snapshot(initial);
  later?.reconcile(initial);
  const stop = board.subscribe(({ items }) => {
    later?.reconcile(items);
    const after = snapshot(items);
    const events: Event[] = [];
    for (const [id, ask] of after) {
      const previous = before.get(id);
      if (previous && decisionState(previous) === decisionState(ask) && answerNote(previous) === answerNote(ask) && previous.canUndo === ask.canUndo && previous.notice === ask.notice
        && previous.need === ask.need && previous.blocking === ask.blocking && previous.project === ask.project
        && previous.context === ask.context && previous.laneId === ask.laneId && previous.answerBy === ask.answerBy
        && previous.asker.name === ask.asker.name && previous.asker.workerId === ask.asker.workerId) continue;
      events.push({ type: "decision.changed", decisionId: id, state: decisionState(ask) });
    }
    for (const id of before.keys()) {
      if (!after.has(id)) events.push({ type: "decision.changed", decisionId: id, state: "expired" });
    }
    before = after;
    if (events.length > 0) publish([...events, { type: "brief.changed" }]);
  });
  // An answered decision may outlive its board entry. Both reads resolve the same exact version.
  function find(id: string) {
    const at = now();
    const until = later?.read() ?? noLater;
    const open = orderedOpen(board.board().items, until);
    const index = open.findIndex(item => decisionIdOf(item) === id);
    const previous = board.board().items.find(item => item.letterDelivery && decisionIdOf(item) === id) ?? answered.get(id);
    const source = open[index] ?? (previous && isRecent(previous, at) ? previous : null);
    return source && { open, index, source, at, later: until };
  }
  return {
    stop,
    read: (id: string) => {
      const match = find(id);
      return match && decisionView(match.open, match.index, match.source, match.at, match.later, later?.zone() ?? hubTimeZone().zone);
    },
    picture(id: string, picture: string) {
      const match = find(id);
      if (!match) return null;
      const { source } = match;
      if (!source.brief || !briefPictures(source.brief).some(p => p.id === picture)) return null;
      return { id: source.id, version: source.briefVersion };
    },
  };
}

export function openAskCount(asks: readonly EscalationView[], later: LaterFor = noLater): number {
  return asks.filter(ask => awaitsOwner(ask) && later(ask) === null).length;
}
