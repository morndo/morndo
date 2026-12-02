import type { Health, HistoryPage, SeenByFace, SidebarGroup, TopicLane, TopicView } from "@morndo/cockpit-api";
import type { Task } from "@morndo/domain";
import type { Topic } from "../../adapters/work-tables.ts";
import { modules } from "./workspace.ts";

function health(topic: Topic, lanes: readonly TopicLane[]): Health {
  if (lanes.some(lane => lane.state === "parked" || lane.state === "bad")) return { state: "bad", word: "Stuck" };
  if (topic.kind === "project") {
    if (lanes.some(lane => lane.state === "warn")) return { state: "warn", word: "Needs you" };
    if (lanes.some(lane => lane.state === "ok")) return { state: "ok", word: "Working" };
  } else if (lanes.length > 0) return { state: "ok", word: "On track" };
  return { state: "idle", word: "Idle" };
}

/** A topic in the sidebar. `listed`: the reader sees the topic and its state, and none of its lanes. */
export function topicGroup(topic: Topic, lanes: TopicLane[], listed = false): SidebarGroup {
  return {
    id: topic.id, name: topic.name, kind: topic.kind, icon: topic.icon, open: topic.open,
    lanes: listed ? [] : lanes.map(({ id, title, leadName, state, stateWord }) => ({ id, title, leadName, state, stateWord, fresh: false })),
    stateWord: health(topic, lanes).word,
    mark: null,
  };
}

/** What the reader is on the topic, who shared it with them, and who else has it (a face for each person who holds some of it). */
export type TopicViewer = { role: "owner" | "all" | "view"; sharedBy: TopicView["viewer"]["sharedBy"]; faces: SeenByFace[] };

/** The topic as its reader may see it: a reader with `view` gets its name, kind, icon, health, who they are on it and who else has it, with
 * no lanes, no tasks and no history (H22, the plan's table). */
export function topicView(topic: Topic, lanes: TopicLane[], history: HistoryPage | null, tasks: readonly Task[], viewer: TopicViewer): TopicView {
  const cut = viewer.role === "view";
  return {
    id: topic.id, name: topic.name, kind: topic.kind, icon: topic.icon, crumb: modules[topic.module].kindWord,
    open: topic.open, intro: cut ? "" : topic.intro, health: health(topic, lanes), lanes: cut ? [] : lanes, history: cut ? null : history,
    viewer: { role: viewer.role, stages: [], sharedBy: viewer.sharedBy },
    seenBy: viewer.faces, stages: [], goal: null, noGoal: null, plan: null, facts: [], meta: null, when: null, stuck: null,
    spend: null, status: null, jobs: [], crew: [], chatSub: "", focusLaneId: null,
    tasks: cut ? [] : lanes.flatMap(lane => {
      const task = tasks.find(candidate => candidate.assignee === lane.title);
      return task ? [{ laneId: lane.id, task: task.title, lane: lane.title, state: lane.state,
        stateWord: lane.stateWord, next: lane.next, nextAt: lane.nextAt, reason: null }] : [];
    }),
  };
}

/** History is stored under the stable lane identity. A reader follows the id the cockpit lists now. */
export function topicHistory(page: HistoryPage, laneId: (recordId: string) => string, words: (text: string) => string = text => text): HistoryPage {
  return {
    ...page,
    days: page.days.map(day => ({
      ...day,
      entries: day.entries.map(row => row.kind === "event" ? { ...row, text: words(row.text), laneId: row.laneId === null ? null : laneId(row.laneId) } : row),
    })),
  };
}
