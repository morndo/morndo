import type { SeenByFace } from "@morndo/cockpit-api";
import { OWNER_ID, rightFor, type Person, type RightsReader, type RosterEntry, type Task } from "@morndo/domain";
import type { CockpitPrefs } from "../cockpit-prefs.ts";
import type { CockpitRights } from "../cockpit-rights.ts";
import { laneHistoryId, type LaneIdentity } from "../lane-records.ts";
import { renderTopicRefs, type WorkModel } from "../work-model.ts";
import type { SessionLaneListing } from "../ports.ts";
import { owner } from "./actors.ts";
import type { BriefFacts } from "./brief.ts";
import { cockpitLaneId } from "./common.ts";
import { laneLead } from "./lane.ts";
import { managerView, topicLane } from "./manager.ts";
import { sidebarView } from "./sidebar.ts";
import { topicGroup, topicHistory, topicView } from "./topic.ts";
import { modules } from "./workspace.ts";

export function workViews(input: {
  work: WorkModel;
  prefs: CockpitPrefs;
  rights: CockpitRights;
  /** A person by id, for the name of a lane's lead and the faces on a topic. */
  people: (id: string) => Person | null;
  roster: () => readonly RosterEntry[];
  question?: (id: string) => string | undefined;
  sessionOf: (id: string) => SessionLaneListing | null;
  laneOf: (id: string) => LaneIdentity | null;
  conflicted: (id: string) => boolean;
  tasks: () => Task[];
  managerWindow: string;
  ownerName: string;
}) {
  const { work, prefs, rights, people, sessionOf, conflicted, managerWindow, ownerName } = input;
  const roster = () => input.roster().filter(lane => !work.lanes.closed(cockpitLaneId(lane.id)));
  const placeable = (lane: LaneIdentity) => lane.name !== managerWindow && !conflicted(lane.id);
  const historyIds = (lanes: readonly RosterEntry[]) =>
    new Map(lanes.filter(placeable).map(lane => [laneHistoryId(lane), cockpitLaneId(lane.id)]));
  const historyLaneId = (id: string, liveIds: ReadonlyMap<string, string>) =>
    liveIds.get(id) ?? work.lanes.byHistoryId(id)?.cockpit_id ?? id;
  const historyWords = (reader: RightsReader, person: string) => (text: string) => renderTopicRefs(text, id => {
    const topic = work.topic(id);
    return topic && rightFor(reader, rights.role(person, id), "topic") !== "notFound" ? topic.name : null;
  });
  const recordOf = (lane: LaneIdentity) => placeable(lane) ? work.lanes.get(lane) : null;
  const toLane = (lane: RosterEntry, record = recordOf(lane), viewer: string = OWNER_ID) => {
    const session = sessionOf(lane.id);
    const view = topicLane(lane, session, ownerName, viewer === OWNER_ID);
    if (record?.lead_kind && record.lead_id) {
      view.leadName = laneLead(session, ownerName, { kind: record.lead_kind, id: record.lead_id }, people, viewer).shortName;
    }
    return view;
  };
  const history = (topic: string, person: string, options: { limit?: number; cursor?: string | null; laneId?: string | null } = {}) => {
    const reader = rights.reader(person);
    const verdict = reader ? rightFor(reader, rights.role(person, topic), "topic.history") : "notFound";
    if (verdict === "notFound") return { ok: false as const, status: 404, code: "notFound" as const, detail: "No topic with that id." };
    if (verdict !== "full") return { ok: false as const, status: 403, code: "forbidden" as const, detail: "The topic's history is outside this reader's access." };
    const { laneId, ...query } = options;
    let historyId: string | null = null;
    if (laneId != null) {
      const current = input.laneOf(laneId);
      const record = current ? recordOf(current) : work.lanes.byCockpitId(laneId, topic);
      if (record?.topic !== topic) return { ok: false as const, status: 404, code: "notFound" as const, detail: "No lane with that id in this topic." };
      historyId = record.history_id ?? (current ? laneHistoryId(current) : null);
    }
    const result = work.history({ ...query, topic, viewer: { id: person, access: person === OWNER_ID ? "owner" : "all" }, laneId: historyId });
    if (!result.ok) return result;
    const liveIds = historyIds(input.roster());
    if (laneId != null && historyId !== null) liveIds.set(historyId, laneId);
    // A line that names another topic names it to a reader of that topic only.
    return { ok: true as const, page: topicHistory(result.page, id => historyLaneId(id, liveIds), historyWords(reader!, person)) };
  };
  const topic = (id: string, person: string) => {
    const found = work.topic(id);
    const reader = rights.reader(person);
    if (!found || !reader) return null;
    const role = rights.role(person, id);
    const verdict = rightFor(reader, role, "topic");
    if (verdict === "notFound") return null;
    // The topic's health is the real lanes' (a view reader's page cuts them after it is worked out, topicView).
    const lanes = roster().flatMap(lane => {
      const record = recordOf(lane);
      return record?.topic === id ? [toLane(lane, record, person)] : [];
    });
    const result = verdict === "full" ? history(id, person) : null;
    const faces: SeenByFace[] = rights.grants.holders(id).flatMap(holder => {
      const held = people(holder.person);
      if (!held || holder.access === "none") return [];
      const pending = holder.state === "invited";
      return [{ pending, id: held.id, name: held.name, avatar: null, access: !pending && holder.access === "all" ? "work" as const : "view" as const }];
    });
    return topicView(found, lanes, result?.ok ? result.page : null, verdict === "full" && lanes.length ? input.tasks() : [], {
      role: role === "owner" ? "owner" : role === "all" ? "all" : "view", sharedBy: reader.kind === "owner" ? null : owner(ownerName, false), faces,
    });
  };
  return {
    placeable,
    // The reader's own sidebar: their module, the topics they can read in it (the lanes of the ones they hold all of), and the pins
    // they chose in it. The Manager's lanes and the Manager are the owner's.
    sidebar: (person: string) => {
      const module = prefs.moduleOf(person);
      const reader = rights.reader(person);
      const lanes = roster();
      const placed = lanes.map(lane => ({ lane, record: recordOf(lane) }));
      const groups = work.list(module).flatMap(topic => {
        const verdict = reader ? rightFor(reader, rights.role(person, topic.id), "sidebar.topic") : "hidden";
        if (verdict === "hidden") return [];
        return [topicGroup(topic, placed.filter(row => row.record?.topic === topic.id).map(row => toLane(row.lane, row.record, person)), verdict === "listed")];
      });
      const manager = reader?.kind === "owner";
      const unplaced = manager ? placed.filter(row => (row.record?.module ?? "dev") === module && row.record?.topic == null).map(row => row.lane) : [];
      return sidebarView(manager ? lanes : [], managerWindow, sessionOf, {
        kindWord: modules[module].kindWord, groups, unplaced, pins: prefs.pins(person, module), pinnable: prefs.pinnable(person, module),
      }, input.question);
    },
    history,
    topic,
    // The topics, lanes and history lines the reader may see. Visibility is `topic`'s, the topic page's own rule.
    briefFacts: (person: string, overnightSinceAt: number, allEvents = false): BriefFacts => {
      const live = roster();
      const byLane = new Map(live.map(lane => [cockpitLaneId(lane.id), lane]));
      const liveIds = historyIds(live);
      const reader = rights.reader(person);
      const words = reader ? historyWords(reader, person) : null;
      const topics = work.list().flatMap(row => {
        const view = topic(row.id, person);
        if (!view) return [];
        const latest = view.history?.days.flatMap(day => day.entries).find(entry => entry.kind === "event");
        const lines = view.history && words ? work.overnightLaneLines(row.id, overnightSinceAt, allEvents).map(line => ({
          ...line, text: words(line.text), laneId: historyLaneId(line.laneId, liveIds),
        })) : [];
        const lanes = view.lanes.flatMap(lane => {
          const listed = byLane.get(lane.id);
          if (!listed) return [];
          const session = sessionOf(listed.id)?.state ?? null;
          const stateMark = session === "exited" || session === "failed" ? work.lanes.sessionStateMark(lane.id, session) : null;
          return [{
            id: lane.id, title: lane.title, state: lane.state, session, stateMark, changedAt: listed.changedAt,
          }];
        });
        let activityAt = latest ? Date.parse(latest.at) : 0;
        for (const lane of lanes) if (lane.changedAt > activityAt) activityAt = lane.changedAt;
        return [{
          id: view.id, name: view.name, state: view.health?.state ?? "idle", verdict: view.health?.word ?? "Idle", activityAt,
          lanesVisible: view.viewer.role !== "view", lanes, lines,
        }];
      });
      const visible = new Set(topics.map(item => item.id));
      return {
        overnightSinceAt,
        topics,
        laneTopic: laneId => {
          const id = work.lanes.closed(laneId)?.topic ?? work.lanes.topicOfCockpitId(laneId);
          if (!id || !visible.has(id)) return null;
          const named = work.topic(id);
          return named ? { id: named.id, name: named.name } : null;
        },
      };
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
