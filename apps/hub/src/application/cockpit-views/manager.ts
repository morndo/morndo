import type { ManagerView, TopicLane } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "../ports.ts";
import { leadOf } from "./actors.ts";
import { cockpitLaneId, laneState, stateWord } from "./common.ts";

export function topicLane(lane: RosterEntry, session: SessionLaneListing | null, ownerName: string, self = true): TopicLane {
  return {
    id: cockpitLaneId(lane.id), title: lane.name, leadName: leadOf(session, ownerName, self).shortName,
    state: laneState(lane), stateWord: stateWord(lane), next: "", nextAt: null,
  };
}

export function managerView(lanes: ManagerView["lanes"]): ManagerView {
  return { intro: "", summary: "", lanes, asks: [], since: [], schedules: [], sharedResources: [] };
}
