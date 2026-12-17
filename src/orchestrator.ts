import type { Database } from "bun:sqlite";
import type { AiProvider, ToolSpec } from "./ai/provider";
import type { ModelProviderId } from "./ai/models";
import { modelCatalog } from "./ai/models";
import type { Assignee, Task, TaskState } from "./domain/task";
import type { Rule } from "./domain/rule";
import { resolvePriority, type Priority } from "./domain/priority";
import { getTask, listTasks, updateTask, deleteTask, insertTask, listChildren } from "./repo/tasks";
import { getItemRow, repointTask, rowForTaskKey } from "./repo/sourceItems";
import { firstSourceAssigneePersonId, moveParticipants } from "./repo/participants";
import { getPerson, listOrgs, listPeople } from "./repo/roster";
import type { BuilderPerson } from "./rule/builder";
import { RosterNotFoundError } from "./domain/roster";
import { listAudit, recordAudit } from "./repo/audit";
import { getResolvedIdentity } from "./repo/extensions";
import {
  deleteTaskType,
  getTaskType,
  insertTaskType,
  listTaskTypes,
  updateTaskType,
} from "./repo/taskTypes";
import {
  activateRule,
  attachRuleToType,
  getActiveRule,
  getRule,
  insertRule,
  listRules,
} from "./repo/rules";
import { triageTask, type TriageResult, type UrgencySignal } from "./triage/triage";
import { assessReopenRelevance } from "./triage/reopenRelevance";
import { checkForDuplicate } from "./dedup/dedup";
import {
  runRule,
  resumeRule,
  rerunStep as rerunRuleStep,
  type ChainResult,
  type ResolvedAgentTask,
  type ResolvedHandoffTarget,
  type RunResult,
  type StepLogEntry,
  type SuspendedRun,
  type ToolCaller,
} from "./rule/executor";
import { composeProposal, type ChainProposal } from "./triage/compose";
import { findChainCycle, listSpawnSteps, needsResult, validateChain, type ChainTypeInfo } from "./rule/chain";
import type { RuleDefinition, WaitOutcome } from "./domain/rule";
import {
  claimWait,
  deleteWait,
  findWaitByChild,
  getWait,
  insertWait,
  listDueWaits,
  listWaitsWithChildren,
  markWaitStopped,
  type TaskWait,
} from "./repo/taskWaits";
import { findDependentSteps } from "./rule/dependents";
import { createInProcessRunner, type AgentRunner } from "./agent/runner";
import { buildRule } from "./rule/builder";
import { listHintsForRule, listHintsForStep } from "./repo/hints";
import type { SourceItem } from "./sources/types";

export interface AppDeps {
  db: Database;
  provider: AiProvider;
  modelProvider: ModelProviderId;
  mcp: { listTools(): ToolSpec[]; callTool: ToolCaller };
  /** Backend for `agent` steps; the executor's in-process loop when unset. */
  runAgent?: AgentRunner;
  /** Clock for `wait` wake times and due checks; `Date.now` when unset. */
  now?: () => number;
}

function executorDepsForRule(deps: AppDeps, active: Rule) {
  return {
    provider: deps.provider,
    callTool: deps.mcp.callTool,
    listTools: () => deps.mcp.listTools(),
    ...(deps.runAgent ? { runAgent: deps.runAgent } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    loadRule: (typeId: string, version: number) => {
      const found = listRules(deps.db, typeId).find((p) => p.version === version);
      return found ? { id: found.id, definition: found.definition } : null;
    },
    // A one-off rule has no type; its owner task stands in for loop detection.
    self: { typeId: active.typeId ?? `task:${active.ownerTaskId}`, version: active.version, ruleId: active.id },
    getHints: (ruleId: string, stepId: string) =>
      listHintsForStep(deps.db, ruleId, stepId).map((h) => h.text),
  };
}

function ruleLogFromContext(context: Record<string, unknown>): StepLogEntry[] {
  return (context.ruleLog as StepLogEntry[] | undefined) ?? [];
}

/** One deferred item. Source-qualified because a merged task holds rows of
 *  several sources, and `source_items` is keyed by `(source_id, key)`. */
interface PendingEntry {
  sourceId: string;
  key: string;
}

function pendingEntries(context: Record<string, unknown>): PendingEntry[] {
  const value = context.pendingChange;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (e): e is PendingEntry =>
      typeof e === "object" && e !== null && typeof e.sourceId === "string" && typeof e.key === "string",
  );
}

/** `a` then whatever of `b` isn't already in it. */
function unionEntries(a: PendingEntry[], b: PendingEntry[]): PendingEntry[] {
  const seen = new Set<string>();
  const out: PendingEntry[] = [];
  for (const e of [...a, ...b]) {
    const id = JSON.stringify([e.sourceId, e.key]);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ sourceId: e.sourceId, key: e.key });
  }
  return out;
}

/** Puts entries back on a task (unioned with whatever it holds now). */
function addPendingEntries(deps: AppDeps, taskId: string, entries: PendingEntry[]): void {
  const stored = getTask(deps.db, taskId);
  if (!stored || !entries.length) return;
  updateTask(deps.db, taskId, {
    context: { ...stored.context, pendingChange: unionEntries(pendingEntries(stored.context), entries) },
  });
}

/** Drains started by a synchronous caller (completeTask, reopenTask,
 *  mergeTasks) run here, so tests and shutdown can wait for them. */
const backgroundDrains = new Set<Promise<unknown>>();

/** Tracks background work in the same set as the drains, so
 *  `settleBackgroundDrains` waits for it too. The promise must not reject. */
function runInBackground(promise: Promise<unknown>): void {
  const run: Promise<unknown> = promise.finally(() => backgroundDrains.delete(run));
  backgroundDrains.add(run);
}

function drainInBackground(deps: AppDeps, task: Task): void {
  runInBackground(drainQuietly(deps, task));
}

/** Resolves once every background drain (including any started meanwhile)
 *  has finished. */
export async function settleBackgroundDrains(): Promise<void> {
  while (backgroundDrains.size) await Promise.allSettled([...backgroundDrains]);
}

/** A change can be recorded in `context.pendingChange` while a caller is
 *  holding an older snapshot of the task (across a triage call or a rule
 *  run). Whole-context writes made from that snapshot go through here, so the
 *  stored flag is carried forward instead of being overwritten. */
function carryPendingChange(deps: AppDeps, taskId: string, context: Record<string, unknown>): Record<string, unknown> {
  const { pendingChange: _snapshot, ...rest } = context;
  const stored = getTask(deps.db, taskId);
  const entries = stored ? pendingEntries(stored.context) : [];
  return entries.length ? { ...rest, pendingChange: entries } : rest;
}

/** `drainPendingChange` for callers that must not fail because a deferred
 *  follow-up did: the caller's own state change has already been saved. */
async function drainQuietly(deps: AppDeps, task: Task): Promise<Task> {
  try {
    return await drainPendingChange(deps, task);
  } catch (error) {
    console.error(`[orchestrator] pending change for task ${task.id} failed:`, error);
    return getTask(deps.db, task.id) ?? task;
  }
}

export async function onTaskIngested(deps: AppDeps, task: Task): Promise<Task> {
  const candidates = listTasks(deps.db)
    .filter((t) => t.id !== task.id && !["done", "failed", "dismissed", "needs_dedup_confirmation"].includes(t.state))
    .slice(0, 30);

  const match = await checkForDuplicate(deps.provider, task, candidates);
  if (match) {
    return updateTask(deps.db, task.id, {
      state: "needs_dedup_confirmation",
      dedupCandidateId: match.taskId,
      context: { ...carryPendingChange(deps, task.id, task.context), dedupRationale: match.rationale },
    });
  }

  return triageAndAssign(deps, task);
}

/** Applies a fresh `triageTask` outcome to a task, unconditionally — used both
 *  for a brand new task (which has no prior classification to compare against)
 *  and, via `retriageTask` below, for an already-classified one whose triage
 *  outcome turned out to differ from what it already had. */
function auditTriage(deps: AppDeps, task: Task, result: TriageResult, extra: Record<string, unknown> = {}): void {
  recordAudit(deps.db, {
    kind: "triaged",
    actor: "system",
    taskId: task.id,
    typeId: task.typeId,
    data: {
      outcome: result.outcome,
      deadline: result.deadline,
      urgency: result.urgency,
      priority: task.priority,
      ...extra,
    },
  });
}

async function applyTriageOutcome(deps: AppDeps, task: Task, result: TriageResult): Promise<Task> {
  const { outcome, deadline } = result;
  // A proposal belongs to the triage that made it; only a fresh new_type one is kept.
  const { chainProposal: _stale, ...carried } = carryPendingChange(deps, task.id, task.context);
  const context = withUrgency(carried, result.urgency);

  if (outcome.kind === "not_relevant") {
    const dismissed = updateTask(deps.db, task.id, { state: "dismissed", assigneePersonId: null, typeCandidates: null, deadline, context });
    auditTriage(deps, dismissed, result);
    onChildSettled(deps, dismissed);
    // A reply that came in during triage may be what makes it relevant.
    return drainQuietly(deps, dismissed);
  }

  if (outcome.kind === "ambiguous") {
    const waiting = updateTask(deps.db, task.id, {
      state: "needs_type_confirmation",
      assigneePersonId: null,
      typeCandidates: outcome.candidateTypeIds,
      deadline,
      context,
      priority: autoPriority(deps, { ...task, typeId: null, context }),
    });
    auditTriage(deps, waiting, result);
    return waiting;
  }

  if (outcome.kind === "new_type") {
    const proposal = await proposeChain(deps, task);
    if (proposal) context.chainProposal = proposal;
    const type = insertTaskType(deps.db, {
      name: outcome.proposal.name,
      description: outcome.proposal.description,
    });
    const proposed = updateTask(deps.db, task.id, {
      assigneePersonId: null,
      typeId: type.id,
      typeCandidates: null,
      state: "needs_onboarding",
      deadline,
      context,
      priority: autoPriority(deps, { ...task, typeId: type.id, context }),
    });
    auditTriage(deps, proposed, result);
    return proposed;
  }

  const matched = updateTask(deps.db, task.id, {
    typeId: outcome.typeId,
    assigneePersonId: null,
    typeCandidates: null,
    deadline,
    context,
    priority: autoPriority(deps, { ...task, typeId: outcome.typeId, context }),
  });
  auditTriage(deps, matched, result);
  return processTask(deps, matched);
}

/** Asks for a chain of existing runnable types when there are at least two;
 *  a failed call is logged and onboarding goes on as it always has. */
async function proposeChain(deps: AppDeps, task: Task): Promise<ChainProposal | null> {
  const runnable = chainTypeInfo(deps).filter((t) => t.hasActiveRule);
  if (runnable.length < 2) return null;
  const byId = new Map(listTaskTypes(deps.db).map((t) => [t.id, t]));
  const types = runnable.map((t) => ({ id: t.id, name: t.name, description: byId.get(t.id)?.description ?? "" }));
  try {
    return await composeProposal(deps.provider, task, types);
  } catch (error) {
    console.error(`[orchestrator] chain proposal for task ${task.id} failed:`, error);
    return null;
  }
}

/** Keeps the latest triage urgency signal on the task, so a later type
 *  confirmation or type-default change can recompute priority without
 *  another AI call. A null signal clears any stale one. */
function withUrgency(context: Record<string, unknown>, urgency: UrgencySignal | null): Record<string, unknown> {
  const { urgency: _stale, ...rest } = context;
  return urgency ? { ...rest, urgency } : rest;
}

/** The priority a task should have right now, unless a human pinned it by
 *  hand (context.priorityOverride), in which case that pin always wins. */
function autoPriority(deps: AppDeps, task: Pick<Task, "typeId" | "context" | "priority">): Priority {
  if (task.context.priorityOverride === true) return task.priority;
  const type = task.typeId ? getTaskType(deps.db, task.typeId) : null;
  const signal = (task.context.urgency as UrgencySignal | undefined)?.level ?? null;
  return resolvePriority(type?.defaultPriority ?? "normal", signal);
}

/** A human sets a task's priority by hand, pinning it against re-triage and
 *  type-default changes; "auto" drops the pin and recomputes it. */
export function setTaskPriority(deps: AppDeps, taskId: string, priority: Priority | "auto"): Task {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`setTaskPriority: unknown task ${taskId}`);

  let updated: Task;
  if (priority === "auto") {
    const { priorityOverride: _pin, ...context } = task.context;
    updated = updateTask(deps.db, taskId, { context, priority: autoPriority(deps, { ...task, context }) });
  } else {
    updated = updateTask(deps.db, taskId, {
      priority,
      context: { ...task.context, priorityOverride: true },
    });
  }
  recordAudit(deps.db, {
    kind: "priority_set",
    actor: "human",
    taskId,
    typeId: task.typeId,
    data: { from: task.priority, to: updated.priority, ...(priority === "auto" ? { auto: true } : {}) },
  });
  return updated;
}

/** Runs when a type's default priority changes (or tasks are merged into
 *  it): every open, non-pinned task of that type is re-derived. Done tasks
 *  keep the priority they closed with. */
export function refreshPriorityForType(deps: AppDeps, typeId: string): void {
  for (const task of listTasks(deps.db)) {
    if (task.typeId !== typeId || task.state === "done" || task.state === "dismissed") continue;
    const priority = autoPriority(deps, task);
    if (priority !== task.priority) updateTask(deps.db, task.id, { priority });
  }
}

async function triageAndAssign(deps: AppDeps, task: Task): Promise<Task> {
  const result = await triageTask(deps.provider, task, listTaskTypes(deps.db), getResolvedIdentity(deps.db, task.sourceId));
  return applyTriageOutcome(deps, task, result);
}

/** Re-runs real triage for a task that was already classified once, e.g.
 *  because its type's description changed. Unlike `triageAndAssign`, a
 *  `matched` outcome that confirms the task's *current* type is a deliberate
 *  no-op: re-triage is meant to catch drift, not to force every open task
 *  under a type through a fresh rule run whenever its description is edited. */
export async function retriageTask(deps: AppDeps, task: Task): Promise<Task> {
  // A chain child's type is fixed by the step that spawned it.
  if (task.parentId) return task;
  const result = await triageTask(deps.provider, task, listTaskTypes(deps.db), getResolvedIdentity(deps.db, task.sourceId));
  if (result.outcome.kind === "matched" && result.outcome.typeId === task.typeId) {
    auditTriage(deps, task, result, { retriage: true, unchanged: true });
    return task;
  }
  return applyTriageOutcome(deps, task, result);
}

/** States a task can still move out of; `done` is terminal (per CLAUDE.md,
 *  "completed tasks keep their original type") and `processing` is skipped so
 *  a concurrent re-triage never races the whole-context write a running
 *  rule makes when it finishes (the same hazard `mergeTasks` already guards
 *  against for a single task). */
const OPEN_FOR_RETRIAGE = new Set<TaskState>([
  "ingested",
  "needs_type_confirmation",
  "needs_onboarding",
  "needs_dedup_confirmation",
  "assigned_ai",
  "assigned_human",
  "failed",
]);

/** Runs when a type's description changes: only its *open* tasks are
 *  reconsidered (see `OPEN_FOR_RETRIAGE`). A merge or a pure rename never
 *  reaches this function — see `docs/superpowers/specs/2026-09-27-retriage-on-type-change-design.md`
 *  for why those two don't need a real triage call. */
export async function retriageOpenTasksForType(deps: AppDeps, typeId: string): Promise<void> {
  const targets = listTasks(deps.db).filter(
    (t) => t.typeId === typeId && OPEN_FOR_RETRIAGE.has(t.state) && !t.parentId,
  );
  for (const task of targets) {
    await retriageTask(deps, task);
  }
}

/** The rule a task runs: its own one-off chain rule when it has one, else its
 *  type's active rule. Null when neither exists. */
export function ruleForTask(deps: AppDeps, task: Task): Rule | null {
  if (task.chainRuleId) return getRule(deps.db, task.chainRuleId);
  return task.typeId ? getActiveRule(deps.db, task.typeId) : null;
}

async function processTask(deps: AppDeps, task: Task): Promise<Task> {
  if (!task.typeId && !task.chainRuleId) throw new Error(`processTask: task ${task.id} has no type`);
  const rule = ruleForTask(deps, task);
  if (!rule) return updateTask(deps.db, task.id, { state: "needs_onboarding" });
  return runRuleForTask(deps, task, rule);
}

export async function runRuleForTask(
  deps: AppDeps,
  task: Task,
  rule?: Rule,
): Promise<Task> {
  if (!task.typeId && !task.chainRuleId) throw new Error(`runRuleForTask: task ${task.id} has no type`);
  const active = rule ?? ruleForTask(deps, task);
  if (!active) return updateTask(deps.db, task.id, { state: "needs_onboarding" });

  // A chain proposal only matters while onboarding waits on the person; once a rule runs it is spent.
  const { chainProposal: _spent, ...ruleContext } = task.context;
  const running = updateTask(deps.db, task.id, {
    state: "processing",
    assigneePersonId: null,
    context: { isFollowUp: "false", ...carryPendingChange(deps, task.id, ruleContext) },
  });

  return settleRun(deps, task, running, active, () =>
    runRule(executorDepsForRule(deps, active), active.definition, running),
  );
}

/**
 * Who a human-assigned task is for: a person the source reports as the item's
 * assignee wins; otherwise the rule's default, if that person is still on the
 * roster; otherwise nobody in particular.
 */
function resolveAssigneePerson(deps: AppDeps, taskId: string, defaultPersonId: string | null): string | null {
  const reported = firstSourceAssigneePersonId(deps.db, taskId);
  if (reported) return reported;
  return defaultPersonId && getPerson(deps.db, defaultPersonId) ? defaultPersonId : null;
}

/** The roster as the rule builder sees it: who an assign step may name. */
export function builderPeople(deps: AppDeps): BuilderPerson[] {
  const orgs = new Map(listOrgs(deps.db).map((o) => [o.id, o.name]));
  return listPeople(deps.db).map((p) => ({ id: p.id, name: p.displayName, org: p.orgId ? (orgs.get(p.orgId) ?? null) : null }));
}

/** Hand-reassigns a task waiting on a human to a roster person, or to nobody. */
export function assignTaskToPerson(deps: AppDeps, taskId: string, personId: string | null): Task {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`assignTaskToPerson: unknown task ${taskId}`);
  if (task.state !== "assigned_human") throw new Error("task is not assigned to a human");
  if (personId !== null && !getPerson(deps.db, personId)) throw new RosterNotFoundError(`unknown person ${personId}`);
  const updated = updateTask(deps.db, taskId, { assigneePersonId: personId });
  recordAudit(deps.db, {
    kind: "assignee_set",
    actor: "human",
    taskId,
    typeId: task.typeId,
    data: { from: task.assigneePersonId, to: personId },
  });
  return updated;
}

/**
 * The second half of every rule run, fresh or resumed: lands the task where
 * the result says, or in `failed` if the run threw. A run that stopped at a
 * `wait` is persisted as a `task_waits` row and the task parks in `waiting`;
 * nothing after the wait (assignee, handoff, AI completion) is final yet.
 */
async function settleRun(
  deps: AppDeps,
  task: Task,
  running: Task,
  active: Rule,
  run: () => Promise<RunResult>,
): Promise<Task> {
  try {
    const result = await run();

    if (result.suspended?.spawn) {
      const suspension = result.suspended;
      // The parent as it should be saved, minus the wait the child creation adds.
      const settled: Task = {
        ...task,
        assignee: suspension.assignee,
        assigneePersonId: null,
        context: {
          ...carryPendingChange(deps, task.id, result.context),
          ruleLog: result.log,
          ...(result.handoff ? { handoff: result.handoff } : {}),
        },
      };
      const { parent } = createChainChild(deps, settled, active, result.suspended.spawn, 1, suspension);
      recordAudit(deps.db, {
        kind: "rule_ran",
        actor: "system",
        taskId: task.id,
        typeId: active.typeId,
        ruleId: active.id,
        data: {
          version: active.version,
          log: result.log,
          assignee: suspension.assignee,
          suspendedAt: suspension.stepId,
          ...(result.handoff ? { handoff: result.handoff } : {}),
        },
      });
      return await drainQuietly(deps, parent);
    }

    if (result.suspended) {
      const suspension = result.suspended;
      const waiting = updateTask(deps.db, task.id, {
        context: {
          ...carryPendingChange(deps, task.id, result.context),
          ruleLog: result.log,
          ...(result.handoff ? { handoff: result.handoff } : {}),
          // Shown on the board without another request; removed on resume.
          wait: {
            who: suspension.who,
            note: suspension.note ?? null,
            wakeAt: suspension.wakeAt,
            endsOn: suspension.endsOn,
          },
        },
        assignee: suspension.assignee,
        assigneePersonId: null,
        state: "waiting",
      });
      insertWait(deps.db, { taskId: task.id, ruleId: active.id, suspended: suspension });
      recordAudit(deps.db, {
        kind: "rule_ran",
        actor: "system",
        taskId: task.id,
        typeId: active.typeId,
        ruleId: active.id,
        data: {
          version: active.version,
          log: result.log,
          assignee: suspension.assignee,
          suspendedAt: suspension.stepId,
          ...(result.handoff ? { handoff: result.handoff } : {}),
        },
      });
      recordAudit(deps.db, {
        kind: "wait_started",
        actor: "system",
        taskId: task.id,
        typeId: active.typeId,
        ruleId: active.id,
        data: { who: suspension.who, wakeAt: suspension.wakeAt, endsOn: suspension.endsOn },
      });
      // A reply that arrived while the steps before the wait ran may be the
      // one the wait is for.
      return await drainQuietly(deps, waiting);
    }

    const updated = updateTask(deps.db, task.id, {
      context: {
        ...carryPendingChange(deps, task.id, result.context),
        ruleLog: result.log,
        ...(result.handoff ? { handoff: result.handoff } : {}),
      },
      assignee: result.assignee,
      assigneePersonId:
        result.assignee === "human" ? resolveAssigneePerson(deps, task.id, result.assigneePersonId ?? null) : null,
      state: result.assignee === "ai" ? "assigned_ai" : "assigned_human",
    });
    recordAudit(deps.db, {
      kind: "rule_ran",
      actor: "system",
      taskId: task.id,
      typeId: active.typeId,
      ruleId: active.id,
      data: {
        version: active.version,
        log: result.log,
        assignee: result.assignee,
        ...(result.handoff ? { handoff: result.handoff } : {}),
      },
    });

    // An agent step can run for minutes, so this — like triage and rule
    // activation elsewhere in this file — fires in the background rather
    // than holding up whatever caller is waiting on the rule run itself.
    if (updated.state === "assigned_ai" && result.agentTask) {
      void completeAiAssignedTask(deps, updated, result.agentTask).catch((error) => {
        console.error(`[orchestrator] AI completion for task ${updated.id} failed:`, error);
      });
    }

    // A change that arrived while the rule ran is followed up now that the
    // task has landed somewhere it can be reopened from.
    return await drainQuietly(deps, updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordAudit(deps.db, {
      kind: "rule_ran",
      actor: "system",
      taskId: task.id,
      typeId: active.typeId,
      ruleId: active.id,
      data: { version: active.version, error: message },
    });
    // The pending change stays set: `failed` isn't a state the change flow
    // runs from, so `drainPendingChange` picks it up once the task moves on.
    const failed = updateTask(deps.db, task.id, {
      state: "failed",
      context: { ...carryPendingChange(deps, task.id, running.context), error: message },
    });
    onChildSettled(deps, failed);
    return failed;
  }
}

/** The `sourceId` of every task a chain spawns. */
const CHAIN_SOURCE = "chain";

/** States a chain child cannot continue from; its step is over. */
const CHAIN_CHILD_FINAL = new Set<TaskState>(["done", "failed", "dismissed"]);

/** How many chain parents may stand above a task that spawns another. */
const MAX_CHAIN_DEPTH = 5;

function chainStartedAudited(deps: AppDeps, taskId: string): boolean {
  return listAudit(deps.db, { taskId }).some((e) => e.kind === "chain_started");
}

/** Chain parents above `task`, counted up to `MAX_CHAIN_DEPTH`; a cycle in
 *  the parent links (which nothing should create) ends the walk. */
function chainAncestors(deps: AppDeps, task: Task): number {
  const seen = new Set<string>([task.id]);
  let count = 0;
  let parentId = task.parentId;
  while (parentId && !seen.has(parentId) && count < MAX_CHAIN_DEPTH) {
    seen.add(parentId);
    count += 1;
    parentId = getTask(deps.db, parentId)?.parentId ?? null;
  }
  return count;
}

type SpawnRequest = NonNullable<SuspendedRun["spawn"]>;

/**
 * Creates the child task for a `spawn` and parks the parent on it, in one
 * transaction: the child (found again by its `<parentId>:<stepId>:<attempt>`
 * key if it already exists, so a repeated settle never makes a second), the
 * parent's wait row pointing at it, and the parent in `waiting`.
 *
 * `parent` is the parent as it should be saved: its `context` and `assignee`
 * are written with the chain's `context.wait` added. `suspended` is the run to
 * store in the wait row. `attempt` is the lowest attempt a new child may get:
 * the step's latest child is reused while it is not in a final state, and
 * otherwise the new child is attempt `max(attempt, latest + 1)`. A retry
 * passes the stored suspension and `wait.attempt + 1`.
 *
 * Throws (leaving nothing written) when the chain is nested too deep or the
 * spawned type is missing or has no active rule. After commit it audits the
 * step and starts the child's rule in the background; children skip triage
 * and dedup. A child that already existed is started only if it never was.
 */
function createChainChild(
  deps: AppDeps,
  parent: Task,
  rule: Rule,
  spawn: SpawnRequest,
  attempt: number,
  suspended: SuspendedRun,
): { child: Task; parent: Task } {
  if (chainAncestors(deps, parent) >= MAX_CHAIN_DEPTH) {
    throw new Error(`chain nesting deeper than ${MAX_CHAIN_DEPTH}`);
  }
  const type = getTaskType(deps.db, spawn.taskType);
  if (!type) {
    throw new Error(`chain step "${spawn.stepId}" names task type ${spawn.taskType}, which does not exist`);
  }
  if (!getActiveRule(deps.db, type.id)) {
    throw new Error(`chain step "${spawn.stepId}" spawns task type "${type.name}", which has no active rule`);
  }

  const steps = listSpawnSteps(rule.definition);
  const at = steps.findIndex((s) => s.id === spawn.stepId);
  // A spawn inside a called rule is not among this rule's own steps.
  const index = at >= 0 ? at + 1 : 1;
  const total = Math.max(steps.length, index);

  const { child, parked, created, first, attemptNo } = deps.db.transaction(() => {
    const children = listChildren(deps.db, parent.id);
    const first = children.length === 0;
    // The step's latest attempt is reused while it is still open (the same
    // spawn settled again); once it has ended, this is a new pass (a rerun of
    // a reopened parent, or a retry) and gets the next attempt.
    let latest: Task | null = null;
    for (const c of children) {
      if (c.chainStep?.stepId !== spawn.stepId) continue;
      if (!latest || c.chainStep.attempt > latest.chainStep!.attempt) latest = c;
    }
    const existing = latest && !CHAIN_CHILD_FINAL.has(latest.state) ? latest : null;
    const attemptNo = existing
      ? existing.chainStep!.attempt
      : Math.max(attempt, (latest?.chainStep?.attempt ?? 0) + 1);
    const child =
      existing ??
      insertTask(deps.db, {
        sourceId: CHAIN_SOURCE,
        externalId: `${parent.id}:${spawn.stepId}:${attemptNo}`,
        title: spawn.title ?? `${type.name}: ${parent.title}`,
        body: spawn.brief ?? parent.body,
        typeId: type.id,
        parentId: parent.id,
        chainStep: {
          stepId: spawn.stepId,
          index,
          total,
          attempt: attemptNo,
          needsResult: needsResult(rule.definition, spawn.stepId),
        },
        context: { parent: { id: parent.id, stepId: spawn.stepId }, chain: spawn.chain },
      });
    insertWait(deps.db, {
      taskId: parent.id,
      ruleId: rule.id,
      suspended: { ...suspended, who: child.title },
      childTaskId: child.id,
      attempt: attemptNo,
    });
    const parked = updateTask(deps.db, parent.id, {
      context: {
        ...parent.context,
        // Shown on the board without another request; removed on resume.
        wait: {
          who: child.title,
          note: null,
          wakeAt: null,
          endsOn: [],
          chain: { index, total, childTaskId: child.id, stepId: spawn.stepId },
        },
      },
      assignee: parent.assignee,
      state: "waiting",
    });
    return { child, parked, created: !existing, first, attemptNo };
  })();

  const start = created || child.state === "ingested";
  const audit = { actor: "system" as const, taskId: parent.id, typeId: parent.typeId, ruleId: rule.id };
  // A one-off chain was already audited as started when it was saved.
  if (first && !chainStartedAudited(deps, parent.id)) {
    recordAudit(deps.db, { ...audit, kind: "chain_started", data: { version: rule.version, total } });
  }
  if (start) {
    recordAudit(deps.db, {
      ...audit,
      kind: "chain_step_started",
      data: { stepId: spawn.stepId, index, total, attempt: attemptNo, childTaskId: child.id, taskType: type.id },
    });
    runInBackground(startChainChild(deps, child));
  }
  return { child, parent: parked };
}

/** Runs a new child's rule directly: its type is fixed, so no triage or dedup. */
async function startChainChild(deps: AppDeps, child: Task): Promise<void> {
  try {
    await runRuleForTask(deps, child);
  } catch (error) {
    console.error(`[orchestrator] starting chain child ${child.id} failed:`, error);
  }
}

/** Step types whose output key is a result worth handing to a later chain step. */
const RESULT_STEP_TYPES = new Set<StepLogEntry["type"]>(["ai", "agent", "mcp_tool", "wait"]);

/**
 * What a finished task hands to the next chain step: its completion note, the
 * values its own rule steps wrote (taken from its rule log, so internal keys
 * such as `wait`, `urgency` or `priorityOverride` never appear), and links to
 * its drafts. A snapshot: later edits to the task do not change it.
 */
export function buildChainResult(child: Task): ChainResult {
  const outputs: Record<string, unknown> = {};
  for (const entry of ruleLogFromContext(child.context)) {
    if (!entry.output || !RESULT_STEP_TYPES.has(entry.type)) continue;
    if (Object.hasOwn(child.context, entry.output)) outputs[entry.output] = child.context[entry.output];
  }
  const handoff = Array.isArray(child.context.handoff) ? (child.context.handoff as ResolvedHandoffTarget[]) : [];
  const drafts = handoff
    .filter((target) => target?.kind === "draft")
    .map((target) => ({ taskId: child.id, label: target.label }));
  const note = typeof child.context.completionNote === "string" ? child.context.completionNote.trim() : "";
  return { status: "done", ...(note ? { note } : {}), outputs, drafts };
}

/**
 * Thrown when a human closes a chain child, whose result a later step uses,
 * without a note. `stepIndex` is the child's own step; which later step reads
 * the note is not recorded, so the message does not name one.
 */
export class ChainNoteRequired extends Error {
  constructor(readonly stepIndex: number) {
    super("A later step will use this: write what you found");
    this.name = "ChainNoteRequired";
  }
}

/** How a chain step ended, as far as its parent is concerned; null while it has not. */
type StepEnd = { kind: "done"; result: ChainResult } | { kind: "stopped"; reason: string } | null;

function stepEnd(child: Task | null, mergedInto?: Task | null): StepEnd {
  if (mergedInto) {
    return mergedInto.state === "done"
      ? { kind: "done", result: buildChainResult(mergedInto) }
      : { kind: "stopped", reason: "merged into a task that is not done" };
  }
  if (!child) return { kind: "stopped", reason: "the step's task no longer exists" };
  if (child.state === "done") return { kind: "done", result: buildChainResult(child) };
  if (child.state === "failed") {
    const error = child.context.error;
    return { kind: "stopped", reason: typeof error === "string" && error.trim() ? error : "failed" };
  }
  if (child.state === "dismissed") return { kind: "stopped", reason: "dismissed" };
  return null;
}

/**
 * Applies a chain step's end to its parent. A `done` step resumes the parent
 * with the step's result (the returned promise; the claim inside `resumeWait`
 * happens before this returns, and is the only gate); a step that ended badly
 * stops the chain. Returns null when it stopped the chain or did nothing.
 */
function settleChainWait(
  deps: AppDeps,
  wait: TaskWait,
  child: Task | null,
  mergedInto?: Task | null,
): Promise<Task | null> | null {
  if (!wait.childTaskId) return null;
  const end = stepEnd(child, mergedInto);
  if (!end) return null;
  if (end.kind === "done") {
    return resumeWait(deps, wait.taskId, "done", "system", end.result, { childTaskId: wait.childTaskId });
  }
  stopChain(deps, wait, child, end.reason);
  return null;
}

/**
 * Stops a chain at its current step: the wait row stays, marked stopped, and
 * the parent moves to `chain_stopped` with `context.chainStop` saying which
 * step and why. Checked and written in one transaction against the live row,
 * so a stale child or a second caller changes nothing.
 */
function stopChain(deps: AppDeps, wait: TaskWait, child: Task | null, reason: string): void {
  const stopped = deps.db.transaction(() => {
    const live = getWait(deps.db, wait.taskId);
    if (!live || live.stoppedReason || live.childTaskId !== wait.childTaskId) return null;
    const parent = getTask(deps.db, wait.taskId);
    if (!parent || parent.state !== "waiting") return null;
    const shown = (parent.context.wait as { chain?: { index?: number; total?: number } } | undefined)?.chain;
    const chainStop = {
      stepId: child?.chainStep?.stepId ?? live.suspended.stepId,
      index: child?.chainStep?.index ?? shown?.index ?? 1,
      total: child?.chainStep?.total ?? shown?.total ?? 1,
      title: child?.title ?? live.who,
      reason,
    };
    markWaitStopped(deps.db, parent.id, reason);
    const { wait: _wait, ...context } = parent.context;
    const updated = updateTask(deps.db, parent.id, { state: "chain_stopped", context: { ...context, chainStop } });
    return { parent: updated, chainStop, attempt: live.attempt };
  })();
  if (!stopped) return;
  recordAudit(deps.db, {
    kind: "chain_step_stopped",
    actor: "system",
    taskId: stopped.parent.id,
    typeId: stopped.parent.typeId,
    ruleId: wait.ruleId,
    data: { ...stopped.chainStop, childTaskId: wait.childTaskId, attempt: stopped.attempt },
  });
}

/**
 * The parent's chain wait when `task` is that wait's current child and the
 * chain is not stopped; null otherwise (not a child, a stale attempt, a
 * stopped chain, or a parent no longer waiting on it, e.g. closed by hand or
 * already moved on past this step).
 */
function liveChainWait(deps: AppDeps, task: Task): TaskWait | null {
  if (!task.parentId) return null;
  const wait = findWaitByChild(deps.db, task.id);
  if (!wait || wait.stoppedReason || wait.taskId !== task.parentId) return null;
  return wait;
}

/**
 * Called wherever a task becomes `done`, `failed` or `dismissed`, or is merged
 * away (`mergedInto` is then the surviving task). A no-op unless the task is
 * the current child of a chain wait that is not stopped. A resume runs in the
 * background so the caller (often an HTTP route) is not held up by the
 * parent's next steps.
 */
function onChildSettled(deps: AppDeps, child: Task, mergedInto?: Task): void {
  try {
    const wait = liveChainWait(deps, child);
    if (!wait) return;
    const resuming = settleChainWait(deps, wait, child, mergedInto);
    if (resuming) {
      runInBackground(
        resuming.catch((error) => {
          console.error(`[orchestrator] resuming chain parent ${wait.taskId} failed:`, error);
        }),
      );
    }
  } catch (error) {
    // The child's own change is saved; the wait ticker settles the parent later.
    console.error(`[orchestrator] settling chain step for task ${child.id} failed:`, error);
  }
}

/** Where a task that no longer exists was merged to, from the audit trail. */
function mergeTargetOf(deps: AppDeps, taskId: string): Task | null {
  const merged = listAudit(deps.db, { taskId }).find((e) => e.kind === "merged" && typeof e.data.intoTaskId === "string");
  return merged ? getTask(deps.db, merged.data.intoTaskId as string) : null;
}

/**
 * True while one of the task's drafts is mid-send (`send.status === "sending"`).
 * A resume waits for it: the resumed run writes the task's handoff back when it
 * settles, which would put a send that finished meanwhile back to `sending`.
 */
export function waitHasSendInFlight(deps: AppDeps, taskId: string): boolean {
  const handoff = getTask(deps.db, taskId)?.context.handoff;
  if (!Array.isArray(handoff)) return false;
  return handoff.some(
    (target) =>
      typeof target === "object" &&
      target !== null &&
      (target as { kind?: unknown }).kind === "draft" &&
      (target as { send?: { status?: unknown } }).send?.status === "sending",
  );
}

/**
 * Ends a task's wait and continues its rule from the step after the `wait`.
 * Ending is the atomic `claimWait`: whoever claims the row resumes, and
 * everyone else (a second tick, a human click racing the timer) gets null and
 * touches nothing. The rule is the version the run suspended in, loaded by id.
 * While a draft is being sent it also returns null and leaves the wait row in
 * place, so the timer tries again on a later tick (see `waitHasSendInFlight`).
 *
 * A chain wait (one parked on a child task) ends only with that child's
 * result: without `chainResult`, or with `options.childTaskId` naming a child
 * that is no longer the wait's, it returns null and leaves the row alone. A
 * stopped chain wait is claimed only with `options.fromStopped` (a skip), from
 * a parent in `chain_stopped`; `fromStopped` claims nothing else.
 */
export async function resumeWait(
  deps: AppDeps,
  taskId: string,
  outcome: WaitOutcome,
  actor: "timer" | "source" | "human" | "system",
  chainResult?: ChainResult,
  options: { childTaskId?: string; fromStopped?: boolean } = {},
): Promise<Task | null> {
  // Checked and claimed with no await in between, so a send, a stop or a new
  // child attempt cannot slip into the gap.
  if (waitHasSendInFlight(deps, taskId)) return null;
  const pending = getWait(deps.db, taskId);
  if (!pending) return null;
  const fromStopped = options.fromStopped === true;
  if (Boolean(pending.stoppedReason) !== fromStopped) return null;
  const isChain = Boolean(pending.suspended.spawn || pending.childTaskId);
  if (isChain !== Boolean(chainResult)) return null;
  if (options.childTaskId !== undefined && pending.childTaskId !== options.childTaskId) return null;
  const wait = claimWait(deps.db, taskId);
  if (!wait) return null;
  const task = getTask(deps.db, taskId);
  if (!task) return null;
  if (task.state !== (fromStopped ? "chain_stopped" : "waiting")) {
    // Only a stale row can get here (the task left `waiting` without its row
    // being cancelled); resuming would clobber whatever the task is doing.
    console.warn(`[orchestrator] dropped a wait on task ${taskId}, which is ${task.state}`);
    return null;
  }

  recordAudit(deps.db, {
    kind: "wait_resumed",
    actor: actor === "human" ? "human" : "system",
    taskId,
    typeId: task.typeId,
    ruleId: wait.ruleId,
    data: { outcome, actor },
  });
  if (chainResult?.status === "done") {
    recordAudit(deps.db, {
      kind: "chain_step_done",
      actor: "system",
      taskId,
      typeId: task.typeId,
      ruleId: wait.ruleId,
      data: { stepId: wait.suspended.stepId, childTaskId: wait.childTaskId, attempt: wait.attempt },
    });
  } else if (chainResult?.status === "skipped") {
    recordAudit(deps.db, {
      kind: "chain_step_skipped",
      actor: actor === "human" ? "human" : "system",
      taskId,
      typeId: task.typeId,
      ruleId: wait.ruleId,
      data: {
        stepId: wait.suspended.stepId,
        childTaskId: wait.childTaskId,
        attempt: wait.attempt,
        reason: wait.stoppedReason,
      },
    });
  }

  // The run continues from the task's live context, not the suspension's
  // snapshot: the task kept living while it waited (a human edited its drafts,
  // a duplicate was merged into it, its priority was pinned or un-pinned), and
  // the live context already holds everything the snapshot did. Spreading the
  // snapshot in would only bring back keys deleted during the wait.
  const { wait: _wait, chainStop: _stop, ruleLog: _ruleLog, pendingChange: _pending, ...live } = task.context;
  const running = updateTask(deps.db, taskId, {
    state: "processing",
    context: carryPendingChange(deps, taskId, live),
  });

  const rule = getRule(deps.db, wait.ruleId);
  if (!rule) {
    const message = `the rule this task was waiting in (${wait.ruleId}) no longer exists`;
    recordAudit(deps.db, {
      kind: "rule_ran",
      actor: "system",
      taskId,
      typeId: task.typeId,
      ruleId: wait.ruleId,
      data: { error: message },
    });
    const failed = updateTask(deps.db, taskId, {
      state: "failed",
      context: { ...carryPendingChange(deps, taskId, running.context), error: message },
    });
    onChildSettled(deps, failed);
    return failed;
  }

  // Drafts the rule handed off before the wait may have been edited since; the
  // resumed run carries the edited ones, so its result does not overwrite them.
  const liveHandoff = Array.isArray(live.handoff) ? (live.handoff as ResolvedHandoffTarget[]) : undefined;
  const suspension = {
    ...wait.suspended,
    context: running.context,
    ...(wait.suspended.handoff && liveHandoff ? { handoff: liveHandoff } : {}),
  };
  return settleRun(deps, task, running, rule, () =>
    resumeRule(executorDepsForRule(deps, rule), rule.definition, running, suspension, outcome, chainResult),
  );
}

/**
 * Resumes every wait whose timer has run out, as `timed_out`, then settles
 * every chain wait (not stopped) whose child already ended or no longer exists
 * — the backstop for a child that finished while no hook ran. Returns how many
 * parents this call resumed; a wait another caller claimed first is not
 * counted, a chain it stopped is not either, and one that fails is logged
 * without stopping the rest.
 */
export async function wakeDueWaits(deps: AppDeps, nowMs?: number): Promise<number> {
  const now = nowMs ?? (deps.now ?? Date.now)();
  let resumed = 0;
  for (const wait of listDueWaits(deps.db, new Date(now).toISOString())) {
    try {
      if (await resumeWait(deps, wait.taskId, "timed_out", "timer")) resumed += 1;
    } catch (error) {
      console.error(`[orchestrator] waking the wait on task ${wait.taskId} failed:`, error);
    }
  }
  for (const wait of listWaitsWithChildren(deps.db)) {
    if (wait.stoppedReason || !wait.childTaskId) continue;
    try {
      const child = getTask(deps.db, wait.childTaskId);
      if (child && !CHAIN_CHILD_FINAL.has(child.state)) continue;
      const mergedInto = child ? undefined : mergeTargetOf(deps, wait.childTaskId);
      const resuming = settleChainWait(deps, wait, child, mergedInto);
      if (resuming && (await resuming)) resumed += 1;
    } catch (error) {
      console.error(`[orchestrator] settling the chain wait on task ${wait.taskId} failed:`, error);
    }
  }
  return resumed;
}

/** The parent and its stopped wait, or the error every stopped-chain action throws. */
function stoppedChainWait(deps: AppDeps, parentId: string): { parent: Task; wait: TaskWait } {
  const parent = getTask(deps.db, parentId);
  const wait = parent?.state === "chain_stopped" ? getWait(deps.db, parentId) : null;
  if (!parent || !wait?.stoppedReason || !wait.suspended.spawn) {
    throw new Error("task has no stopped chain step");
  }
  return { parent, wait };
}

/**
 * Runs a stopped chain step again: a new child for the same step (the next
 * attempt; the one that ended badly stays as history), the wait pointed at it
 * and no longer stopped, and the parent back in `waiting` without its
 * `chainStop`. The child's rule starts in the background, as any step's does.
 * Throws (changing nothing) when the step can no longer spawn, e.g. its type
 * lost its active rule.
 */
export async function retryChainStep(deps: AppDeps, parentId: string): Promise<Task> {
  // Checked and created with no await in between.
  const { parent, wait } = stoppedChainWait(deps, parentId);
  const rule = getRule(deps.db, wait.ruleId);
  if (!rule) throw new Error(`the rule this chain ran in (${wait.ruleId}) no longer exists`);
  const { chainStop, ...context } = parent.context;
  // createChainChild rewrites the whole wait row, which clears its stop.
  const { child, parent: parked } = createChainChild(
    deps,
    { ...parent, context },
    rule,
    wait.suspended.spawn!,
    wait.attempt + 1,
    wait.suspended,
  );
  recordAudit(deps.db, {
    kind: "chain_step_retried",
    actor: "human",
    taskId: parent.id,
    typeId: parent.typeId,
    ruleId: rule.id,
    data: {
      ...(chainStop && typeof chainStop === "object" ? chainStop : {}),
      stepId: wait.suspended.spawn!.stepId,
      attempt: child.chainStep?.attempt ?? wait.attempt + 1,
      childTaskId: child.id,
      previousChildTaskId: wait.childTaskId,
    },
  });
  return parked;
}

/**
 * Skips a stopped chain step: the parent resumes as if the step had finished
 * with `{ status: "skipped" }`, so a later `branch` on its output can take a
 * `skipped` case. Resolves once the parent's next steps have run.
 */
export async function skipChainStep(deps: AppDeps, parentId: string): Promise<Task> {
  stoppedChainWait(deps, parentId);
  const resumed = await resumeWait(deps, parentId, "done", "human", { status: "skipped" }, { fromStopped: true });
  if (resumed) return resumed;
  // The checks above leave one reason a resume holds back: a draft mid-send.
  throw new Error(
    waitHasSendInFlight(deps, parentId)
      ? "a draft on this task is being sent; skip the step once it has gone"
      : "task has no stopped chain step",
  );
}

/** Drops the chain triage proposed on a new-type task ("No, it's a new type"); the rest of the task is untouched. */
export function dismissChainProposal(deps: AppDeps, taskId: string): Task {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`unknown task ${taskId}`);
  if (!task.context.chainProposal) throw new Error("task has no chain proposal");
  const { chainProposal: _dropped, ...context } = task.context;
  return updateTask(deps.db, taskId, { context });
}

/**
 * Ends a stopped chain for good: the wait is deleted and the parent is
 * `dismissed`. Steps not yet started are never created, and children already
 * created are left as they are; nothing rolls back.
 */
export function abandonChain(deps: AppDeps, parentId: string): Task {
  const { parent, wait } = stoppedChainWait(deps, parentId);
  const { chainStop, wait: _wait, ...context } = parent.context;
  const dismissed = deps.db.transaction(() => {
    deleteWait(deps.db, parentId);
    return updateTask(deps.db, parentId, { state: "dismissed", context });
  })();
  recordAudit(deps.db, {
    kind: "chain_abandoned",
    actor: "human",
    taskId: parentId,
    typeId: parent.typeId,
    ruleId: wait.ruleId,
    data: {
      ...(chainStop && typeof chainStop === "object" ? chainStop : {}),
      childTaskId: wait.childTaskId,
      attempt: wait.attempt,
    },
  });
  // The parent may itself be a step of another chain, which this stops.
  onChildSettled(deps, dismissed);
  drainInBackground(deps, dismissed);
  return dismissed;
}

/** The task's wait when it is a chain wait (parked on a step, running or stopped); null otherwise. */
function chainWaitOf(deps: AppDeps, taskId: string): TaskWait | null {
  const wait = getWait(deps.db, taskId);
  return wait && (wait.childTaskId || wait.suspended.spawn) ? wait : null;
}

/** Deletes a task's wait, if it has one, when the task is closed some other way. */
function cancelWait(deps: AppDeps, task: Task, reason: string): boolean {
  if (!deleteWait(deps.db, task.id)) return false;
  recordAudit(deps.db, {
    kind: "wait_cancelled",
    actor: "human",
    taskId: task.id,
    typeId: task.typeId,
    data: { reason },
  });
  return true;
}

/**
 * The worker for `assigned_ai`: runs the rule's resolved agent task and
 * closes the loop the same way a human closing a task does — `done` with a
 * completion note on success (so TaskDetail's existing rendering needs no
 * changes), `failed` with `context.error` on failure (the same shape a
 * failing rule run already uses in `runRuleForTask`).
 */
async function completeAiAssignedTask(
  deps: AppDeps,
  task: Task,
  agentTask: ResolvedAgentTask,
): Promise<void> {
  const runner =
    deps.runAgent ??
    createInProcessRunner({
      provider: deps.provider,
      listTools: () => deps.mcp.listTools(),
      callTool: deps.mcp.callTool,
    });

  try {
    const result = await runner.run({
      prompt: agentTask.prompt,
      allowedTools: agentTask.tools,
      maxTurns: agentTask.maxIterations,
      ...(agentTask.model ? { model: agentTask.model } : {}),
    });

    const current = getTask(deps.db, task.id);
    // The run can take as long as maxIterations allows; if the task moved on
    // to something else in the meantime (a human closed it by hand, a merge,
    // a reopen from the source), this background write must not clobber that
    // — the same hazard mergeTasks already guards against for a concurrent
    // rule run. A reopen that re-ran the rule and landed back in `assigned_ai`
    // is a newer pass with its own completion, so this one stands down too.
    if (!current || current.state !== "assigned_ai" || !samePass(current, task)) return;
    recordAudit(deps.db, {
      kind: "completed",
      actor: "ai",
      taskId: task.id,
      typeId: current.typeId,
      data: { note: result.text.trim() || null },
    });
    const done = updateTask(deps.db, task.id, {
      state: "done",
      context: {
        ...current.context,
        completedAt: new Date().toISOString(),
        ...(result.text.trim() ? { completionNote: result.text.trim() } : {}),
      },
    });
    onChildSettled(deps, done);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const current = getTask(deps.db, task.id);
    if (!current || current.state !== "assigned_ai" || !samePass(current, task)) return;
    const failed = updateTask(deps.db, task.id, {
      state: "failed",
      context: { ...current.context, error: message },
    });
    onChildSettled(deps, failed);
  }
}

export async function rerunStep(deps: AppDeps, taskId: string, stepId: string): Promise<Task> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`rerunStep: unknown task ${taskId}`);
  if (!task.typeId && !task.chainRuleId) throw new Error(`rerunStep: task ${taskId} has no type`);
  const active = ruleForTask(deps, task);
  if (!active) throw new Error(`rerunStep: no active rule for task ${taskId}`);

  const result = await rerunRuleStep(
    executorDepsForRule(deps, active),
    active.definition,
    task,
    stepId,
  );

  recordAudit(deps.db, {
    kind: "step_rerun",
    actor: "human",
    taskId,
    typeId: task.typeId,
    ruleId: active.id,
    data: { stepId, version: active.version, log: result.log },
  });
  return updateTask(deps.db, taskId, {
    context: {
      ...task.context,
      ...result.context,
      ruleLog: [...ruleLogFromContext(task.context), result.log],
    },
  });
}

export function getDependents(
  deps: AppDeps,
  taskId: string,
  stepId: string,
): { safe: string[]; unsafe: string[] } {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`getDependents: unknown task ${taskId}`);
  if (!task.typeId && !task.chainRuleId) throw new Error(`getDependents: task ${taskId} has no type`);
  const active = ruleForTask(deps, task);
  if (!active) throw new Error(`getDependents: no active rule for task ${taskId}`);

  const ranStepIds = new Set(ruleLogFromContext(task.context).map((entry) => entry.stepId));
  return findDependentSteps(active.definition, ranStepIds, stepId);
}

export async function confirmTaskType(
  deps: AppDeps,
  taskId: string,
  typeId: string,
): Promise<Task> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`confirmTaskType: unknown task ${taskId}`);
  const type = getTaskType(deps.db, typeId);
  if (!type) throw new Error(`confirmTaskType: unknown type ${typeId}`);

  updateTaskType(deps.db, typeId, { examples: [...type.examples, task.title] });
  recordAudit(deps.db, {
    kind: "type_confirmed",
    actor: "human",
    taskId,
    typeId,
    data: { typeId, candidates: task.typeCandidates },
  });
  const updated = updateTask(deps.db, taskId, {
    typeId,
    typeCandidates: null,
    priority: autoPriority(deps, { ...task, typeId }),
  });
  return processTask(deps, updated);
}

export async function onboardType(
  deps: AppDeps,
  typeId: string,
  description: string,
): Promise<Rule> {
  const type = getTaskType(deps.db, typeId);
  if (!type) throw new Error(`onboardType: unknown type ${typeId}`);

  const active = getActiveRule(deps.db, typeId);
  const buildInput = {
    type,
    description,
    tools: deps.mcp.listTools(),
    models: modelCatalog(deps.modelProvider),
    chainTypes: chainTypeInfo(deps),
    people: builderPeople(deps),
    ...(active
      ? { previousRule: { definition: active.definition, hints: listHintsForRule(deps.db, active.id) } }
      : {}),
  };

  const definition = await buildRule(deps.provider, buildInput);
  return insertRule(deps.db, { typeId, definition });
}

/**
 * Drafts a chain rule for a one-off: the builder runs against a synthetic,
 * unsaved type carrying the user's title and description, with the full chain
 * catalogue so it can spawn existing types.
 */
export async function draftChainRule(
  deps: AppDeps,
  input: { title: string; description: string },
): Promise<RuleDefinition> {
  const now = new Date(deps.now?.() ?? Date.now()).toISOString();
  return buildRule(deps.provider, {
    type: {
      id: "",
      name: input.title,
      description: input.description,
      examples: [],
      status: "proposed",
      defaultPriority: "normal",
      createdAt: now,
      updatedAt: now,
    },
    description: input.description,
    tools: deps.mcp.listTools(),
    models: modelCatalog(deps.modelProvider),
    chainTypes: chainTypeInfo(deps),
    people: builderPeople(deps),
  });
}

/** Runs the newly active rule over every task of its type that was waiting. */
export async function processWaitingTasks(deps: AppDeps, rule: Rule): Promise<void> {
  for (const task of listTasks(deps.db)) {
    if (task.typeId === rule.typeId && task.state === "needs_onboarding") {
      await runRuleForTask(deps, task, rule);
    }
  }
}

export async function activateTypeRule(
  deps: AppDeps,
  ruleId: string,
  options: { background?: boolean; acknowledgedWriteTools?: string[] } = {},
): Promise<Rule> {
  const rule = getRule(deps.db, ruleId);
  if (!rule) throw new Error(`activateTypeRule: unknown rule ${ruleId}`);
  if (!rule.typeId) throw new Error(`activateTypeRule: rule ${ruleId} has no type`);
  assertChainValid(deps, rule.definition, rule.typeId);

  const active = activateRule(deps.db, ruleId);
  updateTaskType(deps.db, rule.typeId, { status: "active" });
  recordAudit(deps.db, {
    kind: "rule_activated",
    actor: "human",
    typeId: rule.typeId,
    ruleId,
    data: { version: active.version, acknowledgedWriteTools: options.acknowledgedWriteTools ?? [] },
  });

  // A rule with an agent step can run for minutes, far longer than an HTTP
  // request should be held open, so callers over HTTP process in the background
  // and watch the board for the tasks to move.
  if (options.background) {
    // Tracked, so `settleBackgroundDrains` (tests, shutdown) waits for it.
    runInBackground(
      processWaitingTasks(deps, active).catch((error) => {
        console.error(`[orchestrator] processing tasks for ${rule.typeId} failed:`, error);
      }),
    );
  } else {
    await processWaitingTasks(deps, active);
  }

  return active;
}

/** Every type a chain step could name, with whether it can run (has an active rule). */
export function chainTypeInfo(deps: AppDeps): ChainTypeInfo[] {
  return listTaskTypes(deps.db).map((type) => ({
    id: type.id,
    name: type.name,
    hasActiveRule: getActiveRule(deps.db, type.id) !== null,
  }));
}

/**
 * Throws when a chain may not be saved or activated: each `validateChain`
 * problem, and a cycle through the types that spawn types, shown by name
 * (`chain cycle: A -> B -> A`). `ownerTypeId` is the type the rule would
 * belong to, null for a one-off. A definition with no `spawn` always passes.
 */
export function assertChainValid(deps: AppDeps, def: RuleDefinition, ownerTypeId: string | null): void {
  const types = chainTypeInfo(deps);
  const problems = validateChain(def, types);
  const cycle = findChainCycle(def, ownerTypeId, (typeId) =>
    typeId === ownerTypeId ? def : (getActiveRule(deps.db, typeId)?.definition ?? null),
  );
  if (cycle) {
    const nameOf = new Map(types.map((t) => [t.id, t.name]));
    problems.push(`chain cycle: ${cycle.map((id) => nameOf.get(id) ?? id).join(" -> ")}`);
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
}

/** States a task is mid-run in; a chain cannot be attached to it then. */
const RUNNING_STATES = new Set<TaskState>(["processing", "waiting", "chain_stopped"]);

/**
 * Saves `def` as this task's own one-off chain and runs it. The rule has no
 * type (`ownerTaskId = taskId`, born active) and the task points at it with
 * `chainRuleId`. The type triage proposed for the task is removed, and the task
 * left without a type, only when nothing else holds on to it: its rules are all
 * drafts (deleted with it), no other task has it, and the task is still
 * `needs_onboarding`.
 */
export async function saveOneOffChain(
  deps: AppDeps,
  taskId: string,
  def: RuleDefinition,
  options: { acknowledgedWriteTools?: string[] } = {},
): Promise<Task> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`saveOneOffChain: unknown task ${taskId}`);
  if (task.chainRuleId) throw new Error(`saveOneOffChain: task ${taskId} already has a one-off chain`);
  if (RUNNING_STATES.has(task.state)) {
    throw new Error(`saveOneOffChain: task ${taskId} is ${task.state}; a chain can't be attached while it runs`);
  }
  assertChainValid(deps, def, null);

  const proposedTypeId = task.typeId;
  const { rule, saved, removedType } = deps.db.transaction(() => {
    const rule = insertRule(deps.db, { typeId: null, ownerTaskId: taskId, definition: def });
    const removedType =
      proposedTypeId !== null &&
      task.state === "needs_onboarding" &&
      // Drafts the builder left at onboarding go with the type (FK cascade);
      // a rule that was ever activated keeps it.
      listRules(deps.db, proposedTypeId).every((r) => r.status === "draft") &&
      !listTasks(deps.db).some((t) => t.id !== taskId && t.typeId === proposedTypeId);
    const { chainProposal: _spent, ...context } = task.context;
    const saved = updateTask(deps.db, taskId, {
      chainRuleId: rule.id,
      context,
      ...(removedType ? { typeId: null } : {}),
    });
    if (removedType && proposedTypeId) deleteTaskType(deps.db, proposedTypeId);
    return { rule, saved, removedType };
  })();

  recordAudit(deps.db, {
    kind: "chain_started",
    actor: "human",
    taskId,
    typeId: saved.typeId,
    ruleId: rule.id,
    data: {
      oneOff: true,
      version: rule.version,
      acknowledgedWriteTools: options.acknowledgedWriteTools ?? [],
      total: listSpawnSteps(def).length,
      ...(removedType ? { removedTypeId: proposedTypeId } : {}),
    },
  });
  return runRuleForTask(deps, saved, rule);
}

/**
 * Starts a chain from scratch (the "several steps" new-task entry): a manual
 * parent task, never triaged or deduplicated, saved either as a one-off chain
 * or as the active rule of a new type, then run.
 */
export async function startChain(
  deps: AppDeps,
  input: {
    title: string;
    body: string;
    definition: RuleDefinition;
    save: { kind: "one_off" } | { kind: "type"; name: string; description: string };
  },
  options: { acknowledgedWriteTools?: string[] } = {},
): Promise<Task> {
  // Checked before anything is created, so a bad chain leaves no stray parent or type.
  assertChainValid(deps, input.definition, null);

  const parent = insertTask(deps.db, {
    sourceId: "manual",
    externalId: crypto.randomUUID(),
    title: input.title,
    body: input.body,
  });
  if (input.save.kind === "one_off") return saveOneOffChain(deps, parent.id, input.definition, options);

  const type = insertTaskType(deps.db, { name: input.save.name, description: input.save.description });
  const rule = insertRule(deps.db, { typeId: type.id, definition: input.definition });
  await activateTypeRule(deps, rule.id, { acknowledgedWriteTools: options.acknowledgedWriteTools ?? [] });
  const typed = updateTask(deps.db, parent.id, {
    typeId: type.id,
    priority: autoPriority(deps, { ...parent, typeId: type.id }),
  });
  return runRuleForTask(deps, typed);
}

/**
 * "Save as type…": moves a task's one-off chain rule into a type, creating the
 * type when given a name, and activates it there as the type's next version
 * (the previous active rule is superseded). The task joins the type; its
 * history, and its `chainRuleId`, stay as they are.
 */
export async function promoteChain(
  deps: AppDeps,
  taskId: string,
  target: { typeId: string } | { name: string; description: string },
  options: { acknowledgedWriteTools?: string[] } = {},
): Promise<Rule> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`promoteChain: unknown task ${taskId}`);
  const rule = task.chainRuleId ? getRule(deps.db, task.chainRuleId) : null;
  if (!rule || rule.typeId !== null || rule.ownerTaskId !== taskId) {
    throw new Error(`promoteChain: task ${taskId} has no one-off chain of its own`);
  }

  const existingTypeId = "typeId" in target ? target.typeId : null;
  if (existingTypeId && !getTaskType(deps.db, existingTypeId)) {
    throw new Error(`promoteChain: unknown type ${existingTypeId}`);
  }
  // Checked before the rule moves: `attachRuleToType` leaves it active, so a
  // rejection after the move would leave the type with two active rules.
  assertChainValid(deps, rule.definition, existingTypeId);

  const typeId =
    "typeId" in target
      ? target.typeId
      : insertTaskType(deps.db, { name: target.name, description: target.description }).id;
  attachRuleToType(deps.db, rule.id, typeId);
  // The type's queued needs_onboarding tasks run in the background, not inside
  // the caller's (HTTP) request.
  const active = await activateTypeRule(deps, rule.id, {
    background: true,
    acknowledgedWriteTools: options.acknowledgedWriteTools ?? [],
  });

  updateTask(deps.db, taskId, { typeId, priority: autoPriority(deps, { ...task, typeId }) });
  recordAudit(deps.db, {
    kind: "chain_promoted",
    actor: "human",
    taskId,
    typeId,
    ruleId: rule.id,
    data: { version: active.version, createdType: existingTypeId === null },
  });
  return getRule(deps.db, rule.id) ?? active;
}

/**
 * A human marks the task finished; the note is kept with the task's context.
 * A human-assigned chain child whose result a later step uses needs a note
 * (`ChainNoteRequired`) while it is its chain's live step; a chain child
 * finishing resumes its parent.
 */
export function completeTask(deps: AppDeps, taskId: string, note?: string): Task {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`completeTask: unknown task ${taskId}`);
  // Only while its chain still waits on it: nothing else will read the note.
  if (task.chainStep?.needsResult && task.assignee === "human" && !note?.trim() && liveChainWait(deps, task)) {
    throw new ChainNoteRequired(task.chainStep.index);
  }
  recordAudit(deps.db, {
    kind: "completed",
    actor: "human",
    taskId,
    typeId: task.typeId,
    data: { note: note?.trim() || null },
  });
  // Closing a waiting or chain-stopped task by hand ends its wait for good; for
  // a chain parent that cancels the chain the same way abandoning it does.
  const chainWait = chainWaitOf(deps, task.id);
  if (cancelWait(deps, task, "completed") && chainWait) {
    recordAudit(deps.db, {
      kind: "chain_abandoned",
      actor: "human",
      taskId,
      typeId: task.typeId,
      ruleId: chainWait.ruleId,
      data: { reason: "completed", childTaskId: chainWait.childTaskId, attempt: chainWait.attempt },
    });
  }
  const { wait: _wait, chainStop: _stop, ...openContext } = task.context;

  const completed = updateTask(deps.db, taskId, {
    state: "done",
    context: {
      ...openContext,
      completedAt: new Date().toISOString(),
      ...(note?.trim() ? { completionNote: note.trim() } : {}),
    },
  });
  onChildSettled(deps, completed);
  // A change left on the task while it couldn't be followed up (e.g. it was
  // `failed`) runs now; this stays synchronous for the HTTP route.
  drainInBackground(deps, completed);
  return completed;
}

/** Undo a completion: back to whoever it was assigned to, or to a human. */
export function reopenTask(deps: AppDeps, taskId: string): Task {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`reopenTask: unknown task ${taskId}`);
  recordAudit(deps.db, { kind: "reopened", actor: "human", taskId, typeId: task.typeId, data: {} });

  const { completedAt: _completedAt, completionNote: _note, ...context } = task.context;
  const reopened = updateTask(deps.db, taskId, {
    state: task.assignee === "ai" ? "assigned_ai" : "assigned_human",
    assignee: task.assignee ?? "human",
    context,
  });
  drainInBackground(deps, reopened);
  return reopened;
}

interface ThreadPass {
  /** Snapshot of that pass's produced context values — context[key] gets
   *  overwritten by the next pass, so the archive carries the values, not
   *  just which steps ran. */
  outputs: Record<string, unknown>;
  /** Tells the UI which step type (ai/agent/mcp_tool) produced each output
   *  key, for the kind badge — the values themselves live in `outputs`. */
  ruleLog: StepLogEntry[];
  handoff?: ResolvedHandoffTarget[];
  assignee: Assignee | null;
  completedAt?: string;
  completionNote?: string;
  closedAt: string;
}

function asThreadArray(value: unknown): ThreadPass[] {
  return Array.isArray(value) ? (value as ThreadPass[]) : [];
}

/** Whether two snapshots of a task are from the same rule pass: every reopen
 *  archives the pass it closes into `context.thread`. */
function samePass(a: Task, b: Task): boolean {
  return asThreadArray(a.context.thread).length === asThreadArray(b.context.thread).length;
}

/** States where a change can't be followed up yet: a rule is running, or the
 *  task hasn't been through triage and a rule. The change waits in
 *  `context.pendingChange` until `drainPendingChange` picks it up. */
const DEFER_CHANGE_STATES = new Set<TaskState>([
  "processing",
  "ingested",
  "needs_type_confirmation",
  "needs_onboarding",
  "needs_dedup_confirmation",
]);

/** States the change flow runs from. */
const REOPENABLE_STATES = new Set<TaskState>(["done", "assigned_ai", "assigned_human", "dismissed"]);

/** New items joined a task's thread, or a known item changed. The poller has
 *  already rebuilt the task's title, body, url and metadata from its items;
 *  this only decides what follows. A task that already passed through a rule
 *  (done, or currently assigned) gets its closed pass archived and the
 *  current active rule run again, so a rule's `agent` steps can resume their
 *  prior session and ask a follow-up instead of starting cold. */
export async function onTaskChanged(deps: AppDeps, task: Task, newItems: SourceItem[]): Promise<Task> {
  // Decide on the stored row, not the caller's snapshot: the task may have
  // moved on (or gained a pending change) since the snapshot was taken.
  task = getTask(deps.db, task.id) ?? task;
  // A stopped chain is a wait too: it ends only by the person's retry, skip or
  // abandon, never by a change on the source.
  if (task.state === "waiting" || task.state === "chain_stopped") return onWaitingTaskChanged(deps, task, newItems);
  if (DEFER_CHANGE_STATES.has(task.state)) {
    const taskId = task.id;
    const fallbackSource = task.sourceId;
    // The poller has already filed each item against this task; its row says
    // which source it came from.
    const entries = newItems.map((item) => ({
      sourceId: rowForTaskKey(deps.db, taskId, item.key)?.sourceId ?? fallbackSource,
      key: item.key,
    }));
    return updateTask(deps.db, task.id, {
      context: { ...task.context, pendingChange: unionEntries(pendingEntries(task.context), entries) },
    });
  }

  // A dismissed item gets a fresh full triage on the new content — what was
  // side-chatter may now be addressed to the user. Triage's own relevance
  // judgment decides; the user's own activity is simply dismissed again.
  if (task.state === "dismissed") return triageAndAssign(deps, task);

  const identity = getResolvedIdentity(deps.db, task.sourceId);
  const type = task.typeId ? getTaskType(deps.db, task.typeId) : null;
  if (type) {
    const verdict = await assessReopenRelevance(deps.provider, task, type, newItems, identity);
    if (!verdict.relevant) {
      // State and the rule's outputs stay as they are — this is what stops a
      // rule's own write-back from reopening the task in a loop.
      recordAudit(deps.db, {
        kind: "reopen_skipped",
        actor: "system",
        taskId: task.id,
        typeId: task.typeId,
        data: { keys: newItems.map((item) => item.key), reason: verdict.reason ?? null },
      });
      return task;
    }
  }

  // Every reopenable state but `dismissed` implies a type was assigned —
  // defensive only, not a real path.
  if (!task.typeId) return task;

  const pass: ThreadPass = {
    outputs: Object.fromEntries(
      ruleLogFromContext(task.context)
        .filter((e) => e.output && e.type !== "assign")
        .map((e) => [e.output as string, task.context[e.output as string]]),
    ),
    ruleLog: ruleLogFromContext(task.context),
    handoff: task.context.handoff as ResolvedHandoffTarget[] | undefined,
    assignee: task.assignee,
    completedAt: task.context.completedAt as string | undefined,
    completionNote: task.context.completionNote as string | undefined,
    closedAt: new Date().toISOString(),
  };

  const { completedAt: _completedAt, completionNote: _note, ...restContext } = task.context;

  const reopened = updateTask(deps.db, task.id, {
    state: "processing",
    assignee: null,
    assigneePersonId: null,
    context: {
      ...restContext,
      isFollowUp: "true",
      thread: [...asThreadArray(task.context.thread), pass],
    },
  });

  return runRuleForTask(deps, reopened);
}

/**
 * A change on a waiting or chain-stopped task never reopens it. If its wait
 * ends on a reply and the change is relevant, the wait ends as `replied` (the
 * poller has already refreshed the task's content); otherwise it is recorded
 * and the task keeps waiting. A stopped chain always keeps waiting for the
 * person: nothing continues on its own after a failure.
 */
async function onWaitingTaskChanged(deps: AppDeps, task: Task, newItems: SourceItem[]): Promise<Task> {
  const stopped = task.state === "chain_stopped";
  const skip = (reason: string | null): Task => {
    recordAudit(deps.db, {
      kind: "reopen_skipped",
      actor: "system",
      taskId: task.id,
      typeId: task.typeId,
      data: {
        keys: newItems.map((item) => item.key),
        reason,
        waiting: true,
        ...(stopped ? { chainStopped: true } : {}),
      },
    });
    return task;
  };

  if (stopped) return skip("the chain is stopped: retry, skip or abandon it first");

  const wait = getWait(deps.db, task.id);
  if (!wait || !wait.endsOn.includes("reply")) return skip("this wait does not end on a reply");

  const type = task.typeId ? getTaskType(deps.db, task.typeId) : null;
  if (type) {
    const identity = getResolvedIdentity(deps.db, task.sourceId);
    const verdict = await assessReopenRelevance(deps.provider, task, type, newItems, identity);
    if (!verdict.relevant) return skip(verdict.reason ?? null);
  }

  const resumed = await resumeWait(deps, task.id, "replied", "source");
  if (resumed) return resumed;
  // Something else ended the wait during the relevance check; the change is
  // followed up from wherever the task is now.
  const current = getTask(deps.db, task.id);
  if (!current) return task;
  return current.state === "waiting" ? current : onTaskChanged(deps, current, newItems);
}

/** Runs the change flow once for a change that was deferred while the task
 *  was busy, now that it sits in a state the flow runs from. A no-op
 *  otherwise. Entries with no item row left are skipped. The flag is cleared
 *  before the flow runs, which bounds the recursion; if the flow throws, the
 *  entries are put back so the change is never silently dropped. */
export async function drainPendingChange(deps: AppDeps, task: Task): Promise<Task> {
  const current = getTask(deps.db, task.id);
  if (!current) return task;
  const entries = pendingEntries(current.context);
  // A waiting task isn't reopenable, but a change deferred while its rule ran
  // up to the wait can still be the reply that ends it (see onTaskChanged).
  if (!entries.length || !(REOPENABLE_STATES.has(current.state) || current.state === "waiting")) return current;

  const { pendingChange: _pending, ...context } = current.context;
  const cleared = updateTask(deps.db, current.id, { context });
  const newItems: SourceItem[] = [];
  for (const { sourceId, key } of entries) {
    const row = getItemRow(deps.db, sourceId, key);
    if (!row) continue;
    newItems.push({
      key: row.key,
      ...(row.threadKey ? { threadKey: row.threadKey } : {}),
      ...(row.version ? { version: row.version } : {}),
      occurredAt: row.occurredAt ?? row.firstSeenAt,
      title: row.title ?? "",
      body: row.body ?? "",
      ...(row.url ? { url: row.url } : {}),
      metadata: row.metadata,
      participants: row.participants,
    });
  }
  if (!newItems.length) return cleared;
  try {
    return await onTaskChanged(deps, cleared, newItems);
  } catch (error) {
    addPendingEntries(deps, current.id, entries);
    throw error;
  }
}

export async function skipOnboarding(deps: AppDeps, taskId: string): Promise<Task> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`skipOnboarding: unknown task ${taskId}`);
  recordAudit(deps.db, { kind: "onboarding_skipped", actor: "human", taskId, typeId: task.typeId, data: {} });
  const skipped = updateTask(deps.db, taskId, {
    state: "assigned_human",
    assignee: "human",
    assigneePersonId: firstSourceAssigneePersonId(deps.db, taskId),
  });
  return drainQuietly(deps, skipped);
}

interface MergedFromRecord {
  taskId: string;
  sourceId: string;
  externalId: string;
  url: string | null;
  title: string;
  mergedAt: string;
}

function asMergedFromArray(value: unknown): MergedFromRecord[] {
  return Array.isArray(value) ? (value as MergedFromRecord[]) : [];
}

/** The one place a duplicate task's row goes away: appends its source
 *  reference onto the kept task's context, then deletes it outright. */
export function mergeTasks(deps: AppDeps, duplicateTaskId: string, intoTaskId: string): Task {
  const duplicate = getTask(deps.db, duplicateTaskId);
  const target = getTask(deps.db, intoTaskId);
  if (!duplicate) throw new Error(`mergeTasks: unknown task ${duplicateTaskId}`);
  if (!target) throw new Error(`mergeTasks: unknown task ${intoTaskId}`);
  if (duplicate.state === "processing" || target.state === "processing") {
    // The target side matters too: runRuleForTask snapshots `context` when a
    // rule starts and overwrites the whole column with its own result when
    // it finishes, so a mergedFrom record written mid-run would be silently
    // clobbered right after the duplicate's row is already gone — losing the
    // only trace that the duplicate ever existed.
    throw new Error("mergeTasks: cannot merge while either task is currently processing");
  }
  if (chainWaitOf(deps, duplicate.id)) {
    // Deleting it would orphan its steps' tasks, its one-off rule and its wait.
    // Merging into a chain parent is fine: it survives, its wait untouched.
    throw new Error(
      "mergeTasks: this task is running a chain; finish, abandon or complete the chain before marking it a duplicate",
    );
  }

  const record: MergedFromRecord = {
    taskId: duplicate.id,
    sourceId: duplicate.sourceId,
    externalId: duplicate.externalId,
    url: duplicate.url,
    title: duplicate.title,
    mergedAt: new Date().toISOString(),
  };
  // A change deferred on the duplicate (it waited in needs_dedup_confirmation)
  // belongs to the surviving task now.
  const carried = pendingEntries(duplicate.context);
  const updated = updateTask(deps.db, target.id, {
    context: {
      ...target.context,
      mergedFrom: [...asMergedFromArray(target.context.mergedFrom), record],
      ...(carried.length ? { pendingChange: unionEntries(pendingEntries(target.context), carried) } : {}),
    },
  });
  // One entry on each side, so the trail is findable from either task — the
  // duplicate's own entry outlives its row (audit_log has no foreign keys).
  recordAudit(deps.db, {
    kind: "merged",
    actor: "human",
    taskId: duplicate.id,
    typeId: duplicate.typeId,
    data: { intoTaskId: target.id, sourceId: duplicate.sourceId, externalId: duplicate.externalId },
  });
  recordAudit(deps.db, {
    kind: "merged",
    actor: "human",
    taskId: target.id,
    typeId: target.typeId,
    data: { duplicateTaskId: duplicate.id, sourceId: duplicate.sourceId, externalId: duplicate.externalId },
  });
  // Deleting the duplicate cascades its participants away; keep them on the target.
  moveParticipants(deps.db, duplicate.id, target.id);
  // The item record is the routing truth: repointed rows keep a re-listed
  // item from coming back as a new task, and send a later reply on the
  // merged-away conversation to the surviving one.
  repointTask(deps.db, duplicate.id, target.id);
  // A wait on the duplicate goes with it; the surviving task keeps its own.
  cancelWait(deps, duplicate, "merged");
  // A chain child merged away ends its step: done only if the survivor is.
  onChildSettled(deps, duplicate, updated);
  deleteTask(deps.db, duplicate.id);
  if (carried.length) drainInBackground(deps, updated);
  return updated;
}

/** A human resolving an AI-detected `needs_dedup_confirmation` pause.
 *  Dismissal (isDuplicate: false) never requires a live candidate — the
 *  candidate task may since have been deleted (merged away itself, or
 *  removed by hand), and a human must always be able to say "keep this
 *  one" regardless, or the task is stuck with no way forward. */
export async function resolveDuplicate(deps: AppDeps, taskId: string, isDuplicate: boolean): Promise<Task> {
  const task = getTask(deps.db, taskId);
  if (!task) throw new Error(`resolveDuplicate: unknown task ${taskId}`);

  if (isDuplicate) {
    if (!task.dedupCandidateId) {
      throw new Error(`resolveDuplicate: task ${taskId} has no pending duplicate candidate`);
    }
    return mergeTasks(deps, task.id, task.dedupCandidateId);
  }

  recordAudit(deps.db, {
    kind: "duplicate_dismissed",
    actor: "human",
    taskId,
    typeId: task.typeId,
    data: { candidateTaskId: task.dedupCandidateId },
  });
  const cleared = updateTask(deps.db, task.id, { dedupCandidateId: null });
  return triageAndAssign(deps, cleared);
}

/** A human manually tagging any task as a duplicate of any other, independent of detection. */
export function markDuplicate(deps: AppDeps, taskId: string, ofTaskId: string): Task {
  if (taskId === ofTaskId) throw new Error("markDuplicate: a task cannot be a duplicate of itself");
  return mergeTasks(deps, taskId, ofTaskId);
}
