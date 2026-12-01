import type { Health, HistoryPage, SidebarGroup, TopicLane, TopicView } from "@morndo/cockpit-api";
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

export function topicGroup(topic: Topic, lanes: TopicLane[]): SidebarGroup {
  return {
    id: topic.id, name: topic.name, kind: topic.kind, icon: topic.icon, open: topic.open,
    lanes: lanes.map(({ id, title, leadName, state, stateWord }) => ({ id, title, leadName, state, stateWord, fresh: false })),
    stateWord: health(topic, lanes).word,
    mark: null,
  };
}

export function topicView(topic: Topic, lanes: TopicLane[], history: HistoryPage | null, tasks: readonly Task[]): TopicView {
  return {
    id: topic.id, name: topic.name, kind: topic.kind, icon: topic.icon, crumb: modules[topic.module].kindWord,
    open: topic.open, intro: topic.intro, health: health(topic, lanes), lanes, history,
    viewer: { role: "owner", stages: [], sharedBy: null },
    seenBy: [], stages: [], goal: null, noGoal: null, plan: null, facts: [], meta: null, when: null, stuck: null,
    spend: null, status: null, jobs: [], crew: [], chatSub: "", focusLaneId: null,
    tasks: lanes.flatMap(lane => {
      const task = tasks.find(candidate => candidate.assignee === lane.title);
      return task ? [{ laneId: lane.id, task: task.title, lane: lane.title, state: lane.state,
        stateWord: lane.stateWord, next: lane.next, nextAt: lane.nextAt, reason: null }] : [];
    }),
  };
}

/** History is stored under the stable lane identity. A reader follows the id the cockpit lists now. */
export function topicHistory(page: HistoryPage, laneId: (recordId: string) => string): HistoryPage {
  return {
    ...page,
    days: page.days.map(day => ({
      ...day,
      entries: day.entries.map(row => row.kind === "event" && row.laneId !== null ? { ...row, laneId: laneId(row.laneId) } : row),
    })),
  };
}
