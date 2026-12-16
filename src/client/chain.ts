import type { Task } from "../domain/task";
import type { RuleStep } from "../domain/rule";
import { ApiError, type ChainSave, type ChainStepView } from "./api";
import { readChainProgress, readChainStop } from "./columns";

/** Label and CSS class for one stepper entry. */
export function chainStepView(status: ChainStepView["status"]): { label: string; cls: string } {
  switch (status) {
    case "done":
      return { label: "done", cls: "chain-step-done" };
    case "current":
      return { label: "current", cls: "chain-step-current" };
    case "stopped":
      return { label: "failed", cls: "chain-step-stopped" };
    case "skipped":
      return { label: "skipped", cls: "chain-step-skipped" };
    case "pending":
      return { label: "not started", cls: "chain-step-pending" };
  }
}

/** A human child the waiting parent is on, whose result a later step uses, must be completed with a note. */
export function noteRequiredFor(task: Task, parent: Task | undefined): boolean {
  if (!task.chainStep?.needsResult || task.assignee !== "human" || !parent) return false;
  if (parent.state !== "waiting") return false;
  return readChainProgress(parent.context)?.childTaskId === task.id;
}

/**
 * The note field's label. Which later step reads the note is not recorded (only
 * that one does), so it names none; the server's error says the same.
 */
export function noteLabelFor(_task: Task): string {
  return "A later step will use this";
}

/**
 * Whether `task` is the step its chain parent stopped on: the parent is
 * `chain_stopped` on this step and `task` is that step's latest attempt. The
 * parent's Retry, Skip and Abandon are then the actions; completing the child
 * by hand would change nothing (its result is never read).
 */
export function parentStoppedOnTask(task: Task, tasks: Task[]): boolean {
  const step = task.chainStep;
  if (!task.parentId || !step) return false;
  const parent = tasks.find((t) => t.id === task.parentId);
  if (!parent || parent.state !== "chain_stopped") return false;
  if (readChainStop(parent.context)?.stepId !== step.stepId) return false;
  const latest = Math.max(
    ...tasks.filter((t) => t.parentId === task.parentId && t.chainStep?.stepId === step.stepId).map((t) => t.chainStep!.attempt),
  );
  return step.attempt >= latest;
}

/** A chain parent waiting on a step, or stopped: one that must not be merged away as a duplicate. */
export function isLiveChainParent(task: Task): boolean {
  return task.state === "chain_stopped" || (task.state === "waiting" && readChainProgress(task.context) !== null);
}

/** The confirm shown before abandoning a stopped chain. */
export function abandonConfirmText(title: string): string {
  return `Abandon the chain "${title}"?\n\nSteps not yet started will never be created. Finished steps stay as they are; nothing is rolled back.`;
}

/** A spawn step can only run a type that has an active rule. */
export function spawnableTypes<T extends { activeRuleId: string | null }>(types: T[]): T[] {
  return types.filter((t) => t.activeRuleId !== null);
}

/** Output keys of the spawn steps before `stepId`, the only ones its `pass` may name. */
export function earlierSpawnOutputs(steps: RuleStep[], stepId: string): string[] {
  const at = steps.findIndex((s) => s.id === stepId);
  return steps
    .slice(0, at === -1 ? 0 : at)
    .flatMap((s) => (s.type === "spawn" && s.output ? [s.output] : []));
}

/** The write tools a 400 from a gated route asks to be acknowledged; null when the error is not that. */
export function writeToolsFromError(error: unknown): string[] | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body as { required?: unknown } | undefined;
  const required = body?.required;
  return Array.isArray(required) && required.every((r) => typeof r === "string") ? (required as string[]) : null;
}

/** The waiting panel's "Ends when ..." line; a chain wait also ends when its current step does. */
export function waitEndsText(ends: string[], isChainWait: boolean): string {
  const all = isChainWait ? ["the current step finishes", ...ends] : ends;
  return `Ends when ${all.join(", or when ")}.`;
}

/** The ordered types triage proposed for a new-type task; null when there is no usable proposal. */
export function readChainProposal(context: Record<string, unknown>): { typeId: string; reason: string }[] | null {
  const steps = (context.chainProposal as { steps?: unknown } | undefined)?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const out: { typeId: string; reason: string }[] = [];
  for (const s of steps) {
    const typeId = (s as { typeId?: unknown } | null)?.typeId;
    if (typeof typeId !== "string") return null;
    const reason = (s as { reason?: unknown }).reason;
    out.push({ typeId, reason: typeof reason === "string" ? reason : "" });
  }
  return out;
}

/** A copy of `list` with the item at `index` moved by `delta`; a move off either end changes nothing. */
export function moveItem<T>(list: T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (to < 0 || to >= list.length) return list;
  const next = list.slice();
  [next[index], next[to]] = [next[to]!, next[index]!];
  return next;
}

/** The compose route's body for the ticked steps, in order; null when none is ticked. */
export function composeInputFromSteps(
  steps: { typeId: string; ticked: boolean }[],
): { steps: { typeId: string }[] } | null {
  const ticked = steps.filter((s) => s.ticked).map((s) => ({ typeId: s.typeId }));
  return ticked.length > 0 ? { steps: ticked } : null;
}

/** The new-task dialog's second mode. A placeholder label: reword it here and it changes everywhere. */
export const SEVERAL_LABEL = "Several steps";

/** The `save` payload of a started chain; null when a permanent save lacks a name or description (the server requires both). */
export function chainSaveFor(kind: "one_off" | "type", name: string, description: string): ChainSave | null {
  if (kind === "one_off") return { kind: "one_off" };
  const n = name.trim();
  const d = description.trim();
  return n && d ? { kind: "type", name: n, description: d } : null;
}

/** Whether a rule starts a chain: it has a spawn step, at the top level or inside a branch. */
export function hasSpawnStep(definition: { steps: RuleStep[] }): boolean {
  const any = (steps: RuleStep[]): boolean =>
    steps.some(
      (s) =>
        s.type === "spawn" ||
        (s.type === "branch" && (Object.values(s.cases).some(any) || (s.default ? any(s.default) : false))),
    );
  return any(definition.steps);
}
