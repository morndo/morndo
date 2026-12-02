import type { ModuleId } from "@morndo/cockpit-api";
import { parseSessionLaneId } from "@morndo/protocol";
import type { Store } from "../adapters/store.ts";
import { cockpitLaneId } from "./cockpit-views/common.ts";

export type LaneIdentity = { id: string; name: string };
export type LaneLead = { kind: "person" | "agent"; id: string };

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

/** A session keeps its worker id, a tmux lane its fleet-wide name. History uses the stable identity for tmux
 * and remembers the cockpit id to show when the lane is absent from the roster. */
export class LaneRecords {
  readonly #store: Store;
  constructor(store: Store) { this.#store = store; }

  get(lane: LaneIdentity): Row | null {
    return (this.#store.db.prepare("SELECT * FROM lane_records WHERE identity = ?").get(identityOf(lane)) as Row | undefined) ?? null;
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
