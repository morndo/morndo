// Worker IDs across a fleet (docs/design/fleet-core/README.md §4, ADR-0012 decision 6): `<node>.<server>.<pane>`.
// - `node` names the machine;
// - `server` is the first 8 hex digits of the UUID its agent stamps on its tmux server (`@morndo-server`), so a
//   restarted server, which hands out `%0` and `%1` again, gives new IDs and an old one never reaches a reused pane;
// - `pane` is the number of tmux's own pane ID (`%N`), without leading zeros, so one pane has exactly one worker ID.
// URL-safe, and opaque to the app. The legacy single-host hub keeps tmux's `%N` (LEGACY_PANE_ID).
export const NODE_NAME = /^[a-z0-9-]{1,32}$/;
// Names no node may take (review of #113): "control-plane" names the control plane's own machine in the updates
// design — the fleet's Rollout records and attempt ids, the hub's Updates screen — so a node under it would be
// indistinguishable from the machine that runs the fleet. NODE_NAME stays the wire's shape: a command may name it.
export const RESERVED_NODE_NAMES: readonly string[] = ["control-plane"];
// A name a node may join under: NODE_NAME's shape, and not reserved.
export const isNodeName = (name: string): boolean => NODE_NAME.test(name) && !RESERVED_NODE_NAMES.includes(name);
export const WORKER_ID = /^([a-z0-9-]{1,32})\.([0-9a-f]{8})\.(0|[1-9]\d{0,8})$/;
export const LEGACY_PANE_ID = /^%\d{1,9}$/;

export type WorkerRef = { node: string; server: string; pane: number };

// "pc.3fa2c1d0.12". A ref that can't make a worker ID is a bug in the caller: it throws, never builds a wrong ID.
export function formatWorkerId(ref: WorkerRef): string {
  const id = `${ref.node}.${ref.server}.${ref.pane}`;
  if (!Number.isSafeInteger(ref.pane) || !WORKER_ID.test(id)) throw new TypeError(`not a worker ID: ${JSON.stringify(ref)}`);
  return id;
}

// null for anything that isn't a worker ID, a legacy `%N` included.
export function parseWorkerId(id: string): WorkerRef | null {
  const m = WORKER_ID.exec(id);
  return m ? { node: m[1] as string, server: m[2] as string, pane: Number(m[3]) } : null;
}

export function isWorkerOrLegacyId(id: string): boolean {
  return WORKER_ID.test(id) || LEGACY_PANE_ID.test(id);
}

// A session lane is a daemon session, not a tmux pane: `<node>.session.<sessionId>`. The session id has no dot, so
// parseWorkerId never reads one as a worker id (a worker's middle field is 8 hex digits, never the word "session").
const SESSION_LANE_ID = /^([a-z0-9-]{1,32})\.session\.([A-Za-z0-9_-]{1,128})$/;

export function formatSessionLaneId(node: string, sessionId: string): string {
  const id = `${node}.session.${sessionId}`;
  if (!SESSION_LANE_ID.test(id)) throw new TypeError(`not a session lane id: ${JSON.stringify({ node, sessionId })}`);
  return id;
}

export function parseSessionLaneId(id: string): { node: string; sessionId: string } | null {
  const m = SESSION_LANE_ID.exec(id);
  return m ? { node: m[1] as string, sessionId: m[2] as string } : null;
}

export function isSessionLaneId(id: string): boolean {
  return SESSION_LANE_ID.test(id);
}

// The escalation for a menu on a worker's screen: "menu-pc_3fa2c1d0_12". A legacy `%3` gives "menu-3", the ID the hub
// has always given it, so the rows already kept in `decisions` keep their meaning.
export function menuEscalationId(workerId: string): string {
  return `menu-${workerId.replaceAll(".", "_").replaceAll("%", "")}`;
}
