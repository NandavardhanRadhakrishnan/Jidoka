import type { Priority } from "./priority";

export type TaskState =
  | "ingested"
  | "needs_type_confirmation"
  | "needs_onboarding"
  | "needs_dedup_confirmation"
  | "processing"
  | "assigned_ai"
  | "assigned_human"
  | "waiting"
  | "done"
  | "failed"
  /** A chain step failed and the parent is waiting on a human to retry, skip or abandon. */
  | "chain_stopped"
  /** Triage judged the item doesn't need the connected user at all. */
  | "dismissed";

export type Assignee = "ai" | "human";

export interface ChainStep {
  stepId: string;
  index: number;
  total: number;
  attempt: number;
  needsResult: boolean;
}

export interface Task {
  id: string;
  sourceId: string;
  externalId: string;
  url: string | null;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
  typeId: string | null;
  typeCandidates: string[] | null;
  state: TaskState;
  assignee: Assignee | null;
  /** Roster person the task is assigned to; only meaningful when `assignee` is "human". */
  assigneePersonId: string | null;
  /** yyyy-mm-dd, extracted from the source content by triage; null when none was mentioned. */
  deadline: string | null;
  /** Type default raised by triage's urgency signal, or set by hand (see context.priorityOverride). */
  priority: Priority;
  /** Set while state is needs_dedup_confirmation: the task this might duplicate. */
  dedupCandidateId: string | null;
  context: Record<string, unknown>;
  /** The task whose chain spawned this one. */
  parentId: string | null;
  chainStep: ChainStep | null;
  /** The one-off rule a parent task runs as its chain, if any. */
  chainRuleId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewTask {
  sourceId: string;
  externalId: string;
  url?: string | null;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
  typeId?: string | null;
  parentId?: string | null;
  chainStep?: ChainStep | null;
  context?: Record<string, unknown>;
  state?: TaskState;
}

export interface TaskPatch {
  state?: TaskState;
  typeId?: string | null;
  typeCandidates?: string[] | null;
  assignee?: Assignee | null;
  assigneePersonId?: string | null;
  deadline?: string | null;
  priority?: Priority;
  dedupCandidateId?: string | null;
  context?: Record<string, unknown>;
  chainRuleId?: string | null;
  /** A reopened task's source content, refreshed from the latest poll. */
  title?: string;
  body?: string;
  url?: string | null;
  metadata?: Record<string, unknown>;
}
