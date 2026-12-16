import type { Database } from "bun:sqlite";
import type { NewRule, Rule } from "../domain/rule";
import { RuleDefinitionSchema } from "../domain/rule";

interface Row {
  id: string;
  type_id: string | null;
  owner_task_id: string | null;
  version: number;
  status: string;
  definition: string;
  created_at: string;
}

function toRule(row: Row): Rule {
  return {
    id: row.id,
    typeId: row.type_id,
    ownerTaskId: row.owner_task_id,
    version: row.version,
    status: row.status as Rule["status"],
    definition: RuleDefinitionSchema.parse(JSON.parse(row.definition)),
    createdAt: row.created_at,
  };
}

export function insertRule(db: Database, input: NewRule): Rule {
  const id = crypto.randomUUID();
  const typeId = input.typeId ?? null;
  const row = typeId
    ? (db.query("SELECT COALESCE(MAX(version), 0) AS v FROM rules WHERE type_id = ?").get(typeId) as { v: number })
    : { v: 0 };
  // A one-off rule has no review step: it is born active at version 1.
  const status = typeId ? "draft" : "active";
  db.query(
    `INSERT INTO rules (id, type_id, owner_task_id, version, status, definition, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    typeId,
    input.ownerTaskId ?? null,
    row.v + 1,
    status,
    JSON.stringify(input.definition),
    new Date().toISOString(),
  );
  const rule = getRule(db, id);
  if (!rule) throw new Error(`insertRule: rule ${id} vanished`);
  return rule;
}

export function getRule(db: Database, id: string): Rule | null {
  const row = db.query("SELECT * FROM rules WHERE id = ?").get(id) as Row | null;
  return row ? toRule(row) : null;
}

export function getOwnedRule(db: Database, taskId: string): Rule | null {
  const row = db.query("SELECT * FROM rules WHERE owner_task_id = ?").get(taskId) as Row | null;
  return row ? toRule(row) : null;
}

/** Promotes a one-off rule into a type's history as its next version. */
export function attachRuleToType(db: Database, ruleId: string, typeId: string): Rule {
  db.transaction(() => {
    const row = db
      .query("SELECT COALESCE(MAX(version), 0) AS v FROM rules WHERE type_id = ?")
      .get(typeId) as { v: number };
    const res = db
      .query("UPDATE rules SET type_id = ?, owner_task_id = NULL, version = ? WHERE id = ?")
      .run(typeId, row.v + 1, ruleId);
    if (res.changes === 0) throw new Error(`attachRuleToType: unknown rule ${ruleId}`);
  })();
  const rule = getRule(db, ruleId);
  if (!rule) throw new Error(`attachRuleToType: rule ${ruleId} vanished`);
  return rule;
}

export function getActiveRule(db: Database, typeId: string): Rule | null {
  const row = db
    .query("SELECT * FROM rules WHERE type_id = ? AND status = 'active'")
    .get(typeId) as Row | null;
  return row ? toRule(row) : null;
}

export function listRules(db: Database, typeId: string): Rule[] {
  const rows = db
    .query("SELECT * FROM rules WHERE type_id = ? ORDER BY version")
    .all(typeId) as Row[];
  return rows.map(toRule);
}

export function activateRule(db: Database, id: string): Rule {
  const rule = getRule(db, id);
  if (!rule) throw new Error(`activateRule: unknown rule ${id}`);
  if (rule.typeId === null) return rule;
  db.transaction(() => {
    db.query(
      "UPDATE rules SET status = 'superseded' WHERE type_id = ? AND status = 'active'",
    ).run(rule.typeId);
    db.query("UPDATE rules SET status = 'active' WHERE id = ?").run(id);
  })();
  return { ...rule, status: "active" };
}
