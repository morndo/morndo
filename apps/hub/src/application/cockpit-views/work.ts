import type { RosterEntry, Task } from "@morndo/domain";
import type { CockpitPrefs } from "../cockpit-prefs.ts";
import { laneHistoryId, type LaneIdentity } from "../lane-records.ts";
import type { WorkModel } from "../work-model.ts";
import type { SessionLaneListing } from "../ports.ts";
import { cockpitLaneId } from "./common.ts";
import { laneLead } from "./lane.ts";
import { managerView, topicLane } from "./manager.ts";
import { sidebarView } from "./sidebar.ts";
import { topicGroup, topicHistory, topicView } from "./topic.ts";
import { modules } from "./workspace.ts";

export function workViews(input: {
  work: WorkModel;
  prefs: CockpitPrefs;
  roster: () => readonly RosterEntry[];
  sessionOf: (id: string) => SessionLaneListing | null;
  laneOf: (id: string) => LaneIdentity | null;
  conflicted: (id: string) => boolean;
  tasks: () => Task[];
  managerWindow: string;
  ownerName: string;
}) {
  const { work, prefs, roster, sessionOf, conflicted, managerWindow, ownerName } = input;
  const placeable = (lane: LaneIdentity) => lane.name !== managerWindow && !conflicted(lane.id);
  const recordOf = (lane: LaneIdentity) => placeable(lane) ? work.lanes.get(lane) : null;
  const toLane = (lane: RosterEntry, record = recordOf(lane)) => {
    const session = sessionOf(lane.id);
    const view = topicLane(lane, session, ownerName);
    if (record?.lead_kind && record.lead_id) {
      view.leadName = laneLead(session, ownerName, { kind: record.lead_kind, id: record.lead_id }).shortName;
    }
    return view;
  };
  const history = (topic: string, person: string, options: { limit?: number; cursor?: string | null; laneId?: string | null } = {}) => {
    const { laneId, ...query } = options;
    let historyId: string | null = null;
    if (laneId != null) {
      const current = input.laneOf(laneId);
      const record = current ? recordOf(current) : work.lanes.byCockpitId(laneId, topic);
      if (record?.topic !== topic) return { ok: false as const, status: 404, code: "notFound" as const, detail: "No lane with that id in this topic." };
      historyId = record.history_id ?? (current ? laneHistoryId(current) : null);
    }
    const result = work.history({ ...query, topic, viewer: { id: person, access: "owner" }, laneId: historyId });
    if (!result.ok) return result;
    const liveIds = new Map(roster().filter(placeable).map(lane => [laneHistoryId(lane), cockpitLaneId(lane.id)]));
    if (laneId != null && historyId !== null) liveIds.set(historyId, laneId);
    return { ok: true as const, page: topicHistory(result.page, id => liveIds.get(id) ?? work.lanes.byHistoryId(id)?.cockpit_id ?? id) };
  };
  return {
    placeable,
    // The reader's own sidebar: their module, and the pins they chose in it.
    sidebar: (person: string) => {
      const module = prefs.moduleOf(person);
      const lanes = roster();
      const placed = lanes.map(lane => ({ lane, record: recordOf(lane) }));
      const groups = work.list(module).map(topic =>
        topicGroup(topic, placed.filter(row => row.record?.topic === topic.id).map(row => toLane(row.lane, row.record))));
      const unplaced = placed.filter(row => (row.record?.module ?? "dev") === module && row.record?.topic == null).map(row => row.lane);
      return sidebarView(lanes, managerWindow, sessionOf, {
        kindWord: modules[module].kindWord, groups, unplaced, pins: prefs.pins(person, module), pinnable: prefs.pinnable(person, module),
      });
    },
    history,
    topic: (id: string, person: string) => {
      const topic = work.topic(id);
      if (!topic) return null;
      const lanes = roster().flatMap(lane => {
        const record = recordOf(lane);
        return record?.topic === id ? [toLane(lane, record)] : [];
      });
      const result = history(id, person);
      return topicView(topic, lanes, result.ok ? result.page : null, lanes.length ? input.tasks() : []);
    },
    manager: () => {
      return managerView(roster()
        .filter(lane => lane.name !== managerWindow && !lane.offline && (lane.state === "active" || lane.needsYou))
        .map(lane => {
          const record = recordOf(lane);
          const topic = record?.topic == null ? null : work.topic(record.topic);
          return { ...toLane(lane, record), topicId: topic?.id ?? null, topicName: topic?.name ?? "", reason: null };
        }));
    },
  };
}
