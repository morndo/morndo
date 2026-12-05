// When the hub first saw a session lane in its current state. A later read keeps that instant: the brief's
// stuckAt and a finished row say when the change was seen, not when the page was opened.

type Mark = { state: string; at: number };

const marks = new Map<string, Mark>();

/** Records each lane's state as of `now`. A state that has not changed keeps the instant it was first seen. */
export function noteLaneStates(rows: readonly { id: string; state: string }[], now: number): void {
  const live = new Set<string>();
  for (const row of rows) {
    live.add(row.id);
    const prior = marks.get(row.id);
    if (prior?.state === row.state) continue;
    marks.set(row.id, { state: row.state, at: now });
  }
  for (const id of marks.keys()) if (!live.has(id)) marks.delete(id);
}

/** When `id` was first seen in `state`, or null when that is not the state it is in now. */
export function laneStateAt(id: string, state: string): number | null {
  const row = marks.get(id);
  return row?.state === state ? row.at : null;
}
