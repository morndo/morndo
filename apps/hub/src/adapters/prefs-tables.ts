// A reader's own view state in SQLite (ADR-0050, H39): preferences by person and scope, pins by person and module, and the
// pages last opened by person and module. Nothing here knows what a preference means; application/cockpit-prefs.ts does.
// None of it is sealed: it holds choices (a theme, a width, a pin id) and page ids, never text a person wrote.
import type { ModuleId } from "@morndo/cockpit-api";
import type { Store } from "./store.ts";

/** How many recent pages are kept per person and module (RecentView's `items` holds up to six). */
export const RECENT_KEPT = 6;

export type VisitedPage = { kind: string; id: string | null; at: number };

type PrefRow = { key: string; value: string };

export class PrefsTables {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  /** The values stored for a person in one scope: '' (their own), `device:<id>` or `module:<id>`. A value that does not parse is left out. */
  read(person: string, scope: string): Record<string, unknown> {
    const rows = this.#store.db.prepare("SELECT key, value FROM cockpit_prefs WHERE person = ? AND scope = ?").all(person, scope) as PrefRow[];
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      try { out[row.key] = JSON.parse(row.value) as unknown; } catch { /* a value this hub did not write is the default */ }
    }
    return out;
  }

  /** Sets some keys of a scope and drops others, in the caller's transaction when it has one. */
  write(person: string, scope: string, set: Record<string, unknown>, drop: readonly string[] = []): void {
    const put = this.#store.db.prepare(`INSERT INTO cockpit_prefs (person, scope, key, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(person, scope, key) DO UPDATE SET value = excluded.value`);
    for (const [key, value] of Object.entries(set)) put.run(person, scope, key, JSON.stringify(value));
    const remove = this.#store.db.prepare("DELETE FROM cockpit_prefs WHERE person = ? AND scope = ? AND key = ?");
    for (const key of drop) remove.run(person, scope, key);
  }

  /**
   * A device's layout, written as the newest of the person's devices. A person keeps at most `limit` device layouts: a
   * layout for one more replaces the one written longest ago. Rows are rewritten rather than updated, so the highest rowid
   * of a scope is when it was last written.
   */
  writeDevice(person: string, device: string, layout: Record<string, unknown>, limit: number): void {
    const db = this.#store.db;
    const scope = `device:${device}`;
    db.prepare("DELETE FROM cockpit_prefs WHERE person = ? AND scope = ?").run(person, scope);
    this.write(person, scope, layout);
    const scopes = db.prepare("SELECT scope FROM cockpit_prefs WHERE person = ? AND scope LIKE 'device:%' GROUP BY scope ORDER BY MAX(rowid) DESC")
      .all(person) as { scope: string }[];
    for (const old of scopes.slice(limit)) db.prepare("DELETE FROM cockpit_prefs WHERE person = ? AND scope = ?").run(person, old.scope);
  }

  /** The pins in the order chosen, or null while the person has never changed this module's pins (they start with the page pins). */
  pins(person: string, module: ModuleId): string[] | null {
    if (this.read(person, `module:${module}`).pins !== true) return null;
    const rows = this.#store.db.prepare("SELECT pin_id FROM cockpit_pins WHERE person = ? AND module = ? ORDER BY position").all(person, module) as { pin_id: string }[];
    return rows.map(row => row.pin_id);
  }

  /** Replaces the list. An empty list is a choice: it is kept as empty, not as the start. */
  savePins(person: string, module: ModuleId, ids: readonly string[]): void {
    this.#store.db.prepare("DELETE FROM cockpit_pins WHERE person = ? AND module = ?").run(person, module);
    const put = this.#store.db.prepare("INSERT INTO cockpit_pins (person, module, pin_id, position) VALUES (?, ?, ?, ?)");
    ids.forEach((id, position) => put.run(person, module, id, position));
    this.write(person, `module:${module}`, { pins: true });
  }

  /** The pages last opened, newest first. */
  recent(person: string, module: ModuleId): VisitedPage[] {
    const rows = this.#store.db.prepare("SELECT kind, target_id, at FROM cockpit_recent WHERE person = ? AND module = ? ORDER BY rowid DESC")
      .all(person, module) as { kind: string; target_id: string; at: number }[];
    return rows.map(row => ({ kind: row.kind, id: row.target_id === "" ? null : row.target_id, at: row.at }));
  }

  /** The page moves to the front (the newest has the highest rowid, whatever the clock did); only the newest six stay. */
  visit(person: string, module: ModuleId, kind: string, id: string | null, at: number): void {
    const db = this.#store.db;
    db.prepare("DELETE FROM cockpit_recent WHERE person = ? AND module = ? AND kind = ? AND target_id = ?").run(person, module, kind, id ?? "");
    db.prepare("INSERT INTO cockpit_recent (person, module, kind, target_id, at) VALUES (?, ?, ?, ?, ?)").run(person, module, kind, id ?? "", at);
    db.prepare(`DELETE FROM cockpit_recent WHERE person = ? AND module = ? AND rowid NOT IN
      (SELECT rowid FROM cockpit_recent WHERE person = ? AND module = ? ORDER BY rowid DESC LIMIT ${RECENT_KEPT})`).run(person, module, person, module);
  }
}
