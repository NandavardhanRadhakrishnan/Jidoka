import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";

test("migrate creates the rules table and drops the old pipelines table", () => {
  const db = openDb(":memory:");
  db.query("CREATE TABLE pipelines (id TEXT)").run();
  migrate(db);

  const names = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => (row as { name: string }).name);

  expect(names).toContain("rules");
  expect(names).not.toContain("pipelines");
});

test("migrate can run twice against the same database without erroring", () => {
  const db = openDb(":memory:");
  migrate(db);

  expect(() => migrate(db)).not.toThrow();
});

test("roster tables and indexes exist and migrate() re-runs cleanly", () => {
  const db = openDb(":memory:");
  migrate(db);
  migrate(db);
  const names = (
    db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[]
  ).map((r) => r.name);
  for (const name of [
    "orgs",
    "orgs_one_home",
    "org_domains",
    "people",
    "people_one_self",
    "person_identities",
    "task_participants",
    "task_participants_source",
    "task_participants_human",
    "task_participants_identity",
  ]) {
    expect(names).toContain(name);
  }
});

test("source item, poll log and horizon tables and indexes exist and migrate() re-runs cleanly", () => {
  const db = openDb(":memory:");
  migrate(db);
  migrate(db);
  const names = (
    db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[]
  ).map((r) => r.name);
  for (const name of ["source_items", "source_items_thread", "source_items_task", "source_polls", "source_polls_source", "source_horizons"]) {
    expect(names).toContain(name);
  }
});

test("migrate drops the cursor and merged-item tables of the old polling contract", () => {
  const db = openDb(":memory:");
  migrate(db);
  migrate(db);
  const names = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    (r) => r.name,
  );
  expect(names).not.toContain("source_state");
  expect(names).not.toContain("merged_source_items");
});

test("task_waits table and wake_at index exist and migrate() re-runs cleanly", () => {
  const db = openDb(":memory:");
  migrate(db);
  migrate(db);
  const names = (
    db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[]
  ).map((r) => r.name);
  expect(names).toContain("task_waits");
  expect(names).toContain("task_waits_wake");
});

test("chain columns exist, rules.type_id is nullable, and migrate is idempotent", () => {
  const db = openDb(":memory:");
  migrate(db);
  migrate(db);
  const cols = (t: string) =>
    (db.query(`PRAGMA table_info(${t})`).all() as { name: string; notnull: number }[]);
  const names = (t: string) => cols(t).map((c) => c.name);
  expect(names("tasks")).toEqual(expect.arrayContaining(["parent_id", "chain_step", "chain_rule_id"]));
  expect(names("task_waits")).toEqual(expect.arrayContaining(["child_task_id", "attempt", "stopped_reason"]));
  expect(names("rules")).toContain("owner_task_id");
  expect(cols("rules").find((c) => c.name === "type_id")?.notnull).toBe(0);
});

test("an old-shape rules row survives the rebuild", () => {
  const db = openDb(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`CREATE TABLE task_types (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
    examples TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE rules (id TEXT PRIMARY KEY, type_id TEXT NOT NULL REFERENCES task_types(id) ON DELETE CASCADE,
    version INTEGER NOT NULL, status TEXT NOT NULL, definition TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (type_id, version))`);
  db.exec(`INSERT INTO task_types VALUES ('ty','n','d','[]','active','x','x')`);
  db.exec(`INSERT INTO rules VALUES ('r1','ty',1,'active','{"steps":[{"id":"s","type":"assign","to":"human"}]}','x')`);
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  const row = db.query("SELECT * FROM rules WHERE id = 'r1'").get() as Record<string, unknown>;
  expect(row.type_id).toBe("ty");
  expect(row.owner_task_id).toBeNull();
  expect(row.version).toBe(1);
});
