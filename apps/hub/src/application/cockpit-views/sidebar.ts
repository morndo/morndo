import type { SidebarView } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "../ports.ts";
import { PIN_LIMIT } from "../cockpit-prefs.ts";
import { cockpitLaneId, laneState, stateWord } from "./common.ts";

// The manager has its own row. Its tmux window is not another lane under that row.
export function sidebarView(
  lanes: readonly RosterEntry[], managerWindow = "manager", sessionOf: (id: string) => SessionLaneListing | null = () => null,
  work?: { kindWord: string; groups: SidebarView["groups"]; unplaced: readonly RosterEntry[]; pins: SidebarView["pins"]; pinnable: SidebarView["pinnable"] },
): SidebarView {
  // The Manager is the one lane named so. Two claimants (a conflict) say nothing: which one is the Manager can't be told.
  const named = lanes.filter(lane => lane.name === managerWindow);
  const only = named.length === 1 ? named[0] : undefined;
  const manager = only === undefined ? {} : { manager: { laneId: cockpitLaneId(only.id), kind: sessionOf(only.id) === null ? "window" as const : "session" as const } };
  return {
    kindWord: work?.kindWord ?? "Project",
    pinLimit: PIN_LIMIT,
    groups: work?.groups ?? [],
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
    })),
  };
}
