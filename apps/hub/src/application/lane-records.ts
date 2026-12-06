import type { ModuleId } from "@morndo/cockpit-api";
import { LEGACY_PANE_ID, parseSessionLaneId } from "@morndo/protocol";
import type { Store } from "../adapters/store.ts";
import { cockpitLaneId } from "./cockpit-views/common.ts";
import type { SessionLaneListing } from "./ports.ts";

export type LaneIdentity = { id: string; name: string };
export type LaneLead = { kind: "person" | "agent"; id: string };
type ClosedLane = { topic: string | null; lead_id: string | null };
type SessionState = SessionLaneListing["state"];
type StateMark = {
  cockpit_id: string; node: string; state: SessionState | null; observed_at: number | null;
  exit_at: string | null; exit_code: number | null; exit_signal: string | null;
  stop_requested_at: number | null; exit_requested: number;
};
export type LaneStateMark = { at: number | null; exitAt: string | null; code: number | null; signal: string | null; requestedExit: boolean };

type Row = {
  identity: string;
  history_id: string | null;
  cockpit_id: string | null;
  topic: string | null;
  module: ModuleId;
  lead_kind: LaneLead["kind"] | null;
  lead_id: string | null;
  asked: string | null;
  source: string | null;
  filed_at: number | null;
  closed_at: number | null;
};

const identityOf = (lane: LaneIdentity) => parseSessionLaneId(lane.id) ? `session:${lane.id}` : `window:${lane.name}`;
export const laneHistoryId = (lane: LaneIdentity) =>
  parseSessionLaneId(lane.id) ? cockpitLaneId(lane.id) : cockpitLaneId(identityOf(lane));
const askedContext = (identity: string) => ({ table: "lane_records", row: identity, column: "asked" });

function matchesStopRequest(exitAt: string, requestedAt: number | null): boolean {
  if (requestedAt === null) return false;
  const elapsed = Date.parse(exitAt) - requestedAt;
  return elapsed >= -30_000 && elapsed <= 120_000;
}

/** A session keeps its worker id, a tmux lane its fleet-wide name. History uses the stable identity for tmux
 * and remembers the cockpit id to show when the lane is absent from the roster. */
export class LaneRecords {
  readonly #store: Store;
  #seenInProcess = new Set<string>();
  #missingLastPoll = new Set<string>();
  constructor(store: Store) { this.#store = store; }

  get(lane: LaneIdentity): Row | null {
    return (this.#store.db.prepare("SELECT * FROM lane_records WHERE identity = ?").get(identityOf(lane)) as Row | undefined) ?? null;
  }

  closed(id: string): ClosedLane | undefined {
    return this.#store.db.prepare("SELECT topic, lead_id FROM closed_lanes WHERE cockpit_id = ?").get(id) as ClosedLane | undefined;
  }

  /** Times transitions the hub observes, including a new exit on a lane already marked exited. */
  observeSessionStates(
    rows: readonly { id: string; node: string; session: SessionLaneListing }[],
    now: number,
    hostUp: (node: string) => boolean,
  ): void {
    const { db } = this.#store;
    const seen = new Set<string>();
    const missing = new Set<string>();
    this.#store.transaction(() => {
      const marks = db.prepare("SELECT * FROM lane_state_marks").all() as StateMark[];
      const unlisted = new Map(marks.map(mark => [mark.cockpit_id, mark]));
      const remember = db.prepare(`INSERT INTO lane_state_marks
        (cockpit_id, node, state, observed_at, exit_at, exit_code, exit_signal, stop_requested_at, exit_requested)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cockpit_id) DO UPDATE SET node = excluded.node, state = excluded.state, observed_at = excluded.observed_at,
          exit_at = excluded.exit_at, exit_code = excluded.exit_code, exit_signal = excluded.exit_signal,
          stop_requested_at = excluded.stop_requested_at, exit_requested = excluded.exit_requested`);
      const forget = db.prepare("DELETE FROM lane_state_marks WHERE cockpit_id = ?");
      for (const { id, node, session: { state, exit } } of rows) {
        const lane = cockpitLaneId(id);
        if (this.closed(lane)) continue;
        const prior = unlisted.get(lane);
        const nextExit = state === "exited" ? exit : undefined;
        const anotherExit = nextExit !== undefined && prior?.state === "exited" && prior.exit_at !== null && prior.exit_at !== nextExit.at;
        const stateChanged = prior?.state !== state;
        const changed = stateChanged || anotherExit;
        const exitChanged = nextExit !== undefined &&
          (nextExit.at !== prior?.exit_at || nextExit.code !== prior.exit_code || nextExit.signal !== prior.exit_signal);
        if (changed || exitChanged || prior.node !== node) {
          const observedChange = anotherExit || (prior?.state != null && this.#seenInProcess.has(lane));
          const at = changed ? (state === "failed" || observedChange ? now : null) : prior.observed_at;
          const ranAgain = (prior?.state === "exited" || prior?.state === "failed") && state !== "exited" && state !== "failed";
          const requestedAt = prior?.stop_requested_at ?? null;
          const matched = nextExit !== undefined && (changed || prior?.exit_at == null) && matchesStopRequest(nextExit.at, requestedAt);
          // Keep the result with this exit after spending the request, including while its follow is gone.
          const requestedExit = matched || (!changed && prior.exit_requested === 1);
          // Ended lanes are eventually listed without a follow, so keep their last known exit on the mark.
          const previousExit = changed ? null : prior;
          remember.run(lane, node, state, at, nextExit?.at ?? previousExit?.exit_at ?? null,
            nextExit ? nextExit.code : previousExit?.exit_code ?? null,
            nextExit ? nextExit.signal : previousExit?.exit_signal ?? null,
            matched || ranAgain ? null : requestedAt, Number(requestedExit));
        }
        seen.add(lane);
        unlisted.delete(lane);
      }
      for (const { cockpit_id: id, node } of unlisted.values()) {
        // Require two consecutive misses while the session host is up. An unavailable host gives no evidence of removal.
        const confirmedHost = hostUp(node);
        if (this.closed(id) || (confirmedHost && this.#missingLastPoll.has(id))) {
          forget.run(id);
          continue;
        }
        if (confirmedHost) missing.add(id);
        if (this.#seenInProcess.has(id)) seen.add(id);
      }
    }, "immediate");
    this.#seenInProcess = seen;
    this.#missingLastPoll = missing;
  }

  sessionStateMark(id: string, state: SessionState): LaneStateMark | null {
    const mark = this.#store.db.prepare("SELECT observed_at, exit_at, exit_code, exit_signal, exit_requested FROM lane_state_marks WHERE cockpit_id = ? AND state = ?")
      .get(id, state) as Pick<StateMark, "observed_at" | "exit_at" | "exit_code" | "exit_signal" | "exit_requested"> | undefined;
    return mark ? {
      at: mark.observed_at, exitAt: mark.exit_at, code: mark.exit_code, signal: mark.exit_signal, requestedExit: mark.exit_requested === 1,
    } : null;
  }

  noteStopRequest(lane: LaneIdentity, at: number, previousExitAt: string | null): void {
    const session = parseSessionLaneId(lane.id);
    if (!session) return;
    const id = cockpitLaneId(lane.id);
    // The roster can see the exit while the stop is still waiting for its reply from the node.
    const exit = this.sessionStateMark(id, "exited");
    const matched = exit?.exitAt != null && exit.exitAt !== previousExitAt && !exit.requestedExit && matchesStopRequest(exit.exitAt, at);
    this.#store.db.prepare(`INSERT INTO lane_state_marks (cockpit_id, node, stop_requested_at, exit_requested) VALUES (?, ?, ?, ?)
      ON CONFLICT(cockpit_id) DO UPDATE SET node = excluded.node, stop_requested_at = excluded.stop_requested_at,
        exit_requested = MAX(lane_state_marks.exit_requested, excluded.exit_requested)`)
      .run(id, session.node, matched ? null : at, Number(matched));
  }

  paneAppeared(id: string): void {
    // Raw tmux pane IDs can be handed out again. Fleet pane IDs carry the server generation and
    // session IDs belong to the daemon session, so reappearance of either still respects the close.
    if (LEGACY_PANE_ID.test(id)) {
      this.#store.db.prepare("DELETE FROM closed_lanes WHERE cockpit_id = ?").run(cockpitLaneId(id));
    }
  }

  close(lane: LaneIdentity, at: number, placeable: boolean): string | null {
    const record = placeable ? this.get(lane) : null;
    const topic = record?.topic ?? null;
    // A window's name is shared by its placement history, even when a new window takes that name.
    // Keep the closure against the roster id of the window or session that was actually closed.
    this.#store.transaction(() => {
      const id = cockpitLaneId(lane.id);
      this.#store.db.prepare("INSERT INTO closed_lanes (cockpit_id, topic, lead_id, closed_at) VALUES (?, ?, ?, ?)")
        .run(id, topic, record?.lead_kind === "person" ? record.lead_id : null, at);
      this.#store.db.prepare("DELETE FROM lane_state_marks WHERE cockpit_id = ?").run(id);
    });
    return topic;
  }

  byHistoryId(id: string): Row | null {
    return (this.#store.db.prepare("SELECT * FROM lane_records WHERE history_id = ?").get(id) as Row | undefined) ?? null;
  }

  byCockpitId(id: string, topic: string): Row | null {
    return (this.#store.db.prepare("SELECT * FROM lane_records WHERE cockpit_id = ? AND topic = ?").get(id, topic) as Row | undefined) ?? null;
  }

  /** The topic a lane sat in under the cockpit id it was shown by, for a lane that has left the roster. */
  topicOfCockpitId(id: string): string | null {
    const row = this.#store.db.prepare("SELECT topic FROM lane_records WHERE cockpit_id = ? AND topic IS NOT NULL ORDER BY filed_at DESC LIMIT 1").get(id) as { topic: string } | undefined;
    return row?.topic ?? null;
  }

  view(lane: LaneIdentity) {
    const row = this.get(lane);
    return {
      topicId: row?.topic ?? null,
      lead: row?.lead_kind && row.lead_id ? { kind: row.lead_kind, id: row.lead_id } : null,
      asked: row?.asked ? this.#store.seals.reveal(row.asked, askedContext(row.identity)) : "",
      source: row?.source ?? "",
      filedAt: row?.filed_at ?? null,
      closedAt: row?.closed_at ?? null,
    };
  }

  file(lane: LaneIdentity, input: { topic: string | null; module: ModuleId; lead: LaneLead; asked: string; filedBy: string; at: number }): void {
    const identity = identityOf(lane);
    const asked = this.#store.seals.seal(input.asked, askedContext(identity));
    this.#store.db.prepare(`INSERT INTO lane_records (identity, history_id, cockpit_id, topic, module, lead_kind, lead_id, asked, source, filed_by, filed_at)
      VALUES (@identity, @historyId, @cockpitId, @topic, @module, @leadKind, @leadId, @asked, 'cockpit', @filedBy, @at)
      ON CONFLICT(identity) DO UPDATE SET history_id = excluded.history_id, cockpit_id = excluded.cockpit_id, topic = excluded.topic,
        module = excluded.module, lead_kind = excluded.lead_kind, lead_id = excluded.lead_id,
        asked = excluded.asked, source = excluded.source, filed_by = excluded.filed_by, filed_at = excluded.filed_at`)
      .run({ ...input, identity, historyId: laneHistoryId(lane), cockpitId: cockpitLaneId(lane.id), leadKind: input.lead.kind, leadId: input.lead.id, asked });
  }

  place(lane: LaneIdentity, topic: string, module: ModuleId, lead: LaneLead): void {
    this.#store.db.prepare(`INSERT INTO lane_records (identity, topic, module, lead_kind, lead_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(identity) DO UPDATE SET topic = excluded.topic,
        lead_kind = COALESCE(lane_records.lead_kind, excluded.lead_kind), lead_id = COALESCE(lane_records.lead_id, excluded.lead_id)`)
      .run(identityOf(lane), topic, module, lead.kind, lead.id);
  }

  /** Sets the closing time, making the record when a lane that was filed before lane records, or outside the cockpit, has none. */
  setClosed(lane: LaneIdentity, at: number | null): void {
    this.#store.db.prepare(`INSERT INTO lane_records (identity, module, closed_at) VALUES (?, 'dev', ?)
      ON CONFLICT(identity) DO UPDATE SET closed_at = excluded.closed_at`).run(identityOf(lane), at);
  }

  noteHistory(lane: LaneIdentity): string {
    const id = laneHistoryId(lane);
    this.#store.db.prepare("UPDATE lane_records SET history_id = ?, cockpit_id = ? WHERE identity = ?")
      .run(id, cockpitLaneId(lane.id), identityOf(lane));
    return id;
  }
}
