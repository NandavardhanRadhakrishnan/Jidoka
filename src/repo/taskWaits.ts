import type { Database } from "bun:sqlite";
import type { WaitEnd } from "../domain/rule";
import type { SuspendedRun } from "../rule/executor";

export interface TaskWait {
  taskId: string;
  ruleId: string;
  suspended: SuspendedRun;
  who: string;
  note: string | null;
  wakeAt: string | null;
  endsOn: WaitEnd[];
  startedAt: string;
}

interface Row {
  task_id: string;
  rule_id: string;
  suspended: string;
  wake_at: string | null;
  started_at: string;
}

function toWait(row: Row): TaskWait {
  const suspended = JSON.parse(row.suspended) as SuspendedRun;
  return {
    taskId: row.task_id,
    ruleId: row.rule_id,
    suspended,
    who: suspended.who,
    note: suspended.note ?? null,
    wakeAt: row.wake_at,
    endsOn: suspended.endsOn,
    startedAt: row.started_at,
  };
}

export function insertWait(
  db: Database,
  input: { taskId: string; ruleId: string; suspended: SuspendedRun; startedAt?: string },
): TaskWait {
  const startedAt = input.startedAt ?? new Date().toISOString();
  db.query(
    `INSERT OR REPLACE INTO task_waits (task_id, rule_id, suspended, wake_at, started_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.taskId, input.ruleId, JSON.stringify(input.suspended), input.suspended.wakeAt, startedAt);
  const wait = getWait(db, input.taskId);
  if (!wait) throw new Error(`insertWait: wait for task ${input.taskId} vanished`);
  return wait;
}

export function getWait(db: Database, taskId: string): TaskWait | null {
  const row = db.query("SELECT * FROM task_waits WHERE task_id = ?").get(taskId) as Row | null;
  return row ? toWait(row) : null;
}

export function listDueWaits(db: Database, nowIso: string): TaskWait[] {
  const rows = db
    .query("SELECT * FROM task_waits WHERE wake_at IS NOT NULL AND wake_at <= ? ORDER BY wake_at")
    .all(nowIso) as Row[];
  return rows.map(toWait);
}

/** Read and delete in one transaction, so two callers can never both get the row. */
export function claimWait(db: Database, taskId: string): TaskWait | null {
  return db.transaction((): TaskWait | null => {
    const row = db.query("SELECT * FROM task_waits WHERE task_id = ?").get(taskId) as Row | null;
    if (!row) return null;
    db.query("DELETE FROM task_waits WHERE task_id = ?").run(taskId);
    return toWait(row);
  })();
}

export function deleteWait(db: Database, taskId: string): boolean {
  return db.query("DELETE FROM task_waits WHERE task_id = ?").run(taskId).changes > 0;
}
