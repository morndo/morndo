import type Database from "better-sqlite3";

// ADR-0019 section 11.2: an older build that runs after a rollback writes `cockpit:placement:*` settings, which migration 41
// has already moved and will not move again. At every start the hub folds what it finds into the lane records the way
// that migration does, and removes the settings. It is idempotent, and a placement the record already has stays.
export function foldPlacements(db: Database.Database): void {
  db.transaction(() => {
    const old = "s.key GLOB 'cockpit:placement:session:?*' OR s.key GLOB 'cockpit:placement:window:?*'";
    db.exec(`
      INSERT OR IGNORE INTO lane_records (identity, topic, module)
      SELECT substr(s.key, length('cockpit:placement:') + 1), t.id, t.module
      FROM settings s
      JOIN topics t ON t.id = CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$') END
      WHERE ${old};

      UPDATE lane_records SET topic = (
        SELECT t.id FROM settings s JOIN topics t ON t.id = CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$') END
        WHERE s.key = 'cockpit:placement:' || lane_records.identity AND t.module = lane_records.module
      )
      WHERE topic IS NULL AND EXISTS (
        SELECT 1 FROM settings s JOIN topics t ON t.id = CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$') END
        WHERE s.key = 'cockpit:placement:' || lane_records.identity AND t.module = lane_records.module
      );

      DELETE FROM settings WHERE key GLOB 'cockpit:placement:session:?*' OR key GLOB 'cockpit:placement:window:?*';
    `);
  }).immediate();
}
