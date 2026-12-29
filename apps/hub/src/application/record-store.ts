// The record (H32 to H34, ADR-0047): one append-only line per change to a topic or a lane, the history read built from
// them, and where each person last looked. Text and samples are sealed; ids, times, kinds and names stay in the clear.
// The route and the topic.seen command come in a later slice; this is the service they will call.
import type { Actor, ErrorCode, HistoryEntry, HistoryPage } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import { SEALED_NOTICE, SealError, type SealContext } from "../adapters/record-seal.ts";

export type RecordKind = "topic.opened" | "topic.renamed" | "lane.filed" | "lane.moved" | "lane.stopped" | "lane.restarted"
  | "lane.removed" | "task.moved" | "access.granted" | "access.changed" | "access.ended" | "person.invited" | "person.joined";
export type RecordInput = {
  at: number; topic: string; lane?: string | null; actor: { kind: "person" | "agent"; id: string; name: string };
  kind: RecordKind; /** Neutral words ("Moved Fix login to Web app."): the actor stands beside it, so no reader's copy is made. */ text: string;
  decision?: boolean; sentOutside?: boolean; undoable?: boolean; count?: number | null; samples?: string[];
  decisionId?: string | null; checkId?: string | null;
};
export type Viewer = { id: string; access: "owner" | "all" | "stages" | "view" };
export type HistoryQuery = { topic: string; viewer: Viewer; limit?: number; cursor?: string | null; laneId?: string | null };
export type HistoryResult = { ok: true; page: HistoryPage } | { ok: false; status: 400 | 403; code: ErrorCode; detail: string };

type Row = {
  seq: number; id: string; at: number; lane: string | null; actor_kind: "person" | "agent"; actor_id: string; actor_name: string;
  decision: number; sent_outside: number; undoable: number; undone: number; count: number | null; samples: string | null;
  decision_id: string | null; check_id: string | null; text: string;
};
const ctx = (id: string, column: string): SealContext => ({ table: "record_entries", row: id, column });
const DEFAULT_LIMIT = 50;

export class RecordStore {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #zone: () => string;

  constructor(o: { store: Store; now: () => number; timeZone: () => string }) {
    this.#store = o.store;
    this.#now = o.now;
    this.#zone = o.timeZone;
  }

  /** Adds a line at the end. The id is `h<seq>`; a kind outside the closed list is refused by the table. */
  append(input: RecordInput): { id: string; seq: number } {
    const { db, seals } = this.#store;
    return this.#store.transaction(() => {
      const seq = ((db.prepare("SELECT max(seq) AS m FROM record_entries").get() as { m: number | null }).m ?? 0) + 1;
      const id = `h${seq}`;
      db.prepare(`INSERT INTO record_entries (seq, id, at, topic, lane, actor_kind, actor_id, actor_name, kind, decision, sent_outside, undoable, count, samples, decision_id, check_id, text)
        VALUES (@seq, @id, @at, @topic, @lane, @actorKind, @actorId, @actorName, @kind, @decision, @sentOutside, @undoable, @count, @samples, @decisionId, @checkId, @text)`).run({
        seq, id, at: input.at, topic: input.topic, lane: input.lane ?? null,
        actorKind: input.actor.kind, actorId: input.actor.id, actorName: input.actor.name, kind: input.kind,
        decision: Number(input.decision ?? false), sentOutside: Number(input.sentOutside ?? false), undoable: Number(input.undoable ?? false),
        count: input.count ?? null,
        samples: input.samples?.length ? seals.seal(JSON.stringify(input.samples), ctx(id, "samples")) : null,
        decisionId: input.decisionId ?? null, checkId: input.checkId ?? null,
        text: seals.seal(input.text, ctx(id, "text")),
      });
      return { id, seq };
    });
  }

  /** The one thing a line may change (C12). */
  undo(id: string): boolean {
    return this.#store.db.prepare("UPDATE record_entries SET undone = 1 WHERE id = ?").run(id).changes > 0;
  }

  /** Where `person` last looked at a topic. Never pruned. */
  markSeen(o: { person: string; topic: string; at: number }): void {
    this.#store.db.prepare("INSERT INTO seen_marks (person, target, at) VALUES (?, ?, ?) ON CONFLICT(person, target) DO UPDATE SET at = excluded.at")
      .run(o.person, `topic:${o.topic}`, o.at);
  }

  /** Filing and removal lines in the brief's time window. The caller checks the topic's history rights. */
  overnightLaneLines(topic: string, since: number, allEvents = false) {
    const { db, seals } = this.#store;
    const rows = db.prepare(`SELECT id, at, lane, text FROM record_entries
      WHERE topic = ? AND at >= ? AND lane IS NOT NULL AND (? OR kind IN ('lane.filed', 'lane.removed'))
      ORDER BY seq DESC`).all(topic, since, allEvents ? 1 : 0) as { id: string; at: number; lane: string; text: string }[];
    return rows.map(({ id, at, lane, text }) => ({ id, at, laneId: lane, text: seals.reveal(text, ctx(id, "text")) }));
  }

  history(q: HistoryQuery): HistoryResult {
    const bad = (detail: string): HistoryResult => ({ ok: false, status: 400, code: "badRequest", detail });
    // Owners and full readers (H33). `view` readers get none, and nor do stage-only readers until access by stage is decided (C23).
    if (q.viewer.access !== "owner" && q.viewer.access !== "all") return { ok: false, status: 403, code: "forbidden", detail: "The topic’s history is outside this reader’s access." };
    const limit = q.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad("limit must be a whole number from 1 to 100.");
    let before: number | null = null;
    if (q.cursor != null) {
      const m = /^c(\d{1,15})$/.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m) return bad("This cursor is not one this history gave.");
      before = Number(m[1]);
    }
    const { db, seals } = this.#store;
    const lane = q.laneId ?? null;
    const where = `topic = @topic${lane !== null ? " AND lane = @lane" : ""}`;
    const args = { topic: q.topic, lane };
    const rows = db.prepare(`SELECT * FROM record_entries WHERE ${where}${before !== null ? " AND seq < @before" : ""} ORDER BY seq DESC LIMIT @take`)
      .all({ ...args, before, take: limit + 1 }) as Row[];
    const more = rows.length > limit;
    const shown = rows.slice(0, limit);
    const mark = db.prepare("SELECT at FROM seen_marks WHERE person = ? AND target = ?").get(q.viewer.id, `topic:${q.topic}`) as { at: number } | undefined;
    const seenAt = mark?.at ?? null;
    const isNew = (at: number) => seenAt === null || at > seenAt;
    const newSince = (db.prepare(`SELECT count(*) AS n FROM record_entries WHERE ${where}${seenAt !== null ? " AND at > @seenAt" : ""}`).get({ ...args, ...(seenAt !== null ? { seenAt } : {}) }) as { n: number }).n;
    // The line just newer than this page's first, to know whether the "seen" row falls at the page's start.
    const first = shown[0];
    const above = first ? db.prepare(`SELECT at FROM record_entries WHERE ${where} AND seq > @seq ORDER BY seq ASC LIMIT 1`).get({ ...args, seq: first.seq }) as { at: number } | undefined : undefined;
    const zone = this.#zone();
    const today = dayKey(this.#now(), zone);
    const yesterday = previousDay(today);                                          // a calendar date, never 24 hours before now
    const days: HistoryPage["days"] = [];
    let previous: number | null | undefined;                                      // the at of the line above, within or before this page
    shown.forEach((r, i) => {
      previous = i === 0 ? (above?.at ?? null) : shown[i - 1]?.at;
      const label = dayLabel(r.at, zone, today, yesterday);
      let day = days.at(-1);
      if (!day || day.label !== label) { day = { label, entries: [] }; days.push(day); }
      if (seenAt !== null && !isNew(r.at) && (previous === null || previous === undefined || isNew(previous))) day.entries.push({ kind: "seen" });
      day.entries.push(this.#entry(r, q.viewer, seals));
    });
    const oldest = db.prepare(`SELECT at FROM record_entries WHERE ${where} ORDER BY seq ASC LIMIT 1`).get(args) as { at: number } | undefined;
    // `oldest` is read with the page's own filter: under a lane it is the lane's first line, not the topic's.
    const sinceWords = lane !== null ? "everything on this lane since" : "everything since the topic began on";
    const last = shown.at(-1);
    return {
      ok: true,
      page: {
        seen: { at: seenAt === null ? null : new Date(seenAt).toISOString() }, shown: shown.length, newSince,
        since: oldest ? `That is ${sinceWords} ${shortDate(oldest.at, zone, today.slice(0, 4))}.` : "", days,
        nextCursor: more && last ? Buffer.from(`c${last.seq}`).toString("base64url") : null,
      },
    };
  }

  #entry(r: Row, viewer: Viewer, seals: Store["seals"]): HistoryEntry {
    const text = seals.reveal(r.text, ctx(r.id, "text"));
    let samples: string[] = [];
    if (r.samples !== null) {
      try { samples = JSON.parse(seals.open(r.samples, ctx(r.id, "samples"))) as string[]; }
      catch (e) { if (!(e instanceof SealError)) throw e; samples = [SEALED_NOTICE]; }        // a key this hub does not have, or a value changed or moved: the notice, never a failed page
    }
    const actor: Actor = {
      avatar: null, engine: null, id: r.actor_id, kind: r.actor_kind, name: r.actor_name,
      shortName: viewer.id === r.actor_id ? "You" : r.actor_kind === "person" ? (r.actor_name.split(/\s+/)[0] ?? r.actor_name) : r.actor_name,
      record: null, role: null, skill: null, state: null, text: null, word: null,
    };
    return {
      kind: "event", id: r.id, undone: r.undone === 1, at: new Date(r.at).toISOString(), actor: actor as never, text,
      laneId: r.lane as never, decision: r.decision === 1, sentOutside: r.sent_outside === 1, undoable: r.undoable === 1,
      count: r.count, samples, decisionId: r.decision_id as never, checkId: r.check_id as never,
    };
  }
}

function zoneOf(zone: string): string {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return zone; } catch { return "UTC"; }
}
function parts(ms: number, zone: string) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: zoneOf(zone), year: "numeric", month: "long", day: "numeric", weekday: "long" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const n = new Intl.DateTimeFormat("en-GB", { timeZone: zoneOf(zone), year: "numeric", month: "2-digit", day: "2-digit" });
  const q = Object.fromEntries(n.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { year: p.year ?? "", month: p.month ?? "", day: p.day ?? "", weekday: p.weekday ?? "", key: `${q.year}-${q.month}-${q.day}` };
}
/** The calendar date in the zone, "2026-03-30". */
const dayKey = (ms: number, zone: string) => parts(ms, zone).key;
/** The calendar date before `key`: date arithmetic, so a 23- or 25-hour day does not move it. */
function previousDay(key: string): string {
  const [y = 0, m = 1, d = 1] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}
/** "13 November", with the year when it is not this one: the cockpit's own form. */
function shortDate(ms: number, zone: string, thisYear: string): string {
  const p = parts(ms, zone);
  return `${p.day} ${p.month}${p.year !== thisYear ? ` ${p.year}` : ""}`;
}
/** "Friday, 13 November": the cockpit's day label, with the year when it is not this one. */
function dateLabel(ms: number, zone: string, thisYear: string): string {
  return `${parts(ms, zone).weekday}, ${shortDate(ms, zone, thisYear)}`;
}
function dayLabel(ms: number, zone: string, today: string, yesterday: string): string {
  const key = dayKey(ms, zone);
  if (key === today) return "Today";
  if (key === yesterday) return "Yesterday";
  return dateLabel(ms, zone, today.slice(0, 4));
}
