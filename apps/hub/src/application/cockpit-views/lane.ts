import type { LaneSession, LaneView, Step } from "@morndo/cockpit-api";
import { OWNER_ID, type Person, type RosterEntry } from "@morndo/domain";
import { classifyCheckResult, latestPaneChecks, type PaneRun } from "@morndo/protocol";
import type { LaneLead, LaneRecords } from "../lane-records.ts";
import type { SessionLaneListing } from "../ports.ts";
import { leadForEngine, leadOf, managerActor, memberActor, owner } from "./actors.ts";
import { cockpitLaneId, laneState, stamp, stateWord } from "./common.ts";

function laneSession(session: SessionLaneListing): LaneSession {
  return { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state };
}

/** Who leads a lane, as `viewer` reads it: their own person is "You", every other person is their name. */
export function laneLead(
  session: SessionLaneListing | null, ownerName: string, lead: LaneLead | null = null, people: (id: string) => Person | null = () => null,
  viewer: string = OWNER_ID,
) {
  const self = viewer === OWNER_ID;
  if (lead?.kind === "person") {
    const member = lead.id === OWNER_ID ? null : people(lead.id);
    return member && member.state !== "removed" ? memberActor(member, member.id === viewer) : owner(ownerName, self);
  }
  if (lead?.id === "claude") return leadForEngine("claude", ownerName, self);
  return leadOf(session, ownerName, self);
}

function checkResultLabel(result: string): string {
  const text = result.trim();
  const opening = /^[\s"'“‘([{<]+/u.exec(text)?.[0].length ?? 0;
  const end = text.slice(opening).search(/[;,(]|\.(?= )/u);
  const label = end < 0 ? text : text.slice(0, opening + end).trimEnd();
  const chars = Array.from(label);
  return chars.length <= 40 ? label : chars.slice(0, 39).join("") + "…";
}

function runSteps(run: PaneRun): Step[] {
  const kinds = { todo: "todo", running: "now", done: "ok", failed: "todo" } as const;
  const steps: Step[] = run.steps.map(step => ({
    kind: kinds[step.state],
    text: step.state === "failed" ? `${step.name}: failed${step.note ? `. ${step.note}` : ""}` : step.name,
    who: "",
    doneAt: null,
  }));
  const review = run.review;
  if (review) {
    const serious = review.p0 + review.p1;
    const findings = serious === 0 ? "nothing serious open" : `${serious} serious finding${serious === 1 ? "" : "s"} open`;
    const rounds = `${review.rounds} round${review.rounds === 1 ? "" : "s"}`;
    steps.push({ kind: serious === 0 ? "ok" : "todo", text: `Fresh review: ${rounds}, ${findings}`, who: "", doneAt: serious === 0 ? stamp(Date.parse(review.at)) : null });
  }
  for (const check of latestPaneChecks(run.checks)) {
    const outcome = classifyCheckResult(check.result);
    if (outcome === null) continue;
    const passed = outcome === "passed";
    steps.push({
      kind: passed ? "ok" : "todo", text: `${passed ? "Checked" : "Check failed"}: ${check.text}`,
      who: checkResultLabel(check.result), doneAt: passed ? stamp(Date.parse(check.at)) : null,
    });
  }
  return steps;
}

function followedBy(text: string, sentence: string): string {
  if (!sentence) return text;
  const first = text.trimEnd();
  if (!first) return sentence;
  return `${first}${/[.!?…]$/u.test(first) ? "" : "."} ${sentence}`;
}

function runWords(run: PaneRun | undefined): Pick<LaneView, "standing" | "doneNote"> {
  const finished = run?.finished;
  const steps = run?.steps ?? [];
  const running = steps.find(step => step.state === "running");
  let headline = finished ? "Finished" : running?.name ?? "";
  if (!finished && !running && steps.length > 0) {
    const done = steps.filter(step => step.state === "done").length;
    headline = `${done} of ${steps.length} step${steps.length === 1 ? "" : "s"} done`;
  }
  const note = finished ? "" : running?.note ?? "";
  const waiting = run?.waiting ?? 0;
  const questions = waiting > 0 ? `${waiting} question${waiting === 1 ? "" : "s"} open.` : "";
  const reviewed = finished && run?.review?.head === finished.head && /^[\da-f]{7,64}$/i.test(finished.head)
    ? `Reviewed at ${finished.head.slice(0, 7)}.` : "";
  return {
    standing: { headline, detail: followedBy(note, questions) },
    doneNote: finished ? followedBy("Done.", followedBy(finished.text, reviewed)) : "",
  };
}

// Agent-led sessions still need an owner's answer when they wait on a person.
export function laneView(
  lane: RosterEntry, ownerName: string, session: SessionLaneListing | null = null,
  placement: { topicId: string | null; manager: boolean; run?: PaneRun; record?: ReturnType<LaneRecords["view"]>; people?: (id: string) => Person | null; viewer?: string } = { topicId: null, manager: false },
): LaneView {
  const { record } = placement;
  const run = session === null ? placement.run : undefined;
  const lead = placement.manager ? managerActor() : laneLead(session, ownerName, record?.lead, placement.people, placement.viewer);
  return {
    id: cockpitLaneId(lane.id),
    title: lane.name,
    state: laneState(lane),
    stateWord: stateWord(lane),
    lead,
    leadName: lead.shortName,
    session: session === null ? null : laneSession(session),
    topicId: placement.topicId,
    decisionId: null,
    model: null,
    groupId: null,
    scheduleId: null,
    attachment: null,
    tries: null,
    waitsFor: session !== null && (lane.needsYou || session.state === "waiting")
      ? (lead.kind === "person" ? lead : owner(ownerName, (placement.viewer ?? OWNER_ID) === OWNER_ID)) : null,
    handover: null,
    reminder: null,
    after: null,
    afterNext: null,
    afterNextAt: null,
    next: null,
    nextAt: null,
    closedAt: record?.closedAt == null ? null : stamp(record.closedAt),
    approveLabel: null,
    ask: null,
    delay: null,
    recommendation: null,
    short: null,
    shortAfter: null,
    yours: null,
    waitsOnResource: null,
    acts: [],
    steps: run ? runSteps(run) : [],
    checks: [],
    crew: [],
    made: [],
    thumbs: [],
    asked: record?.asked ?? "",
    ...runWords(run),
    status: "",
    chain: false,
    fresh: false,
    askedMeta: { source: record?.source === "cockpit" ? "Cockpit" : "", note: null },
    openedAt: stamp(record?.filedAt ?? lane.changedAt),
  };
}
