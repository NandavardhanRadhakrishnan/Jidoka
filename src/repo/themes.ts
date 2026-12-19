import type { Database } from "bun:sqlite";
import { ThemeSchema, type Theme } from "../domain/theme";

interface ThemeRow {
  id: string;
  name: string;
  data: string;
}

/** A row that no longer parses (hand-edited DB) is treated as absent. The id and name columns always win over `data`. */
function fromRow(row: ThemeRow): Theme | null {
  try {
    const parsed = ThemeSchema.safeParse({ ...JSON.parse(row.data), id: row.id, name: row.name });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function listUserThemes(db: Database): Theme[] {
  const rows = db.query("SELECT id, name, data FROM themes ORDER BY name, id").all() as ThemeRow[];
  return rows.map(fromRow).filter((t): t is Theme => t !== null);
}

export function getUserTheme(db: Database, id: string): Theme | null {
  const row = db.query("SELECT id, name, data FROM themes WHERE id = ?").get(id) as ThemeRow | null;
  return row ? fromRow(row) : null;
}

export function saveUserTheme(db: Database, theme: Theme): Theme {
  db.query(
    `INSERT INTO themes (id, name, data) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, data = excluded.data`,
  ).run(theme.id, theme.name, JSON.stringify({ version: theme.version, tokens: theme.tokens }));
  return theme;
}

export function deleteUserTheme(db: Database, id: string): boolean {
  return db.query("DELETE FROM themes WHERE id = ?").run(id).changes > 0;
}
