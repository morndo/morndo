import type { OverviewVersion, OverviewView } from "@morndo/cockpit-api";
import type { Store } from "./store.ts";

const HISTORY_LIMIT = 50;
const TABLE = "overview_sheets";
const context = (version: number) => ({ table: TABLE, row: String(version), column: "sheet" });

export class OverviewStore {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  read(): OverviewView {
    const row = this.#store.db.prepare("SELECT version, sheet FROM overview_sheets ORDER BY version DESC LIMIT 1")
      .get() as { version: number; sheet: string } | undefined;
    if (!row) return { sheet: null };
    const sheet = this.#store.seals.open(row.sheet, context(row.version));
    return { version: row.version, sheet: JSON.parse(sheet) as OverviewView["sheet"] };
  }

  version(): number {
    const row = this.#store.db.prepare("SELECT version FROM overview_sheets ORDER BY version DESC LIMIT 1")
      .get() as OverviewVersion | undefined;
    return row?.version ?? 0;
  }

  put(expectedVersion: number, sheet: string): (OverviewVersion & { previous: OverviewView["sheet"] }) | null {
    const { db, seals } = this.#store;
    return db.transaction(() => {
      const current = this.version();
      if (current !== expectedVersion) return null;
      const previous = this.read().sheet;
      const version = current + 1;
      db.prepare("INSERT INTO overview_sheets (version, sheet) VALUES (?, ?)").run(version, seals.seal(sheet, context(version)));
      db.prepare("DELETE FROM overview_sheets WHERE version <= ?").run(version - HISTORY_LIMIT);
      return { version, previous };
    }).immediate();
  }
}
