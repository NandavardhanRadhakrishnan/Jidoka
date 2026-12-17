import type { Database } from "bun:sqlite";
import { ThemeSchema, type Theme } from "../domain/theme";

interface ThemeRow {
  id: string;
  name: string;
  data: string;
}

function fromRow(row: ThemeRow): Theme {
  return ThemeSchema.parse({ id: row.id, name: row.name, ...JSON.parse(row.data) });
}

export function listUserThemes(db: Database): Theme[] {
  const rows = db.query("SELECT id, name, data FROM themes ORDER BY name, id").all() as ThemeRow[];
  return rows.map(fromRow);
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
