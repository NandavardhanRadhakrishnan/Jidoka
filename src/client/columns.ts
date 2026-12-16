import type { Task, TaskState } from "../domain/task";
import type { Priority } from "../domain/priority";

export type LaneKey = "needs" | "running" | "waiting" | "settled";

export const LANE_OF: Record<TaskState, LaneKey> = {
  needs_type_confirmation: "needs",
  needs_onboarding: "needs",
  needs_dedup_confirmation: "needs",
  assigned_human: "needs",
  chain_stopped: "needs",
  ingested: "running",
  processing: "running",
  assigned_ai: "running",
  waiting: "waiting",
  done: "settled",
  failed: "settled",
  dismissed: "settled",
};

export const LANES: { key: LaneKey; label: string; sub: string }[] = [
  { key: "needs", label: "Needs you", sub: "blocked on a person" },
  { key: "running", label: "Running itself", sub: "rules at work" },
  { key: "waiting", label: "Waiting", sub: "on someone else or a date" },
  { key: "settled", label: "Settled", sub: "closed or failed" },
];

export function groupByLane(tasks: Task[]): Record<LaneKey, Task[]> {
  const grouped: Record<LaneKey, Task[]> = { needs: [], running: [], waiting: [], settled: [] };
  for (const task of tasks) grouped[LANE_OF[task.state]].push(task);
  return grouped;
}

export const STATE_LABEL: Record<TaskState, string> = {
  ingested: "ingested",
  needs_type_confirmation: "needs type confirmation",
  needs_onboarding: "needs onboarding",
  needs_dedup_confirmation: "possible duplicate",
  processing: "processing",
  assigned_ai: "assigned to AI",
  assigned_human: "assigned to human",
  waiting: "waiting",
  chain_stopped: "chain stopped",
  done: "done",
  failed: "failed",
  dismissed: "not relevant",
};

/** Keeps only tasks created on or after `from` and on or before `to` (both yyyy-mm-dd, either end optional). */
export function filterByDateRange(tasks: Task[], from: string, to: string): Task[] {
  if (!from && !to) return tasks;
  const fromMs = from ? new Date(from).getTime() : -Infinity;
  // `to` is a date with no time component; treat it as through the end of that day.
  const toMs = to ? new Date(to).getTime() + 24 * 60 * 60 * 1000 : Infinity;
  return tasks.filter((task) => {
    const createdMs = new Date(task.createdAt).getTime();
    return createdMs >= fromMs && createdMs < toMs;
  });
}

/** Whole days from today to a yyyy-mm-dd deadline; negative when overdue. */
export function daysUntil(deadline: string): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(`${deadline}T00:00:00`);
  return Math.round((due.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
}

/** Label + CSS tone for how urgent a deadline is, from days remaining (negative = overdue). */
export function deadlineUrgency(daysLeft: number): { label: string; cls: string } {
  if (daysLeft < 0) return { label: `${Math.abs(daysLeft)}d overdue`, cls: "deadline-overdue" };
  if (daysLeft === 0) return { label: "due today", cls: "deadline-today" };
  if (daysLeft <= 2) return { label: `${daysLeft}d left`, cls: "deadline-soon" };
  return { label: `${daysLeft}d left`, cls: "deadline-later" };
}

export function taskAge(createdAt: string): string {
  const ms = Date.now() - new Date(createdAt).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Badge for a task's priority; null for "normal", so only the exceptions draw the eye. */
export function priorityBadge(priority: Priority): { label: string; cls: string } | null {
  if (priority === "normal") return null;
  return { label: priority, cls: `priority-${priority}` };
}

/** How a wait's wake time reads on a card: "due in 3d", "overdue by 5h", or "until someone acts" with no timer. */
export function waitDueLabel(wakeAt: string | null, nowMs: number): { label: string; overdue: boolean } {
  const wakeMs = wakeAt === null ? NaN : new Date(wakeAt).getTime();
  if (Number.isNaN(wakeMs)) return { label: "until someone acts", overdue: false };
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const diff = wakeMs - nowMs;
  if (diff >= 0) {
    // Ahead: round up, so "due in 2h" never understates how long is left.
    if (diff >= DAY) return { label: `due in ${Math.ceil(diff / DAY)}d`, overdue: false };
    if (diff >= HOUR) return { label: `due in ${Math.ceil(diff / HOUR)}h`, overdue: false };
    return { label: `due in ${Math.max(1, Math.ceil(diff / MIN))}m`, overdue: false };
  }
  // Past: round down to the largest whole unit, with a one-minute floor.
  const late = -diff;
  if (late >= DAY) return { label: `overdue by ${Math.floor(late / DAY)}d`, overdue: true };
  if (late >= HOUR) return { label: `overdue by ${Math.floor(late / HOUR)}h`, overdue: true };
  return { label: `overdue by ${Math.max(1, Math.floor(late / MIN))}m`, overdue: true };
}

export interface ContextWait {
  who: string;
  note: string | null;
  wakeAt: string | null;
  endsOn: ("reply" | "human")[];
}

/** The wait the orchestrator mirrors into `task.context.wait`; null when absent or malformed. */
export function readContextWait(context: Record<string, unknown>): ContextWait | null {
  const raw = context.wait;
  if (typeof raw !== "object" || raw === null) return null;
  const w = raw as Record<string, unknown>;
  if (typeof w.who !== "string") return null;
  return {
    who: w.who,
    note: typeof w.note === "string" && w.note ? w.note : null,
    wakeAt: typeof w.wakeAt === "string" ? w.wakeAt : null,
    endsOn: Array.isArray(w.endsOn) ? w.endsOn.filter((e): e is "reply" | "human" => e === "reply" || e === "human") : [],
  };
}

/** Whether the drawer shows the task's prepared handoff (drafts, links,
 *  commands): while it is a person's to do, and while it waits, since a draft
 *  prepared before a wait stays editable and sendable during it. */
export function showsHandoff<T>(state: TaskState, targets: T[] | null): targets is T[] {
  return (state === "assigned_human" || state === "waiting") && targets !== null && targets.length > 0;
}

export interface ChainProgress {
  index: number;
  total: number;
  childTaskId: string;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Where a waiting chain parent is: `context.wait.chain`; null when absent or malformed. */
export function readChainProgress(context: Record<string, unknown>): ChainProgress | null {
  const wait = context.wait;
  if (typeof wait !== "object" || wait === null) return null;
  const c = (wait as Record<string, unknown>).chain;
  if (typeof c !== "object" || c === null) return null;
  const { index, total, childTaskId } = c as Record<string, unknown>;
  if (!isNum(index) || !isNum(total) || typeof childTaskId !== "string") return null;
  return { index, total, childTaskId };
}

export interface ChainStop {
  stepId: string;
  index: number;
  total: number;
  title: string;
  reason: string;
}

/** Why a chain stopped: `context.chainStop`; null when absent or malformed. */
export function readChainStop(context: Record<string, unknown>): ChainStop | null {
  const raw = context.chainStop;
  if (typeof raw !== "object" || raw === null) return null;
  const { stepId, index, total, title, reason } = raw as Record<string, unknown>;
  if (typeof stepId !== "string" || !isNum(index) || !isNum(total) || typeof title !== "string" || typeof reason !== "string") return null;
  return { stepId, index, total, title, reason };
}

/** "part of <parent title> · step i of n" for a chain child whose parent is on the board. */
export function chainTag(task: Task, tasks: Task[]): { label: string; parentId: string } | null {
  if (!task.parentId) return null;
  const parent = tasks.find((t) => t.id === task.parentId);
  if (!parent) return null;
  const step = task.chainStep ? ` · step ${task.chainStep.index} of ${task.chainStep.total}` : "";
  return { label: `part of ${parent.title}${step}`, parentId: parent.id };
}
