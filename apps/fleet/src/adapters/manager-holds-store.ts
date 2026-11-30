// A manager queue hold (the switch), in fleet.db's manager_holds (migration 19). The lane name, the pane's worker
// id when the hold was taken, and when it ends. A fleet that starts again still holds it until that time.
import type Database from "better-sqlite3";

export type HoldRow = { lane: string; workerId: string | null; untilMs: number };

export class ManagerHoldsStore {
  #db: Database.Database;
  constructor(db: Database.Database) { this.#db = db; }

  all(): HoldRow[] {
    const rows = this.#db.prepare("SELECT lane, worker_id, until_ms FROM manager_holds").all() as { lane: string; worker_id: string | null; until_ms: number }[];
    return rows.map(r => ({ lane: r.lane, workerId: r.worker_id, untilMs: r.until_ms }));
  }

  write(lane: string, workerId: string | null, untilMs: number): void {
    this.#db.prepare(`INSERT INTO manager_holds (lane, worker_id, until_ms) VALUES (?, ?, ?)
      ON CONFLICT(lane) DO UPDATE SET worker_id = excluded.worker_id, until_ms = excluded.until_ms`).run(lane, workerId, untilMs);
  }

  remove(lane: string): void {
    this.#db.prepare("DELETE FROM manager_holds WHERE lane = ?").run(lane);
  }
}
