import type { LaneSession, LaneView } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "../ports.ts";
import { leadOf, managerActor, owner } from "./actors.ts";
import { cockpitLaneId, laneState, stamp, stateWord } from "./common.ts";

function laneSession(session: SessionLaneListing): LaneSession {
  return { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state };
}

// A tmux lane has no session record, so session is null. A session lane that needs you waits for the principal.
export function laneView(
  lane: RosterEntry, ownerName: string, session: SessionLaneListing | null = null,
  placement: { topicId: string | null; manager: boolean } = { topicId: null, manager: false },
): LaneView {
  const lead = placement.manager ? managerActor() : leadOf(session, ownerName);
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
    waitsFor: session !== null && lane.needsYou ? owner(ownerName) : null,
    handover: null,
    reminder: null,
    after: null,
    afterNext: null,
    afterNextAt: null,
    next: null,
    nextAt: null,
    closedAt: null,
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
    asked: "",
    doneNote: "",
    status: "",
    chain: false,
    fresh: false,
    standing: { headline: "", detail: "" },
    askedMeta: { source: "", note: null },
    openedAt: stamp(lane.changedAt),
  };
}
