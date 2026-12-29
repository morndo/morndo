import { createHash } from "node:crypto";
import type { BriefDecision, DecisionQueueView, DecisionState, DecisionView, Event } from "@morndo/cockpit-api";
import { briefPictures, briefSections, readableBlocks, TAKE_BACK_NOT_TOLD, type Ask } from "@morndo/domain";
import type { EscalationService, EscalationView } from "../escalation-service.ts";
import { cockpitLaneId, stamp } from "./common.ts";

function decisionBase(id: string): string {
  // Leave room for the version. Legacy menus and tool ids can contain underscores.
  return /^[a-z0-9][a-z0-9-]{0,159}$/.test(id) ? id : `ask-${createHash("sha256").update(id).digest("hex")}`;
}

function decisionIdOf(ask: EscalationView): string {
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
    .map(option => ({ key: option.key, label: option.label, recommended: option === recommended }));
}

function awaitsOwner(ask: EscalationView): boolean {
  return isDecisionAsk(ask) && ask.status === "open" && (ask.answerable === null || ask.answerable === "on_screen");
}

function orderedOpen(asks: readonly EscalationView[]): EscalationView[] {
  // EscalationService.board already orders open asks by urgency. Use the same
  // comparison across all cockpit asks, including ones whose need is time.
  return asks.filter(awaitsOwner).sort((a, b) => Number(b.blocking) - Number(a.blocking)
    || (a.deadline ?? Infinity) - (b.deadline ?? Infinity) || a.askedAt - b.askedAt);
}

function openCard(ask: EscalationView) {
  return {
    id: decisionIdOf(ask),
    title: ask.shortTitle ?? ask.title,
    topicName: ask.project ?? ask.asker.name,
    canDecide: ask.answerBy !== "screen",
    state: "open" as const,
    proposer: null,
  };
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

export function decisionsView(asks: readonly EscalationView[]): DecisionQueueView {
  const items = orderedOpen(asks).map(ask => {
    const card = openCard(ask);
    return { ...card, target: { kind: "decision" as const, id: card.id }, goalChange: null };
  });
  return { items, open: items.length, total: items.length };
}

export function briefDecisions(asks: readonly EscalationView[]): BriefDecision[] {
  return orderedOpen(asks).map(ask => ({ ...openCard(ask), ...cardDetails(ask), doneNote: "", context: ask.summary ?? ask.context ?? "" }));
}

const dueWords = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

function decisionView(open: readonly EscalationView[], index: number, ask: EscalationView): DecisionView {
  const card = openCard(ask);
  const detail = cardDetails(ask);
  const context = ask.context ?? ask.summary;
  const details = ask.details?.trim();
  const body = ask.brief ? briefSections(ask.brief) : {
    context,
    sections: details && details !== context?.trim() ? [{ title: "Details", text: details }] : [],
  };
  const due = ask.deadline === null ? "No deadline" : `Due ${dueWords.format(ask.deadline)} UTC`;
  return {
    ...card, ...detail, shortTitle: card.title, state: decisionState(ask),
    canDecide: card.canDecide && ask.decision === null, doneNote: answerNote(ask),
    position: { index: index + 1, of: open.length, open: open.length },
    ...body, contextKind: ask.brief ? "markdown" : ask.contextKind,
    blocks: ask.brief ? readableBlocks(ask.brief) : [], cardContext: ask.summary ?? ask.context ?? "",
    contextLine: `${card.topicName} · ${due}`,
    // The cockpit shows no notice of its own: this one goes where the decision's bar is read.
    ifNoAnswer: ask.notice === TAKE_BACK_NOT_TOLD ? [ask.notice, ask.ifNoAnswer].filter(Boolean).join(" ") : ask.ifNoAnswer,
    approveLabel: recommendedOption(ask)?.label ?? "", options: choices(ask), canUndo: ask.canUndo === true,
    goalChange: null, release: null, changeRequest: null, provenance: null,
    numbers: [], proof: null, opportunity: null, risk: null, suggestion: null, guardrail: null, nextSteps: [],
  };
}

function decisionState(ask: EscalationView): DecisionState { return ask.decision ? "answered" : "open"; }

function answerNote(ask: EscalationView): string {
  const { decision } = ask;
  if (!decision) return "";
  const label = decision.choice.kind === "option" ? decision.choice.label : "Written answer";
  if (decision.delivery?.state === "queued") return `Queued: ${label}`;
  if (decision.delivery?.state === "uncertain") return `Delivery uncertain: ${label}`;
  return `Sent: ${label}`;
}

const ANSWER_VISIBLE_MS = 24 * 60 * 60 * 1000;
const isRecent = (ask: EscalationView, now: number): boolean =>
  ask.decision !== null && now - ask.decision.at < ANSWER_VISIBLE_MS;

export function watchDecisions(
  board: Pick<EscalationService, "board" | "subscribe">,
  now: () => number,
  publish: (events: Event[]) => void,
) {
  // Keep an answered version reachable if the source disappears or asks again.
  const answered = new Map<string, EscalationView>();
  const snapshot = (items: readonly EscalationView[]) => {
    const at = now();
    for (const [id, ask] of answered) if (!isRecent(ask, at)) answered.delete(id);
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
  let before = snapshot(board.board().items);
  const stop = board.subscribe(({ items }) => {
    const after = snapshot(items);
    const events: Event[] = [];
    for (const [id, ask] of after) {
      const previous = before.get(id);
      if (previous && decisionState(previous) === decisionState(ask) && answerNote(previous) === answerNote(ask) && previous.canUndo === ask.canUndo && previous.notice === ask.notice
        && previous.blocking === ask.blocking && previous.project === ask.project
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
    const open = orderedOpen(board.board().items);
    const index = open.findIndex(item => decisionIdOf(item) === id);
    const previous = answered.get(id);
    const source = open[index] ?? (previous && isRecent(previous, now()) ? previous : null);
    return source && { open, index, source };
  }
  return {
    stop,
    read: (id: string) => {
      const match = find(id);
      return match && decisionView(match.open, match.index, match.source);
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

export function openAskCount(asks: readonly EscalationView[]): number {
  return asks.filter(awaitsOwner).length;
}
