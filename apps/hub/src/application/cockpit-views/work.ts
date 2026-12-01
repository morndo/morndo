import type { RosterEntry, Task } from "@morndo/domain";
import type { CockpitPrefs } from "../cockpit-prefs.ts";
import type { WorkModel } from "../work-model.ts";
import type { SessionLaneListing } from "../ports.ts";
import { managerView, topicLane } from "./manager.ts";
import { sidebarView } from "./sidebar.ts";
import { topicGroup, topicView } from "./topic.ts";
import { modules } from "./workspace.ts";

export function workViews(input: {
  work: WorkModel;
  prefs: CockpitPrefs;
  roster: () => readonly RosterEntry[];
  sessionOf: (id: string) => SessionLaneListing | null;
  conflicted: (id: string) => boolean;
  tasks: () => Task[];
  managerWindow: string;
  ownerName: string;
}) {
  const { work, prefs, roster, sessionOf, conflicted, managerWindow, ownerName } = input;
  const toLane = (lane: RosterEntry) => topicLane(lane, sessionOf(lane.id), ownerName);
  const placement = (lane: RosterEntry) => lane.name === managerWindow || conflicted(lane.id) ? null : work.placement(lane);
  return {
    placement,
    // The reader's own sidebar: their module, and the pins they chose in it.
    sidebar: (person: string) => {
      const module = prefs.moduleOf(person);
      const lanes = roster();
      const placed = lanes.map(lane => ({ lane, topic: placement(lane) }));
      const groups = work.list(module).map(topic =>
        topicGroup(topic, placed.filter(row => row.topic === topic.id).map(row => toLane(row.lane))));
      const unplaced = module === "dev" ? placed.filter(row => row.topic === null).map(row => row.lane) : [];
      return sidebarView(lanes, managerWindow, sessionOf, {
        kindWord: modules[module].kindWord, groups, unplaced, pins: prefs.pins(person, module), pinnable: prefs.pinnable(person, module),
      });
    },
    topic: (id: string) => {
      const topic = work.topic(id);
      if (!topic) return null;
      const lanes = roster().filter(lane => placement(lane) === id).map(toLane);
      return topicView(topic, lanes, work.history(id), lanes.length ? input.tasks() : []);
    },
    manager: () => {
      return managerView(roster()
        .filter(lane => lane.name !== managerWindow && !lane.offline && (lane.state === "active" || lane.needsYou))
        .map(lane => {
          const id = placement(lane);
          const topic = id === null ? null : work.topic(id);
          return { ...toLane(lane), topicId: topic?.id ?? null, topicName: topic?.name ?? "", reason: null };
        }));
    },
  };
}
