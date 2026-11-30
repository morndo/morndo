// The cockpit feed's sequence. One event per lane the sidebar shows, not one per roster event.
import { randomUUID } from "node:crypto";
import type { FeedEvent } from "@morndo/cockpit-api";
import type { FeedBody } from "@morndo/domain";
import type { CommentEvent } from "./cockpit-comments.ts";
import { cockpitLaneId } from "./cockpit.ts";

export const COCKPIT_PING_MS = 30_000;
// One Mac feed, a reconnect that overlaps it, and a little room.
export const COCKPIT_SOCKETS_PER_DEVICE = 4;
// The stand-in closes a client this far behind. 1013 asks it to reconnect and resume.
export const COCKPIT_BUFFER_BYTES = 1024 * 1024;

const LOG_CAP = 200;

export type CockpitLaneEvent = {
  type: "lane.changed";
  laneId: string;
  seq: number;
  at: string;
};
type CockpitEvent = CockpitLaneEvent | Extract<FeedEvent, { type: "comment.changed" }>;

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
  readonly epoch: string;
  #seq = 0;
  #log: CockpitEvent[] = [];
  readonly #now: () => number;

  constructor(now: () => number, epoch = randomUUID()) {
    this.#now = now;
    this.epoch = epoch;
  }

  // A cursor resumes only inside this process. A number from another process, or from the future, is a reset.
  // after 0 on a feed that has published nothing yet has no event to confuse with another process.
  resume(after: number, epoch?: string | null): "reset" | CockpitEvent[] {
    if (epoch !== this.epoch) {
      if (this.#seq === 0 && after === 0) return [];
      return "reset";
    }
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
      published.push(this.#append({ type: "lane.changed", laneId }));
    }
    return published;
  }

  comment(event: CommentEvent): CockpitEvent {
    return this.#append(event);
  }

  #append<T extends CommentEvent | Omit<CockpitLaneEvent, "seq" | "at">>(event: T) {
    const frame = { ...event, seq: ++this.#seq, at: new Date(this.#now()).toISOString() };
    this.#log.push(frame);
    if (this.#log.length > LOG_CAP) this.#log.shift();
    return frame;
  }
}

type CockpitSender = {
  bufferedAmount: number;
  readyState: number;
  OPEN: number;
  send(data: string): void;
  close(code: number, reason?: string): void;
};

// A client that is not reading keeps frames in the socket. Past the bound it is closed so it can reconnect.
export function offerCockpitFrame(ws: CockpitSender, text: string, bound = COCKPIT_BUFFER_BYTES): void {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > bound) {
    ws.close(1013, "Reconnect to resume");
    return;
  }
  ws.send(text);
}
