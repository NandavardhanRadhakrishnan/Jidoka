import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import { listUserThemes, getUserTheme, saveUserTheme, deleteUserTheme } from "../../src/repo/themes";
import { getSettings, saveSettings } from "../../src/repo/settings";
import type { Theme } from "../../src/domain/theme";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

const theme = (id: string, name: string, accent: string): Theme => ({
  id,
  name,
  version: 1,
  tokens: { "--color-accent": accent },
});

test("saves, lists, reads and deletes a user theme", () => {
  const db = freshDb();
  const t = theme("t1", "Mine", "#112233");
  expect(saveUserTheme(db, t)).toEqual(t);
  expect(listUserThemes(db)).toEqual([t]);
  expect(getUserTheme(db, "t1")).toEqual(t);
  expect(getUserTheme(db, "nope")).toBeNull();
  expect(deleteUserTheme(db, "t1")).toBe(true);
  expect(deleteUserTheme(db, "t1")).toBe(false);
  expect(listUserThemes(db)).toEqual([]);
});

test("the id and name columns win over id/name inside a hand-edited data blob", () => {
  const db = freshDb();
  db.query("INSERT INTO themes (id, name, data) VALUES (?, ?, ?)").run(
    "col-id",
    "Column name",
    JSON.stringify({ id: "data-id", name: "Data name", version: 1, tokens: { "--color-accent": "#112233" } }),
  );
  const expected: Theme = { id: "col-id", name: "Column name", version: 1, tokens: { "--color-accent": "#112233" } };
  expect(getUserTheme(db, "col-id")).toEqual(expected);
  expect(listUserThemes(db)).toEqual([expected]);
  expect(getUserTheme(db, "data-id")).toBeNull();
});

test("corrupt stored rows are skipped by list and null from get", () => {
  const db = openDb(":memory:");
  migrate(db);
  saveUserTheme(db, { id: "ok", name: "Ok", version: 1, tokens: {} });
  db.query("INSERT INTO themes (id, name, data) VALUES ('bad', 'Bad', 'not json')").run();
  db.query("INSERT INTO themes (id, name, data) VALUES ('bad2', 'Bad2', '{\"version\":2}')").run();
  expect(listUserThemes(db).map((t) => t.id)).toEqual(["ok"]);
  expect(getUserTheme(db, "bad")).toBeNull();
  expect(getUserTheme(db, "bad2")).toBeNull();
});

test("saving the same id replaces the theme", () => {
  const db = freshDb();
  saveUserTheme(db, theme("t1", "One", "#111111"));
  saveUserTheme(db, theme("t1", "Two", "#222222"));
  const all = listUserThemes(db);
  expect(all).toHaveLength(1);
  expect(all[0]!.name).toBe("Two");
  expect(all[0]!.tokens["--color-accent"]).toBe("#222222");
});

test("activeThemeId round-trips through saveSettings/getSettings", () => {
  const db = freshDb();
  saveSettings(db, { activeThemeId: "t1" });
  expect(getSettings(db).activeThemeId).toBe("t1");
  saveSettings(db, { pollIntervalMs: 5000 });
  expect(getSettings(db).activeThemeId).toBe("t1");
});
