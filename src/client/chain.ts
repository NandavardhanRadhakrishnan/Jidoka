import type { Task } from "../domain/task";
import type { RuleStep } from "../domain/rule";
import { ApiError, type ChainStepView } from "./api";
import { readChainProgress } from "./columns";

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

/** The note field's label: names the step that reads the note (indexes are 1-based). */
export function noteLabelFor(task: Task): string {
  return `Step ${(task.chainStep?.index ?? 0) + 1} will use this`;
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
