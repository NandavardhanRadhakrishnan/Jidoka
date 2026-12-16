import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { insertTask, getTask, updateTask, listChildren } from "../src/repo/tasks";
import { insertTaskType } from "../src/repo/taskTypes";
import { insertRule, activateRule } from "../src/repo/rules";
import { deleteWait, getWait } from "../src/repo/taskWaits";
import { listAudit } from "../src/repo/audit";
import type { RuleDefinition, RuleStep } from "../src/domain/rule";
import type { Task } from "../src/domain/task";
import type { AiProvider } from "../src/ai/provider";
import {
  runRuleForTask,
  getDependents,
  settleBackgroundDrains,
  onTaskChanged,
  completeTask,
  retriageTask,
  retriageOpenTasksForType,
  type AppDeps,
} from "../src/orchestrator";
import { updateTaskType } from "../src/repo/taskTypes";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

type Db = ReturnType<typeof freshDb>;

const T0 = Date.parse("2026-12-01T00:00:00.000Z");

const sample = { sourceId: "manual", externalId: "p1", title: "Onboard Dana", body: "Dana starts Monday" };

/** A stub provider (replies in order) and an MCP stub that records nothing. */
function harness(db: Db, replies: string[] = []) {
  let i = 0;
  const provider: AiProvider = {
    id: "stub",
    async complete() {
      return { text: replies[i++] ?? "", toolCalls: [] };
    },
  };
  const providerCalls = () => i;
  const app: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async (_s, tool) => `${tool} ok` },
    now: () => T0,
  };
  return { app, providerCalls };
}

const toHuman: RuleDefinition = { steps: [{ id: "h", type: "assign", to: "human" }] };

function typeWithRule(db: Db, name: string, definition: RuleDefinition = toHuman) {
  const type = insertTaskType(db, { name, description: `${name} tasks` });
  const rule = activateRule(db, insertRule(db, { typeId: type.id, definition }).id);
  return { type, rule };
}

type SpawnInput = Partial<Extract<RuleStep, { type: "spawn" }>>;

function spawn(id: string, output: string, taskType: string, over: SpawnInput = {}): RuleStep {
  return { id, type: "spawn", output, taskType, ...over };
}

/** [spawn → type, assign human]. */
function chainOf(taskType: string, over: SpawnInput = {}): RuleDefinition {
  return { steps: [spawn("s1", "step1", taskType, over), { id: "end", type: "assign", to: "human" }] };
}

/** Two types each with a rule that assigns to a human, and a parent type whose rule spawns one of them. */
function setup(db: Db, over: SpawnInput = {}, parentInput: Partial<typeof sample> = {}) {
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const parentType = typeWithRule(db, "New hire", chainOf(a.type.id, over));
  const parent = updateTask(db, insertTask(db, { ...sample, ...parentInput }).id, { typeId: parentType.type.id });
  return { a, b, parentType, parent };
}

function audits(db: Db, taskId: string, kind: string) {
  return listAudit(db, { taskId }).filter((e) => e.kind === kind);
}

test("a spawn parks the parent in waiting with exactly one child of the spawned type", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { a, parent, parentType } = setup(db);

  const result = await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  expect(result.state).toBe("waiting");
  expect(getTask(db, parent.id)?.state).toBe("waiting");

  const children = listChildren(db, parent.id);
  expect(children).toHaveLength(1);
  const child = getTask(db, children[0]!.id)!;
  expect(child.typeId).toBe(a.type.id);
  expect(child.state).toBe("assigned_human");
  expect(child.parentId).toBe(parent.id);
  expect(child.sourceId).toBe("chain");
  expect(child.externalId).toBe(`${parent.id}:s1:1`);
  expect(child.chainStep).toEqual({ stepId: "s1", index: 1, total: 1, attempt: 1, needsResult: false });
  expect(child.context.parent).toEqual({ id: parent.id, stepId: "s1" });
  expect(child.context.chain).toEqual({});

  const wait = getWait(db, parent.id);
  expect(wait).not.toBeNull();
  expect(wait!.childTaskId).toBe(child.id);
  expect(wait!.attempt).toBe(1);
  expect(wait!.ruleId).toBe(parentType.rule.id);
  expect(wait!.who).toBe(child.title);

  const parked = getTask(db, parent.id)!;
  expect(parked.context.wait).toEqual({
    who: child.title,
    note: null,
    wakeAt: null,
    endsOn: [],
    chain: { index: 1, total: 1, childTaskId: child.id, stepId: "s1" },
  });

  expect(audits(db, parent.id, "chain_started")).toHaveLength(1);
  const started = audits(db, parent.id, "chain_step_started");
  expect(started).toHaveLength(1);
  expect(started[0]!.data).toMatchObject({ stepId: "s1", childTaskId: child.id, attempt: 1, index: 1, total: 1 });
});

test("settling the same spawn twice reuses the child instead of creating a second", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const first = listChildren(db, parent.id)[0]!;

  // A second pass over the same spawn (e.g. recovering a run) hits the same key.
  await runRuleForTask(app, getTask(db, parent.id)!);
  await settleBackgroundDrains();

  const children = listChildren(db, parent.id);
  expect(children).toHaveLength(1);
  expect(children[0]!.id).toBe(first.id);
  expect(getWait(db, parent.id)?.childTaskId).toBe(first.id);
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  // The reused child is not started a second time, and the chain started once.
  expect(audits(db, first.id, "rule_ran")).toHaveLength(1);
  expect(audits(db, parent.id, "chain_started")).toHaveLength(1);
});

test("an untitled child is named '<type name>: <parent title>' and gets the parent's body", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  const child = listChildren(db, parent.id)[0]!;
  expect(child.title).toBe("Order laptop: Onboard Dana");
  expect(child.body).toBe("Dana starts Monday");
});

test("a templated title and brief become the child's title and body", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db, { title: "Laptop for {{task.title}}", brief: "Order a 14-inch laptop for {{task.title}}" });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  const child = listChildren(db, parent.id)[0]!;
  expect(child.title).toBe("Laptop for Onboard Dana");
  expect(child.body).toBe("Order a 14-inch laptop for Onboard Dana");
  expect(getTask(db, parent.id)?.context.wait).toMatchObject({ who: "Laptop for Onboard Dana" });
});

test("a step's index, total and needsResult come from the rule's spawn steps", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const parentType = typeWithRule(db, "New hire", {
    steps: [
      spawn("s1", "step1", a.type.id),
      spawn("s2", "step2", b.type.id, { brief: "Laptop: {{chain.step1.note}}" }),
      { id: "end", type: "assign", to: "human" },
    ],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  const child = listChildren(db, parent.id)[0]!;
  expect(child.chainStep).toEqual({ stepId: "s1", index: 1, total: 2, attempt: 1, needsResult: true });
  expect(getTask(db, parent.id)?.context.wait).toMatchObject({ chain: { index: 1, total: 2, stepId: "s1" } });
});

test("a one-off parent (no type, chainRuleId set) runs its own rule", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const a = typeWithRule(db, "Order laptop");
  const parent = insertTask(db, sample);
  const rule = insertRule(db, { typeId: null, ownerTaskId: parent.id, definition: chainOf(a.type.id) });
  const withRule = updateTask(db, parent.id, { chainRuleId: rule.id });

  const result = await runRuleForTask(app, withRule);
  await settleBackgroundDrains();

  expect(result.state).toBe("waiting");
  const children = listChildren(db, parent.id);
  expect(children).toHaveLength(1);
  expect(children[0]!.typeId).toBe(a.type.id);
  expect(getTask(db, children[0]!.id)?.state).toBe("assigned_human");
  expect(getWait(db, parent.id)?.ruleId).toBe(rule.id);
  expect(getDependents(app, parent.id, "s1")).toEqual({ safe: [], unsafe: [] });
});

/** A parent task under `ancestors` levels of chain parents. */
function nested(db: Db, ancestors: number, typeId: string): Task {
  let parentId: string | null = null;
  for (let i = 0; i < ancestors; i++) {
    parentId = insertTask(db, { ...sample, externalId: `anc${i}`, parentId }).id;
  }
  return updateTask(db, insertTask(db, { ...sample, externalId: "deep", parentId }).id, { typeId });
}

test("a parent nested under 5 chain parents fails with the nesting message and spawns nothing", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parentType } = setup(db);
  const deep = nested(db, 5, parentType.type.id);

  const result = await runRuleForTask(app, deep);
  await settleBackgroundDrains();

  expect(result.state).toBe("failed");
  expect(String(result.context.error)).toContain("chain nesting deeper than 5");
  expect(listChildren(db, deep.id)).toHaveLength(0);
  expect(getWait(db, deep.id)).toBeNull();
});

test("a parent nested under 4 chain parents may still spawn", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parentType } = setup(db);
  const deep = nested(db, 4, parentType.type.id);

  const result = await runRuleForTask(app, deep);
  await settleBackgroundDrains();

  expect(result.state).toBe("waiting");
  expect(listChildren(db, deep.id)).toHaveLength(1);
});

test("a spawn naming a type that does not exist fails the parent clearly", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const parentType = typeWithRule(db, "New hire", chainOf("no-such-type"));
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  const result = await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  expect(result.state).toBe("failed");
  expect(String(result.context.error)).toContain("no-such-type");
  expect(String(result.context.error)).toContain("does not exist");
  expect(listChildren(db, parent.id)).toHaveLength(0);
  expect(getWait(db, parent.id)).toBeNull();
});

test("a spawn of a type with no active rule fails the parent, naming the type", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const bare = insertTaskType(db, { name: "Order desk", description: "d" });
  const parentType = typeWithRule(db, "New hire", chainOf(bare.id));
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  const result = await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  expect(result.state).toBe("failed");
  expect(String(result.context.error)).toContain("Order desk");
  expect(String(result.context.error)).toContain("no active rule");
  expect(listChildren(db, parent.id)).toHaveLength(0);
});

test("a child whose own rule spawns becomes a parent in turn", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const leaf = typeWithRule(db, "Order laptop");
  const middle = typeWithRule(db, "Equip hire", chainOf(leaf.type.id));
  const top = typeWithRule(db, "New hire", chainOf(middle.type.id));
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: top.type.id });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  const mid = listChildren(db, parent.id)[0]!;
  expect(getTask(db, mid.id)?.state).toBe("waiting");
  const grandchildren = listChildren(db, mid.id);
  expect(grandchildren).toHaveLength(1);
  expect(getTask(db, grandchildren[0]!.id)?.state).toBe("assigned_human");
});

const RELEVANT = JSON.stringify({ relevant: true });

test("a reopened parent whose earlier child is done spawns a new attempt and parks on it", async () => {
  const db = freshDb();
  const { app } = harness(db, [RELEVANT]);
  const { parent } = setup(db);

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const first = listChildren(db, parent.id)[0]!;
  completeTask(app, first.id, "laptop ordered");
  await settleBackgroundDrains();
  // The parent's chain ran to its end (what Task 5's resume will do).
  deleteWait(db, parent.id);
  updateTask(db, parent.id, { state: "done", assignee: "human" });

  // A new message on the parent reopens it and reruns its rule from the top.
  await onTaskChanged(app, getTask(db, parent.id)!, [
    { key: "m2", occurredAt: "2026-12-02T00:00:00.000Z", title: "Re: Onboard Dana", body: "Start moved" },
  ]);
  await settleBackgroundDrains();

  const children = listChildren(db, parent.id);
  expect(children).toHaveLength(2);
  const second = getTask(db, children[1]!.id)!;
  expect(second.id).not.toBe(first.id);
  expect(second.externalId).toBe(`${parent.id}:s1:2`);
  expect(second.chainStep?.attempt).toBe(2);
  expect(second.state).toBe("assigned_human");
  expect(getTask(db, first.id)?.state).toBe("done");

  expect(getTask(db, parent.id)?.state).toBe("waiting");
  const wait = getWait(db, parent.id)!;
  expect(wait.childTaskId).toBe(second.id);
  expect(wait.attempt).toBe(2);
  expect(getTask(db, parent.id)?.context.wait).toMatchObject({ chain: { childTaskId: second.id } });
  expect(audits(db, parent.id, "chain_step_started").map((e) => e.data.attempt)).toEqual([2, 1]);
});

test("a failed latest attempt is not reused; the next attempt is, while it is open", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const first = listChildren(db, parent.id)[0]!;
  updateTask(db, first.id, { state: "failed" });

  await runRuleForTask(app, getTask(db, parent.id)!);
  await settleBackgroundDrains();
  const afterFail = listChildren(db, parent.id);
  expect(afterFail).toHaveLength(2);
  const second = afterFail[1]!;
  expect(second.chainStep?.attempt).toBe(2);
  expect(getWait(db, parent.id)?.childTaskId).toBe(second.id);

  await runRuleForTask(app, getTask(db, parent.id)!);
  await settleBackgroundDrains();
  expect(listChildren(db, parent.id)).toHaveLength(2);
  expect(getWait(db, parent.id)?.childTaskId).toBe(second.id);
  expect(getWait(db, parent.id)?.attempt).toBe(2);
});

test("re-triage never touches a chain child's fixed type", async () => {
  const db = freshDb();
  const { a, b, parent } = setup(db);
  const reclassify = JSON.stringify({ scores: [{ typeId: b.type.id, confidence: 0.95 }], proposal: null });
  const { app, providerCalls } = harness(db, [reclassify, reclassify]);

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = listChildren(db, parent.id)[0]!;
  // An ordinary task of the same type, which the same reply does move.
  const plain = updateTask(db, insertTask(db, { ...sample, externalId: "plain" }).id, {
    typeId: a.type.id,
    state: "assigned_human",
    assignee: "human",
  });

  updateTaskType(db, a.type.id, { description: "Laptops and other hardware" });
  await retriageOpenTasksForType(app, a.type.id);
  await settleBackgroundDrains();

  expect(providerCalls()).toBe(1);
  expect(getTask(db, plain.id)?.typeId).toBe(b.type.id);
  expect(getTask(db, child.id)?.typeId).toBe(a.type.id);
  expect(getTask(db, child.id)?.state).toBe("assigned_human");

  const direct = await retriageTask(app, getTask(db, child.id)!);
  expect(direct.typeId).toBe(a.type.id);
  expect(providerCalls()).toBe(1);
  expect(audits(db, child.id, "triaged")).toHaveLength(0);
});
