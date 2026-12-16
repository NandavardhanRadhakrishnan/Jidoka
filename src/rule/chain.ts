import type { RuleDefinition, RuleStep } from "../domain/rule";

type SpawnStep = Extract<RuleStep, { type: "spawn" }>;

/** Steps depth-first in document order, branch cases then default. */
function flatten(steps: RuleStep[]): RuleStep[] {
  const out: RuleStep[] = [];
  for (const step of steps) {
    out.push(step);
    if (step.type === "branch") {
      for (const body of Object.values(step.cases)) out.push(...flatten(body));
      if (step.default) out.push(...flatten(step.default));
    }
  }
  return out;
}

export function listSpawnSteps(def: RuleDefinition): SpawnStep[] {
  return flatten(def.steps).filter((s): s is SpawnStep => s.type === "spawn");
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out);
}

/** Strings of a step that may hold templates; a branch contributes only its own `on`. */
function stepStrings(step: RuleStep): string[] {
  const out: string[] = [];
  if (step.type === "branch") {
    out.push(step.on);
  } else if (step.type === "spawn") {
    for (const v of [step.title, step.brief]) if (v !== undefined) out.push(v);
  } else {
    collectStrings(step, out);
  }
  return out;
}

function chainRefs(text: string): Set<string> {
  const refs = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
    const ref = /^(?:context\.)?chain\.(\w+)/.exec(m[1]!);
    if (ref) refs.add(ref[1]!);
  }
  return refs;
}

export function needsResult(def: RuleDefinition, stepId: string): boolean {
  const flat = flatten(def.steps);
  const index = flat.findIndex((s) => s.id === stepId);
  if (index < 0) return false;
  const step = flat[index]!;
  const output = "output" in step ? (step.output as string) : undefined;
  if (!output) return false;
  for (const later of flat.slice(index + 1)) {
    if (later.type === "spawn" && later.pass?.includes(output)) return true;
    for (const text of stepStrings(later)) if (chainRefs(text).has(output)) return true;
  }
  return false;
}

export type ChainTypeInfo = { id: string; name: string; hasActiveRule: boolean };

export function validateChain(def: RuleDefinition, types: ChainTypeInfo[]): string[] {
  const problems: string[] = [];
  const byId = new Map(types.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const reportedDup = new Set<string>();
  const noRuleReported = new Set<string>();
  const unknownReported = new Set<string>();
  for (const step of listSpawnSteps(def)) {
    const type = byId.get(step.taskType);
    if (!type) {
      if (!unknownReported.has(step.taskType)) {
        unknownReported.add(step.taskType);
        problems.push(`Spawn "${step.id}" targets unknown task type "${step.taskType}"`);
      }
    } else if (!type.hasActiveRule && !noRuleReported.has(type.id)) {
      noRuleReported.add(type.id);
      problems.push(`Task type "${type.name}" has no active rule, so it cannot be spawned`);
    }
    if (seen.has(step.output) && !reportedDup.has(step.output)) {
      reportedDup.add(step.output);
      problems.push(`Duplicate spawn output "${step.output}"`);
    }
    for (const name of step.pass ?? []) {
      if (seen.has(name)) continue;
      const later = listSpawnSteps(def).some((s) => s.output === name);
      problems.push(
        later
          ? `Spawn "${step.id}" passes "${name}", which is produced by a later step`
          : `Spawn "${step.id}" passes unknown output "${name}"`,
      );
    }
    seen.add(step.output);
  }
  return problems;
}

export function findChainCycle(
  def: RuleDefinition,
  ownerTypeId: string | null,
  activeDefinitionOf: (typeId: string) => RuleDefinition | null,
): string[] | null {
  const done = new Set<string>();
  const visit = (targets: string[], stack: string[]): string[] | null => {
    for (const id of targets) {
      const at = stack.indexOf(id);
      if (at >= 0) return [...stack.slice(at), id];
      if (done.has(id)) continue;
      const next = activeDefinitionOf(id);
      const found = next
        ? visit(
            listSpawnSteps(next).map((s) => s.taskType),
            [...stack, id],
          )
        : null;
      if (found) return found;
      done.add(id);
    }
    return null;
  };
  return visit(
    listSpawnSteps(def).map((s) => s.taskType),
    ownerTypeId ? [ownerTypeId] : [],
  );
}

export function buildChainDefinition(
  steps: { typeId: string; typeName: string; brief?: string }[],
  closing: "human" | "ai",
): RuleDefinition {
  const spawns: RuleStep[] = steps.map((s, i) => ({
    id: `chain${i + 1}`,
    type: "spawn",
    output: `step${i + 1}`,
    taskType: s.typeId,
    ...(s.brief ? { brief: s.brief } : {}),
  }));
  const closer: RuleStep =
    closing === "human"
      ? { id: "chain_done", type: "assign", to: "human", note: "Chain finished" }
      : { id: "chain_done", type: "assign", to: "ai" };
  return { steps: [...spawns, closer] };
}
