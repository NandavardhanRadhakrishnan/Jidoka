import { Database } from "bun:sqlite";
import { MIGRATIONS } from "./migrations";

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export function migrate(db: Database): void {
  for (const sql of MIGRATIONS) {
    try {
      db.exec(sql);
    } catch (error) {
      // ALTER TABLE ADD COLUMN has no IF NOT EXISTS in SQLite, and MIGRATIONS
      // re-runs on every startup against the same file, so a column added in
      // an earlier run throws here every time after.
      const duplicateColumn = error instanceof Error && /duplicate column name/i.test(error.message);
      if (!duplicateColumn) throw error;
    }
  }
  rebuildRulesForChains(db);
}

/**
 * One-off chain rules have no type, so rules.type_id must become nullable and
 * gain owner_task_id. SQLite cannot drop NOT NULL, and MIGRATIONS re-runs on
 * every start, so the rebuild is code guarded by the missing column.
 */
function rebuildRulesForChains(db: Database): void {
  const cols = db.query("PRAGMA table_info(rules)").all() as { name: string }[];
  if (cols.length === 0 || cols.some((c) => c.name === "owner_task_id")) return;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE rules_new (
        id TEXT PRIMARY KEY,
        type_id TEXT REFERENCES task_types(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        definition TEXT NOT NULL,
        created_at TEXT NOT NULL,
        owner_task_id TEXT,
        UNIQUE (type_id, version)
      )`);
      db.exec(`INSERT INTO rules_new (id, type_id, version, status, definition, created_at)
               SELECT id, type_id, version, status, definition, created_at FROM rules`);
      db.exec("DROP TABLE rules");
      db.exec("ALTER TABLE rules_new RENAME TO rules");
    })();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export type { Database };
