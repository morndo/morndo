import { redactKeyMaterial } from "@morndo/protocol";
import type { SidebarView } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "../ports.ts";
import { PIN_LIMIT } from "../cockpit-prefs.ts";
import { cockpitLaneId, laneState, stamp, stateWord } from "./common.ts";

function activity(lane: RosterEntry, question?: (id: string) => string | undefined) {
  let words = lane.title;
  if (lane.needsYou) {
    // Only waitingOn uses identities. A title can start with the same text.
    words = lane.waitingOn;
    if (words?.startsWith("q:")) words = question?.(lane.id) ?? null;
    else if (words?.startsWith("menu:")) words = null;
  }
  const line = redactKeyMaterial(words ?? "").replace(/\s+/gu, " ").trim();
  return { changedAt: stamp(lane.changedAt), ...(line && { doing: Array.from(line).slice(0, 120).join("") }) };
}

// The manager has its own row. Its tmux window is not another lane under that row.
export function sidebarView(
  lanes: readonly RosterEntry[], managerWindow = "manager", sessionOf: (id: string) => SessionLaneListing | null = () => null,
  work?: { kindWord: string; groups: SidebarView["groups"]; unplaced: readonly RosterEntry[]; pins: SidebarView["pins"]; pinnable: SidebarView["pinnable"] },
  question?: (id: string) => string | undefined,
): SidebarView {
  // The Manager is the one lane named so. Two claimants (a conflict) say nothing: which one is the Manager can't be told.
  const named = lanes.filter(lane => lane.name === managerWindow);
  const only = named.length === 1 ? named[0] : undefined;
  const manager = only === undefined ? {} : { manager: { laneId: cockpitLaneId(only.id), kind: sessionOf(only.id) === null ? "window" as const : "session" as const } };
  // workViews supplies an empty owner roster for every other reader, even
  // when that reader can see the lanes of a shared project.
  const byId = new Map(lanes.map(lane => [cockpitLaneId(lane.id), lane]));
  const groups = (work?.groups ?? []).map(group => ({
    ...group,
    lanes: group.lanes.map(row => {
      const lane = byId.get(row.id);
      return lane ? { ...row, ...activity(lane, question) } : row;
    }),
  }));
  return {
    kindWord: work?.kindWord ?? "Project",
    pinLimit: PIN_LIMIT,
    groups,
    pins: work?.pins ?? [],
    pinnable: work?.pinnable ?? [],
    ...manager,
    managerLanes: (work?.unplaced ?? lanes).filter(lane => lane.name !== managerWindow).map(lane => ({
      id: cockpitLaneId(lane.id),
      title: lane.name,
      state: laneState(lane),
      stateWord: stateWord(lane),
      leadName: sessionOf(lane.id)?.engine === "claude" ? "Claude" : "You",
      fresh: false,
      ...activity(lane, question),
    })),
  };
}
