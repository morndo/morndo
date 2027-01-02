// The cockpit feed (H6, ADR-0048). One sequence for the hub, and a log of the last 1,000 frames, each with its audience: the
// people it is for. A frame reaches a socket only when the socket's person is in the audience (and can still see it), live
// and in a replay. A private event (a reader's own preferences, pins, module, drafts, and what a topic.seen touched) goes to
// the person who acted and nobody else. A restart is a new epoch, and a reader that asks for the old one gets feed.reset.
import { randomUUID } from "node:crypto";
import type { Event, FeedEvent } from "@morndo/cockpit-api";
import type { FeedBody } from "@morndo/domain";
import { cockpitLaneId } from "./cockpit.ts";

export const COCKPIT_PING_MS = 30_000;
// One Mac feed, a reconnect that overlaps it, and a little room.
export const COCKPIT_SOCKETS_PER_DEVICE = 4;
// The stand-in closes a client this far behind. 1013 asks it to reconnect and resume.
export const COCKPIT_BUFFER_BYTES = 1024 * 1024;

const LOG_CAP = 1000;

// Events that are one reader's own, whoever else could see the page (the stand-in's `privateTo`).
const PRIVATE = new Set<Event["type"]>(["prefs.changed", "pins.changed", "module.changed", "drafts.changed"]);

/** An event as a command or the roster makes it, before the feed gives it a sequence number and a time. */
export type NewEvent = Event;
/** Who a frame is for: a list of people, or a rule that gives each event its own (the rights module's, S9). */
export type Recipients = readonly string[] | ((event: NewEvent) => readonly string[]);
/** Who a frame is for: the person who acted, the people it is for, and whether it is the actor's alone whatever its type. */
export type Audience = { actor: string; audience: Recipients; private?: boolean; recheck?: (person: string) => boolean };

const toWhom = (who: Audience, event: NewEvent): ReadonlySet<string> =>
  new Set(who.private === true || PRIVATE.has(event.type) ? [who.actor] : typeof who.audience === "function" ? who.audience(event) : who.audience);

type Entry = { frame: FeedEvent; to: ReadonlySet<string>; recheck: Audience["recheck"] };
/** Frames numbered for a change that is not committed yet: nothing has been sent or logged, and no number is used up. */
export type Staged = { readonly frames: readonly FeedEvent[]; readonly entries: readonly Entry[] };

// A lane title supplies the sidebar’s doing line even when its state is unchanged.
// Location and spoken lines do not change the sidebar.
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
    case "WorkerTitled":
    case "WorkerRenamed":
    case "WorkerBecameActive":
    case "WorkerBecameQuiet":
    case "WorkerGone":
    case "WorkerNeedsYouChanged":
    case "WorkerOfflineChanged":
      return body.workerId;
    case "WorkerMoved":
    case "WorkerSpoke":
      return null;
  }
}

export class CockpitFeed {
  readonly epoch: string;
  #seq = 0;
  #dropped = 0;                                        // the highest sequence number the log has let go
  #log: Entry[] = [];
  #listeners = new Set<{ person: string; send: (frame: FeedEvent) => void }>();
  readonly #now: () => number;
  readonly #cap: number;
  readonly #sees: (person: string, frame: FeedEvent) => boolean;

  /** `sees` is the rights check for a frame (a person who lost sight of a topic hears nothing more of it); every person sees every frame they are in the audience of until it says otherwise. */
  constructor(now: () => number, epoch: string = randomUUID(), cap = LOG_CAP, sees: (person: string, frame: FeedEvent) => boolean = () => true) {
    this.#now = now;
    this.epoch = epoch;
    this.#cap = cap;
    this.#sees = sees;
  }

  /** Hears every frame this person is in the audience of, from now on. Returns the end of it. */
  listen(person: string, send: (frame: FeedEvent) => void): () => void {
    const listener = { person, send };
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  // A cursor resumes only inside this process, and only while every frame after it is still in the log. The replay is this
  // person's own frames. A number from another process, or from the future, is a reset; after 0 on a feed that has published
  // nothing yet has no event to confuse with another process.
  resume(after: number, epoch: string | null | undefined, person: string): "reset" | FeedEvent[] {
    if (epoch !== this.epoch) {
      if (this.#seq === 0 && after === 0) return [];
      return "reset";
    }
    if (!Number.isSafeInteger(after) || after < 0 || after > this.#seq || after < this.#dropped) return "reset";
    return this.#log.filter(entry => entry.frame.seq > after && this.#canHear(person, entry)).map(entry => entry.frame);
  }

  /** Events as frames, in order, to their audience. The frames are returned whole, whoever may hear them. */
  publish(events: readonly NewEvent[], who: Audience): FeedEvent[] {
    const published: FeedEvent[] = [];
    for (const event of events) published.push(this.#append(event, toWhom(who, event), who.recheck));
    return published;
  }

  /**
   * The frames of a change that is still inside its transaction, numbered as they will be (the next numbers), but not sent,
   * not logged and not counted: a transaction that rolls back leaves the feed as it was. `release` sends them once it has
   * committed. Nothing may publish between the two (a transaction is synchronous, so nothing does).
   */
  stage(events: readonly NewEvent[], who: Audience): Staged {
    const entries = events.map((event, index): Entry => (
      { frame: { ...event, seq: this.#seq + 1 + index, at: new Date(this.#now()).toISOString() } as FeedEvent, to: toWhom(who, event), recheck: who.recheck }
    ));
    return { frames: entries.map(entry => entry.frame), entries };
  }

  /** Sends and logs staged frames, in order. They keep the numbers `stage` gave them. */
  release(staged: Staged): void {
    for (const entry of staged.entries) {
      if (entry.frame.seq !== this.#seq + 1) throw new Error("the feed published between a frame's staging and its release");
      this.#append(entry.frame, entry.to, entry.recheck);
    }
  }

  /** One lane.changed per lane the roster changed, even when the caller repeats a worker id in the same batch. */
  lanes(workerIds: readonly string[], audience: Recipients): FeedEvent[] {
    const seen = new Set<string>();
    const events: NewEvent[] = [];
    for (const workerId of workerIds) {
      const laneId = cockpitLaneId(workerId);
      if (seen.has(laneId)) continue;
      seen.add(laneId);
      events.push({ type: "lane.changed", laneId });
    }
    return this.publish(events, { actor: "", audience });
  }

  #canHear(person: string, entry: Entry): boolean {
    return entry.to.has(person) && this.#sees(person, entry.frame) && (entry.recheck?.(person) ?? true);
  }

  #append(event: NewEvent | FeedEvent, to: ReadonlySet<string>, recheck: Audience["recheck"]): FeedEvent {
    const frame = "seq" in event ? event : { ...event, seq: this.#seq + 1, at: new Date(this.#now()).toISOString() } as FeedEvent;
    this.#seq = frame.seq;
    const entry = { frame, to, recheck };
    this.#log.push(entry);
    if (this.#log.length > this.#cap) { const gone = this.#log.shift(); if (gone) this.#dropped = gone.frame.seq; }
    for (const listener of [...this.#listeners]) {
      if (!this.#canHear(listener.person, entry)) continue;
      try { listener.send(frame); } catch { /* one socket's failure stops no other */ }
    }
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
