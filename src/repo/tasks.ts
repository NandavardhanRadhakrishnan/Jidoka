import type { Database } from "bun:sqlite";
import type { ChainStep, NewTask, Task, TaskPatch } from "../domain/task";
import { recordAudit } from "./audit";

interface Row {
  id: string;
  source_id: string;
  external_id: string;
  url: string | null;
  title: string;
  body: string;
  metadata: string;
  type_id: string | null;
  type_candidates: string | null;
  state: string;
  assignee: string | null;
  assignee_person_id: string | null;
  deadline: string | null;
  priority: string;
  dedup_candidate_id: string | null;
  context: string;
  parent_id: string | null;
  chain_step: string | null;
  chain_rule_id: string | null;
  created_at: string;
  updated_at: string;
}

function toTask(row: Row): Task {
  return {
    id: row.id,
    sourceId: row.source_id,
    externalId: row.external_id,
    url: row.url,
    title: row.title,
    body: row.body,
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    typeId: row.type_id,
    typeCandidates: row.type_candidates
      ? (JSON.parse(row.type_candidates) as string[])
      : null,
    state: row.state as Task["state"],
    assignee: row.assignee as Task["assignee"],
    assigneePersonId: row.assignee_person_id,
    deadline: row.deadline,
    priority: row.priority as Task["priority"],
    dedupCandidateId: row.dedup_candidate_id,
    context: JSON.parse(row.context) as Record<string, unknown>,
    parentId: row.parent_id,
    chainStep: row.chain_step ? (JSON.parse(row.chain_step) as ChainStep) : null,
    chainRuleId: row.chain_rule_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function insertTask(db: Database, input: NewTask): Task {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  db.query(
    `INSERT INTO tasks (id, source_id, external_id, url, title, body, metadata,
                        type_id, type_candidates, state, assignee, context, parent_id, chain_step,
                        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.sourceId,
    input.externalId,
    input.url ?? null,
    input.title,
    input.body,
    JSON.stringify(input.metadata ?? {}),
    input.typeId ?? null,
    input.state ?? "ingested",
    JSON.stringify(input.context ?? {}),
    input.parentId ?? null,
    input.chainStep ? JSON.stringify(input.chainStep) : null,
    now,
    now,
  );
  const task = getTask(db, id);
  if (!task) throw new Error(`insertTask: task ${id} vanished`);
  recordAudit(db, {
    kind: "ingested",
    actor: "system",
    taskId: id,
    data: { sourceId: input.sourceId, externalId: input.externalId, title: input.title },
  });
  return task;
}

export function getTask(db: Database, id: string): Task | null {
  const row = db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Row | null;
  return row ? toTask(row) : null;
}

export function listTasks(db: Database): Task[] {
  const rows = db
    .query("SELECT * FROM tasks ORDER BY created_at DESC")
    .all() as Row[];
  return rows.map(toTask);
}

export function findTaskBySource(
  db: Database,
  sourceId: string,
  externalId: string,
): Task | null {
  const row = db
    .query("SELECT * FROM tasks WHERE source_id = ? AND external_id = ?")
    .get(sourceId, externalId) as Row | null;
  return row ? toTask(row) : null;
}

export function updateTask(db: Database, id: string, patch: TaskPatch): Task {
  const current = getTask(db, id);
  if (!current) throw new Error(`updateTask: unknown task ${id}`);
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  db.query(
    `UPDATE tasks SET state = ?, type_id = ?, type_candidates = ?, assignee = ?,
                      deadline = ?, priority = ?, dedup_candidate_id = ?, context = ?,
                      title = ?, body = ?, url = ?, metadata = ?, chain_rule_id = ?,
                      assignee_person_id = ?, updated_at = ? WHERE id = ?`,
  ).run(
    next.state,
    next.typeId,
    next.typeCandidates ? JSON.stringify(next.typeCandidates) : null,
    next.assignee,
    next.deadline,
    next.priority,
    next.dedupCandidateId,
    JSON.stringify(next.context),
    next.title,
    next.body,
    next.url,
    JSON.stringify(next.metadata),
    next.chainRuleId,
    next.assigneePersonId,
    next.updatedAt,
    id,
  );
  // Recorded here rather than at each call site so no path that moves a task
  // can skip the trail — the orchestrator adds the intent (who/why) separately.
  if (next.state !== current.state) {
    recordAudit(db, {
      kind: "state_changed",
      actor: "system",
      taskId: id,
      typeId: next.typeId,
      data: { from: current.state, to: next.state, assignee: next.assignee },
    });
  }
  return next;
}

export function listChildren(db: Database, parentId: string): Task[] {
  const rows = db
    .query("SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at, rowid")
    .all(parentId) as Row[];
  return rows.map(toTask);
}

export function deleteTask(db: Database, id: string): void {
  db.query("DELETE FROM tasks WHERE id = ?").run(id);
}
