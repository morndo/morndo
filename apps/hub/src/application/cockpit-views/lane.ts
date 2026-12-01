import type { LaneSession, LaneView } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { LaneLead, LaneRecords } from "../lane-records.ts";
import type { SessionLaneListing } from "../ports.ts";
import { leadForEngine, leadOf, managerActor, owner } from "./actors.ts";
import { cockpitLaneId, laneState, stamp, stateWord } from "./common.ts";

function laneSession(session: SessionLaneListing): LaneSession {
  return { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state };
}

export function laneLead(session: SessionLaneListing | null, ownerName: string, lead: LaneLead | null = null) {
  if (lead?.kind === "person") return owner(ownerName);
  if (lead?.id === "claude") return leadForEngine("claude", ownerName);
  return leadOf(session, ownerName);
}

// Agent-led sessions still need an owner's answer when they wait on a person.
export function laneView(
  lane: RosterEntry, ownerName: string, session: SessionLaneListing | null = null,
  placement: { topicId: string | null; manager: boolean; record?: ReturnType<LaneRecords["view"]> } = { topicId: null, manager: false },
): LaneView {
  const { record } = placement;
  const lead = placement.manager ? managerActor() : laneLead(session, ownerName, record?.lead);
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
    waitsFor: session !== null && (lane.needsYou || session.state === "waiting") ? (lead.kind === "person" ? lead : owner(ownerName)) : null,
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
    steps: [],
    checks: [],
    crew: [],
    made: [],
    thumbs: [],
    asked: record?.asked ?? "",
    doneNote: "",
    status: "",
    chain: false,
    fresh: false,
    standing: { headline: "", detail: "" },
    askedMeta: { source: record?.source === "cockpit" ? "Cockpit" : "", note: null },
    openedAt: stamp(record?.filedAt ?? lane.changedAt),
  };
}
