import { fieldError, type OverviewSheet, type OverviewVersion, type OverviewView } from "@morndo/cockpit-api";
import { log } from "./log.ts";
import type { Store } from "./store.ts";

const HISTORY_LIMIT = 50;
const TABLE = "overview_sheets";
const context = (version: number) => ({ table: TABLE, row: String(version), column: "sheet" });

export class OverviewStore {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  // Keep the version of the exact row that failed, even if another writer repairs it.
  latest(): OverviewView | OverviewVersion | null {
    let row: { version: number; sheet: string } | undefined;
    try {
      row = this.#store.db.prepare("SELECT version, sheet FROM overview_sheets ORDER BY version DESC LIMIT 1")
        .get() as typeof row;
      if (!row) return { sheet: null };
      const sheet: unknown = JSON.parse(this.#store.seals.open(row.sheet, context(row.version)));
      if (!fieldError("OverviewSheet", sheet)) return { version: row.version, sheet: sheet as OverviewSheet };
    } catch { /* Parser errors can include the sheet itself. */ }
    log.warn("Could not read the latest overview sheet.");
    return row ? { version: row.version } : null;
  }

  read(): OverviewView | null {
    const latest = this.latest();
    return latest && "sheet" in latest ? latest : null;
  }

  version(): number {
    const row = this.#store.db.prepare("SELECT version FROM overview_sheets ORDER BY version DESC LIMIT 1")
      .get() as OverviewVersion | undefined;
    return row?.version ?? 0;
  }

  put(expectedVersion: number, sheet: string): (OverviewVersion & { previous: OverviewView | null }) | null {
    const { db, seals } = this.#store;
    return db.transaction(() => {
      const current = this.version();
      if (current !== expectedVersion) return null;
      const previous = this.read();
      const version = current + 1;
      db.prepare("INSERT INTO overview_sheets (version, sheet) VALUES (?, ?)").run(version, seals.seal(sheet, context(version)));
      db.prepare("DELETE FROM overview_sheets WHERE version <= ?").run(version - HISTORY_LIMIT);
      return { version, previous };
    }).immediate();
  }
}
