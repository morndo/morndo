// Whether the hub keeps showing session lanes on this node. They stay while the daemon restarts or is stuck.
// They go when the daemon is not installed, or the node has not reported one.
export function offersStructuredLanes(health: { sessiond?: { state: string } } | null | undefined): boolean {
  const state = health?.sessiond?.state;
  return state === "up" || state === "down" || state === "stuck";
}
