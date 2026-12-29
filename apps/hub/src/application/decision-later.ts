import { laterTimes, type DecisionView } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import { log } from "../adapters/log.ts";
import { safeZone } from "@morndo/domain";
import { timeZoneOf } from "./cockpit-views/common.ts";
import type { LaterFor } from "./cockpit-views/decisions.ts";
import type { EscalationView } from "./escalation-service.ts";

type Choice = NonNullable<DecisionView["laterChoices"]>[number]["choice"];
type Row = { ask_id: string; version: string; until_at: number };

/** Presentation state, read only by cockpit views. Its timer never polls or changes the Ask. */
export class DecisionLater {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #seen = new Map<string, string>();
  readonly #store: Store;
  readonly #now: () => number;
  readonly #publishReturns: (rows: readonly Pick<Row, "ask_id" | "version">[]) => void;
  readonly #timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;

  constructor(
    store: Store, now: () => number,
    publishReturns: (rows: readonly Pick<Row, "ask_id" | "version">[]) => void,
    timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = { setTimeout, clearTimeout },
  ) {
    this.#store = store;
    this.#now = now;
    this.#publishReturns = publishReturns;
    this.#timers = timers;
  }

  zone(): string { return safeZone(timeZoneOf(this.#store.setting("time_zone"))); }

  #rows(): Row[] {
    return this.#store.db.prepare("SELECT ask_id, version, until_at FROM decision_later").all() as Row[];
  }

  read(): LaterFor {
    const rows = new Map(this.#rows().map(row => [row.ask_id, row]));
    const now = this.#now();
    return ask => {
      const row = rows.get(ask.id);
      return row?.version === ask.version && row.until_at > now ? row.until_at : null;
    };
  }

  set(ask: EscalationView, choice: Choice): boolean {
    const now = this.#now();
    const until = laterTimes(ask, now, this.zone()).resolve(choice);
    if (until === null) return false;
    this.#store.db.prepare(`INSERT INTO decision_later (ask_id, version, until_at, set_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(ask_id) DO UPDATE SET version = excluded.version,
      until_at = excluded.until_at, set_at = excluded.set_at`).run(ask.id, ask.version, until, now);
    return true;
  }

  remove(id: string): boolean {
    return this.#store.db.prepare("DELETE FROM decision_later WHERE ask_id = ?").run(id).changes > 0;
  }

  reconcile(items: readonly EscalationView[]): void {
    const asks = new Map(items.map(item => [String(item.id), item]));
    const now = this.#now();
    const seen = new Map<string, string>();
    for (const row of this.#rows()) {
      const ask = asks.get(row.ask_id);
      const wasSeen = this.#seen.get(row.ask_id) === row.version;
      if (ask?.version === row.version) {
        if (ask.status !== "open" || ask.decision !== null) this.remove(row.ask_id);
        else if (wasSeen || row.until_at > now) seen.set(row.ask_id, row.version);
      } else if (wasSeen) {
        // A partial first look may have a different version. Once this process has
        // seen the saved version, losing it ends Later.
        this.remove(row.ask_id);
      }
    }
    this.#seen = seen;
    this.#arm();
  }

  #arm(): void {
    this.stop();
    const next = this.#store.db.prepare("SELECT MIN(until_at) AS at FROM decision_later").get() as { at: number | null };
    if (next.at === null) return;
    // Node's timers cap their delay at a signed 32-bit integer. The date picker goes further.
    this.#timer = this.#timers.setTimeout(() => this.#return(), Math.min(2_147_483_647, Math.max(0, next.at - this.#now()))).unref();
  }

  stop(): void { this.#timers.clearTimeout(this.#timer); }

  #return(): void {
    try {
      const returned = this.#store.transaction(() => this.#store.db.prepare(
        "DELETE FROM decision_later WHERE until_at <= ? RETURNING ask_id, version",
      ).all(this.#now()) as Pick<Row, "ask_id" | "version">[], "immediate");
      const visible = returned.filter(row => this.#seen.get(row.ask_id) === row.version);
      for (const row of returned) this.#seen.delete(row.ask_id);
      if (visible.length > 0) this.#publishReturns(visible);
      this.#arm();
    } catch (error) {
      log.error("could not return owner asks", error);
      this.#timer = this.#timers.setTimeout(() => this.#return(), 1000).unref();
    }
  }
}
