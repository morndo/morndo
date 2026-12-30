import { safeZone, utcAtLocal, zonedClock } from "@morndo/domain";
import type { WrittenBrief } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import type { DeliverText } from "./board-inbox.ts";
import { briefFactLine, checkBriefCopy, type BriefCopy } from "./brief-copy.ts";
import { briefHour as hourMinute, briefSince } from "./brief-time.ts";

const MINUTE = 60_000;
const LEAD = 10 * MINUTE;
const KEEP = 30 * 24 * 60 * MINUTE;
const SETTING = "brief.schedule";
const HOURS = [[8], [8, 18], [8, 13, 18]];
const pad = (n: number) => String(n).padStart(2, "0");
type Slot = { slot: string; due_at: number };
type Edition = Slot & {
  asked_at: number | null; filed_at: number | null; updated_at: number | null;
  published_at: number | null; facts_at: number | null; covered_at: number | null; sealed_text: string | null; quiet: number;
};
type Schedule = {
  since: number; checked: number; count: number; zone: string;
  refused?: { slot: string; at: number };
};
export type BriefFact = { rank: number; text: string; link: string };
type Options = {
  store: Store; now: () => number; count: () => number; zone: () => string;
  lane: string; send: DeliverText; facts: (since: number, now: number) => BriefFact[];
  publish: (type: "brief.changed" | "brief.published") => void;
};

function slots(at: number, zone: string, count: number, back: number, forward = 1): Slot[] {
  const local = zonedClock(at, zone);
  const rows: Slot[] = [];
  for (let offset = -back; offset <= forward; offset++) {
    const d = new Date(Date.UTC(local.year, local.month - 1, local.day + offset));
    const date = d.toISOString().slice(0, 10);
    for (const hour of HOURS[count - 1] ?? HOURS[2]!) {
      const due = utcAtLocal(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, zone);
      rows.push({ slot: `${date}T${pad(hour)}:00`, due_at: due });
    }
  }
  return rows;
}

function zonedStamp(at: number, zone: string): string {
  const local = zonedClock(at, zone);
  const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  const delta = Math.round((wall - at) / MINUTE);
  const minutes = Math.abs(delta);
  return new Date(wall).toISOString().slice(0, -5) +
    `${delta < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
const context = (slot: string) => ({ table: "brief_editions", row: slot, column: "sealed_text" });

export class ScheduledBriefs {
  readonly #o: Options;

  constructor(o: Options) { this.#o = o; }

  #schedule() { return this.#o.store.setting<Schedule>(SETTING) ?? null; }

  start() {
    if (this.#schedule()) return;
    const now = this.#o.now();
    this.#o.store.saveSetting(SETTING, { since: now, checked: now, count: this.#o.count(), zone: safeZone(this.#o.zone()) });
    this.#o.publish("brief.changed");
  }

  stop() {
    if (!this.#schedule()) return;
    this.#o.store.saveSetting(SETTING, null);
    this.#o.publish("brief.changed");
  }

  #row(slot: string): Edition | undefined {
    return this.#o.store.db.prepare("SELECT * FROM brief_editions WHERE slot = ?").get(slot) as Edition | undefined;
  }

  #ensure(slot: Slot) {
    this.#o.store.db.prepare("INSERT OR IGNORE INTO brief_editions (slot, due_at) VALUES (?, ?)").run(slot.slot, slot.due_at);
  }

  #near(now: number): Slot[] {
    const plan = this.#schedule();
    if (!plan) return [];
    const zone = safeZone(this.#o.zone());
    const rows = new Map(slots(now, zone, this.#o.count(), 1, 2)
      .filter(s => s.due_at >= Math.max(now, plan.since)).map(s => [s.slot, s]));
    for (const slot of slots(now, plan.zone, plan.count, 1, 0)) {
      if (slot.due_at >= plan.since && slot.due_at > plan.checked && slot.due_at <= now) rows.set(slot.slot, slot);
    }
    for (const row of this.#o.store.db.prepare("SELECT slot, due_at FROM brief_editions WHERE due_at BETWEEN ? AND ?")
      .all(Math.max(plan.since, now - 2 * 24 * 60 * MINUTE), now + LEAD) as Slot[]) rows.set(row.slot, row);
    return [...rows.values()].sort((a, b) => a.due_at - b.due_at);
  }

  #coverage(slot: Slot, now: number): number {
    const row = this.#o.store.db.prepare(
      "SELECT MAX(covered_at) AS at FROM brief_editions WHERE due_at < ? AND sealed_text IS NOT NULL",
    ).get(slot.due_at) as { at: number | null };
    if (row.at !== null) return row.at;
    const earlier = slots(slot.due_at, safeZone(this.#o.zone()), this.#o.count(), 1)
      .filter(s => s.due_at < slot.due_at).at(-1);
    return earlier?.due_at ?? now - 24 * 60 * MINUTE;
  }

  #quietSince(slot: Slot, coverage: number, zone: string): string {
    const earlier = this.#o.store.db.prepare(
      "SELECT due_at FROM brief_editions WHERE due_at < ? AND sealed_text IS NOT NULL ORDER BY due_at DESC LIMIT 1",
    ).get(slot.due_at) as { due_at: number } | undefined;
    return earlier ? briefSince(earlier.due_at, slot.due_at, zone) : hourMinute(coverage, zone);
  }

  #filingWindow(now: number): { slot: Slot; cutoff: number } | null {
    const near = this.#near(now);
    const at = near.findIndex(slot => slot.due_at > now);
    if (at < 0) return null;
    const next = near[at]!;
    const index = next.due_at - LEAD <= now ? at : at - 1;
    const slot = near[index], after = near[index + 1];
    return slot && after ? { slot, cutoff: after.due_at - LEAD } : null;
  }

  async tick(): Promise<void> {
    const prior = this.#schedule();
    if (!prior) return;
    const now = this.#o.now();
    const zone = safeZone(this.#o.zone()), count = this.#o.count();
    let boundary = false;
    const request = this.#o.store.transaction(() => {
      if (now > prior.checked) {
        const since = Math.max(prior.checked, now - KEEP);
        const days = Math.min(32, Math.ceil((now - since) / (24 * 60 * MINUTE)) + 1);
        for (const slot of slots(now, prior.zone, prior.count, days, 0)) {
          if (slot.due_at > since && slot.due_at <= now && slot.due_at >= prior.since) {
            this.#ensure(slot);
            boundary = true;
          }
        }
      }
      if (now > prior.checked || zone !== prior.zone || count !== prior.count) {
        this.#o.store.saveSetting(SETTING, { ...prior, checked: Math.max(now, prior.checked), zone, count });
        boundary ||= zone !== prior.zone || count !== prior.count;
      }
      const window = this.#filingWindow(now);
      if (!window) return null;
      const { slot, cutoff } = window;
      const row = this.#row(slot.slot);
      if (row?.sealed_text || row?.quiet) return null;
      const retryAt = row?.asked_at == null ? -Infinity : this.#retryAt(row, prior);
      if (retryAt === Infinity) return null;
      const since = this.#coverage(slot, now);
      if (this.#o.facts(since, now).length === 0) {
        if (now < slot.due_at) return null;
        this.#ensure(slot);
        const copy: BriefCopy = { lede: `Nothing new since ${this.#quietSince(slot, since, zone)}.`, blocks: [] };
        this.#o.store.db.prepare("UPDATE brief_editions SET quiet = 1, sealed_text = ?, covered_at = ? WHERE slot = ?")
          .run(this.#o.store.seals.seal(JSON.stringify({ copy }), context(slot.slot)), now, slot.slot);
        return null;
      }
      if (retryAt > now) return null;
      this.#ensure(slot);
      this.#o.store.db.prepare("UPDATE brief_editions SET asked_at = ? WHERE slot = ?").run(now, slot.slot);
      const due = slot.slot.slice(-5);
      const tomorrow = zonedStamp(cutoff, zone).slice(0, 10) !== zonedStamp(slot.due_at, zone).slice(0, 10);
      const until = `${tomorrow ? "tomorrow " : ""}${hourMinute(cutoff, zone)}`;
      return {
        slot, cutoff,
        delivery: {
          id: `brief:${slot.slot}`, lane: this.#o.lane, ttlMs: cutoff - now,
          text: `[brief-timer] The ${due} brief is due. Facts: morndo-board brief facts. File it ${now < slot.due_at ? `by ${due}` : "now"}: morndo-board brief file <file>. It counts until ${until}.`,
        },
      };
    }, "immediate");
    if (boundary) this.#o.publish("brief.changed");
    this.#publishDue(now);
    if (!request || this.#o.now() >= request.cutoff || await this.#o.send(request.delivery)) return;
    // A restart after the claim or an uncertain result cannot reopen the slot.
    // Only a confirmed non-send grants a new attempt on the same delivery id.
    const plan = this.#schedule();
    if (plan?.since === prior.since && this.#o.now() < request.cutoff
      && this.#row(request.slot.slot)?.asked_at === now) {
      this.#o.store.saveSetting(SETTING, { ...plan, refused: { slot: request.slot.slot, at: now } });
    }
  }

  #retryAt(row: Edition, plan: Schedule): number {
    return plan.refused?.slot === row.slot && plan.refused.at === row.asked_at
      ? plan.refused.at + MINUTE : Infinity;
  }

  #publishDue(now: number) {
    const changed = this.#o.store.db.prepare(
      "UPDATE brief_editions SET published_at = ? WHERE due_at <= ? AND published_at IS NULL AND sealed_text IS NOT NULL",
    ).run(now, now).changes;
    if (changed) {
      this.#o.publish("brief.changed");
      for (let i = 0; i < changed; i++) this.#o.publish("brief.published");
    }
  }

  nextCheck(): number | null {
    const now = this.#o.now();
    const next = this.#near(now).find(s => s.due_at > now);
    if (!next) return null;
    const boundary = next.due_at - LEAD > now ? next.due_at - LEAD : next.due_at;
    const plan = this.#schedule(), window = this.#filingWindow(now);
    const row = window && this.#row(window.slot.slot);
    if (!plan || !window || row?.sealed_text) return boundary;
    const check = !row || row.asked_at === null ? now + MINUTE : this.#retryAt(row, plan);
    return check > now && check < window.cutoff ? Math.min(check, boundary) : boundary;
  }

  next(): string | null {
    const now = this.#o.now();
    const next = this.#near(now).find(s => s.due_at > now);
    return next ? zonedStamp(next.due_at, safeZone(this.#o.zone())) : null;
  }

  facts() {
    const now = this.#o.now();
    const near = this.#near(now);
    const filing = this.#filingWindow(now)?.slot;
    const slot = filing ?? near.find(s => s.due_at > now);
    const since = slot ? this.#coverage(slot, now) : now - 24 * 60 * MINUTE;
    const facts = this.#o.facts(since, now).sort((a, b) => a.rank - b.rank);
    if (filing) {
      this.#ensure(filing);
      this.#o.store.db.prepare("UPDATE brief_editions SET facts_at = ? WHERE slot = ?").run(now, filing.slot);
    }
    const lines = facts.slice(0, 24).map(({ text, link }) => briefFactLine(text, link));
    return { since: zonedStamp(since, safeZone(this.#o.zone())), slot: slot?.slot ?? null, next: this.next(), lines, more: Math.max(0, facts.length - lines.length) };
  }

  file(raw: string) {
    const now = this.#o.now(), zone = safeZone(this.#o.zone());
    const slot = this.#filingWindow(now)?.slot;
    if (!slot) {
      const near = this.#near(now);
      const next = near.find(s => s.due_at > now);
      const error = next
        ? `No brief is due. The next is at ${hourMinute(next.due_at, zone)}; file it from ${hourMinute(next.due_at - LEAD, zone)}.`
        : "No brief is due. Start the schedule with morndo-board brief start.";
      return { ok: false as const, error };
    }
    const checked = checkBriefCopy(raw);
    if (!checked.ok) return checked;
    const changed = this.#o.store.transaction(() => {
      this.#ensure(slot);
      const row = this.#row(slot.slot)!;
      if (this.#copy(row)?.raw === raw) return false;
      const sealed = this.#o.store.seals.seal(JSON.stringify({ raw, copy: checked.copy }), context(slot.slot));
      const covered = row.facts_at ?? row.asked_at ?? Math.min(now, row.due_at);
      this.#o.store.db.prepare(`UPDATE brief_editions SET sealed_text = ?, quiet = 0, covered_at = ?,
        filed_at = COALESCE(filed_at, ?), updated_at = CASE WHEN filed_at IS NULL THEN NULL ELSE ? END WHERE slot = ?`)
        .run(sealed, covered, now, now, slot.slot);
      return true;
    }, "immediate");
    if (changed && now >= slot.due_at) {
      if (this.#row(slot.slot)?.published_at === null) this.#publishDue(now);
      else this.#o.publish("brief.changed");
    }
    return { ok: true as const, slot: slot.slot, warnings: checked.warnings };
  }

  #copy(row: Edition): { raw?: string; copy: BriefCopy } | null {
    if (!row.sealed_text) return null;
    const value = this.#o.store.seals.reveal(row.sealed_text, context(row.slot));
    try { return JSON.parse(value) as { raw?: string; copy: BriefCopy }; } catch { return null; }
  }

  #view(slot: Slot, archived = false): WrittenBrief {
    const row = this.#row(slot.slot);
    const copy = row && row.due_at <= this.#o.now() ? this.#copy(row)?.copy : undefined;
    const zone = safeZone(this.#o.zone());
    // Keep the original hour in the offset timestamp even if the workspace zone changed.
    const delta = (Date.parse(slot.slot + "Z") - slot.due_at) / MINUTE;
    const offset = `${delta < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(delta) / 60))}:${pad(Math.abs(delta) % 60)}`;
    return {
      slot: slot.slot, dueAt: `${slot.slot}:00${offset}`,
      state: copy ? row?.quiet ? "quiet" : "here" : archived ? "unknown" : "waiting",
      lede: copy?.lede ?? "", blocks: copy?.blocks ?? [],
      filedAt: copy && row?.filed_at != null ? zonedStamp(row.filed_at, zone) : null,
      updatedAt: copy && row?.updated_at != null ? zonedStamp(row.updated_at, zone) : null,
    };
  }

  current(): WrittenBrief | null {
    const plan = this.#schedule();
    if (!plan) return null;
    const now = this.#o.now();
    const slot = this.#near(now).filter(s => s.due_at <= now).at(-1)
      ?? (this.#o.store.db.prepare("SELECT slot, due_at FROM brief_editions WHERE due_at BETWEEN ? AND ? ORDER BY due_at DESC LIMIT 1")
        .get(plan.since, now) as Slot | undefined);
    return slot ? this.#view(slot) : null;
  }

  list(): WrittenBrief[] {
    const now = this.#o.now();
    const current = this.current()?.slot;
    const rows = this.#o.store.db.prepare("SELECT slot, due_at FROM brief_editions WHERE due_at BETWEEN ? AND ? ORDER BY due_at DESC")
      .all(now - KEEP, now) as Slot[];
    return rows.filter(s => s.slot !== current).map(s => this.#view(s, true));
  }

  read(slot: string): WrittenBrief | null {
    const row = this.#row(slot), now = this.#o.now();
    return row && row.due_at <= now && row.due_at >= now - KEEP ? this.#view(row, slot !== this.current()?.slot) : null;
  }

  prune() {
    this.#o.store.pruneBriefEditions(this.#o.now() - KEEP);
  }
}
