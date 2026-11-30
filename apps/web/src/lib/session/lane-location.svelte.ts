import { pushState, replaceState } from "$app/navigation";
import { page } from "$app/state";
import { getContext, onMount, setContext } from "svelte";

export type SessionLaneTarget = { laneId: string; actionId: string | null };

const LANE_LINK = Symbol("session lane navigation");
type OpenLane = (target: SessionLaneTarget) => void;

export const loadSessionLane = () => import("./SessionLane.svelte");

export function sessionLaneHref(laneId: string, actionId?: string | null): string {
  const query = new URLSearchParams({ lane: laneId });
  if (actionId) query.set("action", actionId);
  return `/?${query}`;
}

function readLocation(): SessionLaneTarget | null {
  if (typeof location === "undefined") return null;
  const query = new URLSearchParams(location.search);
  const laneId = query.get("lane");
  return laneId ? { laneId, actionId: query.get("action") } : null;
}

/** A structured lane has its own URL, with the roster or board still mounted underneath it. */
export class SessionLaneLocation {
  target = $state<SessionLaneTarget | null>(readLocation());

  constructor() {
    setContext<OpenLane>(LANE_LINK, ({ laneId, actionId }) => this.open(laneId, actionId));
    onMount(() => {
      const pop = () => { this.target = readLocation(); };
      addEventListener("popstate", pop);
      return () => removeEventListener("popstate", pop);
    });
  }

  open(laneId: string, actionId: string | null = null) {
    if (this.target?.laneId === laneId && this.target.actionId === actionId) return;
    pushState(sessionLaneHref(laneId, actionId), { openedSessionLane: true });
    this.target = { laneId, actionId };
  }

  leave() {
    if (!this.target) return;
    pushState("/", {});
    this.target = null;
  }

  back() {
    // SvelteKit exposes shallow state on page.state only after navigation. Its history entry also
    // carries the marker when the lane was reloaded (the phone recovers its chat state the same way).
    const entry = history.state as { "sveltekit:states"?: App.PageState } | null;
    if (page.state.openedSessionLane || entry?.["sveltekit:states"]?.openedSessionLane) history.back();
    else {
      replaceState("/", {});
      this.target = null;
    }
  }
}

/** The shell's opener, for a control that is not a link. Absent when the shell did not install one. */
export function useSessionLaneOpener(): OpenLane | undefined {
  return getContext<OpenLane | undefined>(LANE_LINK);
}

/** Board cards keep real links for new tabs. A normal click opens the lane over the current shell. */
export function useSessionLaneLink() {
  const open = getContext<OpenLane | undefined>(LANE_LINK);
  return (event: MouseEvent, laneId: string, actionId: string | null): boolean => {
    if (!open || event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    event.preventDefault();
    open({ laneId, actionId });
    return true;
  };
}
