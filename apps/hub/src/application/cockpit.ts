// Keep the cockpit view entry point for the hub's existing callers.
export { OWNER_ID, leadForEngine, owner } from "./cockpit-views/actors.ts";
export { briefView, lede } from "./cockpit-views/brief.ts";
export { cockpitLaneId, laneState, officeNameOf, principalName, stateWord, timeZoneOf } from "./cockpit-views/common.ts";
export { laneView } from "./cockpit-views/lane.ts";
export { decisionsView } from "./cockpit-views/decisions.ts";
export { modelsView, skillsView } from "./cockpit-views/lists.ts";
export { cockpitErrorCode, cockpitProblem } from "./cockpit-views/problem.ts";
export { sidebarView } from "./cockpit-views/sidebar.ts";
export { COCKPIT_CONTRACT_VERSION, workspaceView } from "./cockpit-views/workspace.ts";
