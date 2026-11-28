// The cockpit feed's sequence. One event per lane the sidebar shows, not one per roster event.
import type { FeedBody } from "@morndo/domain";
import { cockpitLaneId } from "./cockpit.ts";

export const COCKPIT_PING_MS = 30_000;

const LOG_CAP = 200;

export type CockpitLaneEvent = {
  type: "lane.changed";
  laneId: string;
  seq: number;
  at: string;
};

// Sidebar fields are the lane's name, whether it is listed, and the state word. A move, a transcript
// title, or a spoken line does not change those.
export function sidebarWorkerIds(events: readonly { body: FeedBody }[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const id = workerIdOf(event.body);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function workerIdOf(body: FeedBody): string | null {
  switch (body.type) {
    case "WorkerAppeared":
      return body.worker.id;
    case "WorkerRenamed":
    case "WorkerBecameActive":
    case "WorkerBecameQuiet":
    case "WorkerGone":
    case "WorkerNeedsYouChanged":
    case "WorkerOfflineChanged":
      return body.workerId;
    case "WorkerMoved":
    case "WorkerTitled":
    case "WorkerSpoke":
      return null;
  }
}

export class CockpitFeed {
  #seq = 0;
  #log: CockpitLaneEvent[] = [];
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  // "reset" when `after` is not a cursor this process can continue. An empty list means the caller is
  // already caught up, including a fresh feed asked for 0.
  resume(after: number): "reset" | CockpitLaneEvent[] {
    if (!Number.isSafeInteger(after) || after < 0 || after > this.#seq) return "reset";
    if (after === this.#seq) return [];
    const rest = this.#log.filter(event => event.seq > after);
    const first = rest[0];
    if (first === undefined || first.seq !== after + 1) return "reset";
    return rest;
  }

  // One event per lane, even when the caller repeats a worker id in the same batch.
  publish(workerIds: readonly string[]): CockpitLaneEvent[] {
    const seen = new Set<string>();
    const published: CockpitLaneEvent[] = [];
    for (const workerId of workerIds) {
      const laneId = cockpitLaneId(workerId);
      if (seen.has(laneId)) continue;
      seen.add(laneId);
      this.#seq += 1;
      const event: CockpitLaneEvent = {
        type: "lane.changed",
        laneId,
        seq: this.#seq,
        at: new Date(this.#now()).toISOString(),
      };
      this.#log.push(event);
      published.push(event);
    }
    if (this.#log.length > LOG_CAP) this.#log.splice(0, this.#log.length - LOG_CAP);
    return published;
  }
}
