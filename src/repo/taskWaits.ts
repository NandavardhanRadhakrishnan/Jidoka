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
  childTaskId: string | null;
  attempt: number;
  stoppedReason: string | null;
}

interface Row {
  task_id: string;
  rule_id: string;
  suspended: string;
  wake_at: string | null;
  started_at: string;
  child_task_id: string | null;
  attempt: number;
  stopped_reason: string | null;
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
    childTaskId: row.child_task_id,
    attempt: row.attempt,
    stoppedReason: row.stopped_reason,
  };
}

export function insertWait(
  db: Database,
  input: { taskId: string; ruleId: string; suspended: SuspendedRun;
    startedAt?: string;
    childTaskId?: string | null;
    attempt?: number;
  },
): TaskWait {
  const startedAt = input.startedAt ?? new Date().toISOString();
  db.query(
    `INSERT OR REPLACE INTO task_waits (task_id, rule_id, suspended, wake_at, started_at, child_task_id, attempt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.taskId,
    input.ruleId,
    JSON.stringify(input.suspended),
    input.suspended.wakeAt,
    startedAt,
    input.childTaskId ?? null,
    input.attempt ?? 1,
  );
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

export function markWaitStopped(db: Database, taskId: string, reason: string): void {
  db.query("UPDATE task_waits SET stopped_reason = ? WHERE task_id = ?").run(reason, taskId);
}

/** Points a stopped wait at a fresh child attempt and clears the stop. */
export function restartWait(db: Database, taskId: string, childTaskId: string, attempt: number): void {
  db.query(
    "UPDATE task_waits SET child_task_id = ?, attempt = ?, stopped_reason = NULL WHERE task_id = ?",
  ).run(childTaskId, attempt, taskId);
}

export function findWaitByChild(db: Database, childTaskId: string): TaskWait | null {
  const row = db.query("SELECT * FROM task_waits WHERE child_task_id = ?").get(childTaskId) as Row | null;
  return row ? toWait(row) : null;
}

export function listWaitsWithChildren(db: Database): TaskWait[] {
  const rows = db
    .query("SELECT * FROM task_waits WHERE child_task_id IS NOT NULL ORDER BY started_at")
    .all() as Row[];
  return rows.map(toWait);
}
