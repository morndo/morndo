import { createHash } from "node:crypto";
import type { BriefTopic, BriefView, Burn, LaneState, OvernightAction } from "@morndo/cockpit-api";
import type { EscalationView } from "../escalation-service.ts";
import type { LaneStateMark } from "../lane-records.ts";
import type { SessionLaneListing } from "../ports.ts";
import { cockpitLaneId, stamp } from "./common.ts";
import { briefDecisions } from "./decisions.ts";

export function lede(openAsks: number): string {
  if (!Number.isInteger(openAsks) || openAsks <= 0) return "Nothing waits for you.";
  if (openAsks === 1) return "1 question waits for you.";
  return `${openAsks} questions wait for you.`;
}

const NO_ARTWORK = { src: "", glass: "", position: "", index: 0, total: 0, title: "", manner: "", alt: "", credit: "" };
const NO_SPEND = { amountMinor: 0, currency: "EUR" };
// A lane burns once an open ask has been waiting for more than half an hour.
const WAIT_MS = 30 * 60_000;
const OVERNIGHT_CAP = 20;
const ASKED_MAX = 140;
const EVENING_HOUR = 18;
const RANK = { bad: 0, warn: 1, ok: 2, idle: 3 } as const;

export type BriefLaneFact = {
  id: string;
  title: string;
  /** The lane state the topic page already shows. */
  state: LaneState;
  session: SessionLaneListing["state"] | null;
  stateMark: LaneStateMark | null;
  /** When the roster last recorded this lane. */
  changedAt: number;
};

export type BriefLineFact = {
  id: string;
  at: number;
  text: string;
  laneId: string | null;
};

export type BriefTopicFact = {
  id: string;
  name: string;
  state: "ok" | "warn" | "bad" | "idle";
  /** The health word the topic page and sidebar show. */
  verdict: string;
  /** The newest history line or lane change, for ordering topics that share a state. */
  activityAt: number;
  /** Whether this reader may see the topic's lanes; its health still comes from them. */
  lanesVisible: boolean;
  lanes: BriefLaneFact[];
  lines: BriefLineFact[];
};

/** What the brief can say about the office. `laneTopic` resolves a lane the reader may see, including one that has closed. */
export type BriefFacts = {
  overnightSinceAt: number;
  topics: BriefTopicFact[];
  laneTopic: (laneId: string) => { id: string; name: string } | null;
};

// The hub has no brief clock and no catalogue. `at` and `nextBriefAt` are this moment. With an office, the lists are
// what the hub already records, and `overnightSinceAt` is the office's most recent 18:00, worked out on each read.
export function briefView(asks: readonly EscalationView[], now: number, office?: BriefFacts): BriefView {
  const at = stamp(now);
  const decisions = briefDecisions(asks);
  const cut = office?.overnightSinceAt ?? now;
  return {
    lede: lede(decisions.length),
    decisions,
    openCount: decisions.length,
    minutes: decisions.reduce((sum, decision) => sum + decision.minutes, 0),
    topics: office ? topicsOf(office.topics) : [],
    overnight: office ? overnightOf(office, asks, cut) : [],
    burns: office ? burnsOf(office.topics, asks, now) : [],
    settledBurns: [],
    sharedTopics: [],
    spend: null,
    edition: null,
    inWorks: null,
    burnsSub: null,
    drafts: { count: 0, text: "", detail: "" },
    title: "",
    cadence: "",
    artwork: NO_ARTWORK,
    at,
    nextBriefAt: at,
    overnightSinceAt: office ? stamp(cut) : at,
  };
}

function topicsOf(topics: readonly BriefTopicFact[]): BriefTopic[] {
  return [...topics].sort(byTopic).map(topic => ({
    id: topic.id,
    name: topic.name,
    state: topic.state,
    verdict: topic.verdict,
    progress: topic.lanesVisible ? progressOf(topic.lanes) : "",
    spend: NO_SPEND,
  }));
}

function byTopic(a: BriefTopicFact, b: BriefTopicFact): number {
  const rank = RANK[a.state] - RANK[b.state];
  if (rank !== 0) return rank;
  if (a.activityAt !== b.activityAt) return b.activityAt - a.activityAt;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function progressOf(lanes: readonly BriefLaneFact[]): string {
  if (lanes.length === 0) return "No lanes";
  const working = lanes.filter(lane => lane.state === "ok").length;
  const word = lanes.length === 1 ? "lane" : "lanes";
  return `${lanes.length} ${word}, ${working} at work`;
}

function burnsOf(topics: readonly BriefTopicFact[], asks: readonly EscalationView[], now: number): Burn[] {
  const burns: Burn[] = [];
  for (const topic of topics) {
    for (const lane of topic.lanes) {
      const burn = burnOf(topic, lane, asks, now);
      if (burn) burns.push(burn);
    }
  }
  return burns;
}

function burnOf(topic: BriefTopicFact, lane: BriefLaneFact, asks: readonly EscalationView[], now: number): Burn | null {
  const base = {
    laneId: lane.id, topicId: topic.id, topicName: topic.name, title: lane.title,
    target: { kind: "lane" as const, id: lane.id }, blocks: null,
  };
  if (lane.session === "failed" || lane.session === "exited") {
    const mark = lane.stateMark;
    if (mark?.at == null || (lane.session === "exited" && mark.requestedExit)) return null;
    const detail = lane.session === "failed" ? "Failed" : exitProblem(mark);
    return detail === null ? null : { ...base, detail, dueAt: null, stuckAt: stamp(mark.at) };
  }
  const oldest = openAsks(asks, lane.id)[0];
  if (!oldest || now - oldest.askedAt <= WAIT_MS) return null;
  return {
    ...base,
    detail: `Waits for your answer: ${oldest.title}`,
    dueAt: oldest.deadline == null ? null : stamp(oldest.deadline),
    stuckAt: stamp(oldest.askedAt),
  };
}

function exitProblem(mark: LaneStateMark): string | null {
  if (mark.signal !== null) return `Ended by ${mark.signal}`;
  if (mark.code === null) return "Ended without an exit code";
  return mark.code === 0 ? null : `Ended with exit code ${mark.code}`;
}

function openAsks(asks: readonly EscalationView[], laneId: string): EscalationView[] {
  return asks.filter(ask => ask.status === "open" && laneOf(ask) === laneId).sort((a, b) => a.askedAt - b.askedAt);
}

function laneOf(ask: EscalationView): string | null {
  if (typeof ask.laneId === "string") return ask.laneId;
  return ask.asker.workerId ? cockpitLaneId(ask.asker.workerId) : null;
}

function overnightOf(office: BriefFacts, asks: readonly EscalationView[], cut: number): OvernightAction[] {
  const rows: { at: number; row: OvernightAction }[] = [];
  for (const topic of office.topics) {
    for (const line of topic.lines) {
      if (line.laneId === null || line.at < cut) continue;
      if (!line.text.startsWith("Filed ") && !line.text.startsWith("Closed ")) continue;
      rows.push({ at: line.at, row: overnightRow(line.id, line.at, line.text, line.laneId, topic.id, topic.name) });
    }
    for (const lane of topic.lanes) {
      if (lane.session !== "exited") continue;
      const mark = lane.stateMark;
      if (mark?.at == null || mark.at < cut || mark.requestedExit || exitProblem(mark) !== null) continue;
      rows.push({ at: mark.at, row: overnightRow(rowId("finished", lane.id, mark.at), mark.at, `Finished ${lane.title}.`, lane.id, topic.id, topic.name) });
    }
  }
  for (const ask of asks) {
    const at = ask.decision?.at;
    if (at == null || at < cut) continue;
    const laneId = laneOf(ask);
    const topic = laneId === null ? null : office.laneTopic(laneId);
    const label = ask.decision?.choice.kind === "option" ? ask.decision.choice.label : null;
    const text = label ? `Answered ${asked(ask)}: ${label}.` : `Answered ${asked(ask)}.`;
    rows.push({ at, row: overnightRow(rowId("answered", ask.id, at), at, text, laneId, topic?.id ?? null, topic?.name ?? "") });
  }
  rows.sort((a, b) => b.at - a.at);
  return rows.slice(0, OVERNIGHT_CAP).map(item => item.row);
}

/** The question as its card named it, on one line and cut to what a row shows. */
function asked(ask: EscalationView): string {
  const title = Array.from((ask.shortTitle ?? ask.title).replace(/\s+/g, " ").trim().replace(/\.$/, ""));
  if (title.length === 0) return "a question";
  return `“${title.length <= ASKED_MAX ? title.join("") : `${title.slice(0, ASKED_MAX - 1).join("").trimEnd()}…`}”`;
}

function overnightRow(
  id: string, at: number, text: string, laneId: string | null, topicId: string | null, topicName: string,
): OvernightAction {
  return {
    id: actionId(id), at: stamp(at), text, laneId, topicId, topicName,
    undoable: false, undone: false, outcome: null, rule: null, undoUntilAt: null, relatedLaneIds: [],
  };
}

function actionId(id: string): string {
  if (/^[a-z0-9][a-z0-9-]{0,199}$/.test(id)) return id;
  return `n-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

function rowId(kind: string, key: string, at: number): string {
  return `${kind}-${createHash("sha256").update(`${kind}\0${key}\0${at}`).digest("hex").slice(0, 32)}`;
}

/** The most recent 18:00 at or before `now` in `zone`. An unusable zone is UTC. A read only calculates it. */
export function eveningCut(now: number, zone: string): number {
  const timeZone = safeZone(zone);
  const today = zonedClock(now, timeZone);
  const atToday = utcAtLocal(today.year, today.month, today.day, EVENING_HOUR, timeZone);
  if (atToday <= now) return atToday;
  const yesterday = previousDate(today.year, today.month, today.day);
  return utcAtLocal(yesterday.year, yesterday.month, yesterday.day, EVENING_HOUR, timeZone);
}

function safeZone(zone: string): string {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

function zonedClock(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const bag = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const hour = Number(bag.hour);
  return {
    year: Number(bag.year), month: Number(bag.month), day: Number(bag.day),
    hour: hour === 24 ? 0 : hour, minute: Number(bag.minute), second: Number(bag.second),
  };
}

function previousDate(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day - 1));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function utcAtLocal(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const want = Date.UTC(year, month - 1, day, hour, 0, 0);
  let utc = want;
  for (let pass = 0; pass < 4; pass += 1) {
    const shown = zonedClock(utc, timeZone);
    const have = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second);
    if (have === want) return utc;
    utc += want - have;
  }
  return utc;
}
