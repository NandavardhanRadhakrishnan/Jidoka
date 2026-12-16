import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { insertTask, getTask, updateTask, listChildren, listTasks } from "../src/repo/tasks";
import { insertTaskType } from "../src/repo/taskTypes";
import { insertRule, activateRule } from "../src/repo/rules";
import { claimWait, deleteWait, getWait, markWaitStopped, restartWait } from "../src/repo/taskWaits";
import { listAudit } from "../src/repo/audit";
import type { RuleDefinition, RuleStep } from "../src/domain/rule";
import type { Task } from "../src/domain/task";
import type { AiProvider } from "../src/ai/provider";
import type { AgentRunner } from "../src/agent/runner";
import {
  runRuleForTask,
  getDependents,
  settleBackgroundDrains,
  onTaskChanged,
  completeTask,
  reopenTask,
  retriageTask,
  retriageOpenTasksForType,
  mergeTasks,
  resumeWait,
  wakeDueWaits,
  buildChainResult,
  ChainNoteRequired,
  retryChainStep,
  skipChainStep,
  abandonChain,
  chainTypeInfo,
  assertChainValid,
  saveOneOffChain,
  startChain,
  promoteChain,
  draftChainRule,
  activateTypeRule,
  onTaskIngested,
  type AppDeps,
} from "../src/orchestrator";
import { updateTaskType, getTaskType, listTaskTypes } from "../src/repo/taskTypes";
import { getRule, getActiveRule, listRules } from "../src/repo/rules";
import { quoteChainRule } from "./rule/chain.fixture";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

type Db = ReturnType<typeof freshDb>;

const T0 = Date.parse("2026-12-01T00:00:00.000Z");

const sample = { sourceId: "manual", externalId: "p1", title: "Onboard Dana", body: "Dana starts Monday" };

/** A stub provider (replies in order, prompts recorded) and an MCP stub whose
 *  "boom" server always throws. */
function harness(db: Db, replies: string[] = [], runAgent?: AgentRunner) {
  let i = 0;
  const prompts: string[] = [];
  const provider: AiProvider = {
    id: "stub",
    async complete(req) {
      const first = req.messages[0];
      if (first?.role === "user") prompts.push(first.content);
      return { text: replies[i++] ?? "", toolCalls: [] };
    },
  };
  const providerCalls = () => i;
  const app: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: {
      listTools: () => [],
      callTool: async (server, tool) => {
        if (server === "boom") throw new Error("mailbox unreachable");
        return `${tool} ok`;
      },
    },
    now: () => T0,
    ...(runAgent ? { runAgent } : {}),
  };
  return { app, providerCalls, prompts };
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

// ---- Task 5: a child finishing resumes or stops its parent ----

/** Lets un-tracked background work (an AI-assigned child's completion) land. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setImmediate(r));
  await settleBackgroundDrains();
}

function onlyChild(db: Db, parentId: string, at = 0): Task {
  return getTask(db, listChildren(db, parentId)[at]!.id)!;
}

test("a three-step chain runs end to end, each step seeing what the earlier ones produced", async () => {
  const db = freshDb();
  const { app, prompts } = harness(db, ["account plan"]);
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account", {
    steps: [
      { id: "plan", type: "ai", output: "plan", prompt: "Laptop: {{context.chain.step1.note}}" },
      { id: "h", type: "assign", to: "human" },
    ],
  });
  const c = typeWithRule(db, "Book intro");
  const parentType = typeWithRule(db, "New hire", {
    steps: [
      spawn("s1", "step1", a.type.id),
      spawn("s2", "step2", b.type.id, { pass: ["step1"] }),
      spawn("s3", "step3", c.type.id),
      { id: "end", type: "assign", to: "human" },
    ],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const first = onlyChild(db, parent.id);
  expect(first.chainStep?.needsResult).toBe(true);

  completeTask(app, first.id, "x");
  await settleBackgroundDrains();

  expect(listChildren(db, parent.id)).toHaveLength(2);
  const second = onlyChild(db, parent.id, 1);
  expect(second.typeId).toBe(b.type.id);
  expect(second.context.chain).toEqual({ step1: { status: "done", note: "x", outputs: {}, drafts: [] } });
  expect(prompts).toEqual(["Laptop: x"]);
  expect(second.state).toBe("assigned_human");
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(getWait(db, parent.id)?.childTaskId).toBe(second.id);
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(1);

  completeTask(app, second.id);
  await settleBackgroundDrains();
  const third = onlyChild(db, parent.id, 2);
  expect(third.typeId).toBe(c.type.id);
  expect(third.context.chain).toMatchObject({
    step1: { note: "x" },
    step2: { status: "done", outputs: { plan: "account plan" } },
  });

  completeTask(app, third.id);
  await settleBackgroundDrains();

  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.assignee).toBe("human");
  expect(finished.context.wait).toBeUndefined();
  expect(finished.context.chain).toMatchObject({
    step1: { status: "done", note: "x" },
    step2: { status: "done" },
    step3: { status: "done" },
  });
  expect(getWait(db, parent.id)).toBeNull();
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(3);
  expect(listChildren(db, parent.id)).toHaveLength(3);
});

test("an AI-assigned child that finishes done resumes the parent without a note", async () => {
  const db = freshDb();
  const runAgent: AgentRunner = { id: "stub-agent", async run() { return { text: "", toolCalls: [] }; } };
  const { app } = harness(db, ["dana@acme.test"], runAgent);
  const research = typeWithRule(db, "Find email", {
    steps: [
      { id: "look", type: "ai", output: "email", prompt: "find it" },
      { id: "x", type: "assign", to: "ai" },
    ],
  });
  const parentType = typeWithRule(db, "New hire", {
    steps: [
      spawn("s1", "step1", research.type.id),
      { id: "end", type: "assign", to: "human", note: "Email: {{context.chain.step1.outputs.email}}" },
    ],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  await runRuleForTask(app, parent);
  await until(() => getTask(db, parent.id)?.state === "assigned_human");

  const child = onlyChild(db, parent.id);
  expect(child.state).toBe("done");
  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.context.chain).toEqual({
    step1: { status: "done", outputs: { email: "dana@acme.test" }, drafts: [] },
  });
});

test("a human child whose result a later step needs cannot be completed without a note", async () => {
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
  const child = onlyChild(db, parent.id);

  expect(() => completeTask(app, child.id)).toThrow(ChainNoteRequired);
  expect(() => completeTask(app, child.id, "   ")).toThrow("A later step will use this: write what you found");
  await settleBackgroundDrains();
  expect(getTask(db, child.id)?.state).toBe("assigned_human");
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(audits(db, child.id, "completed")).toHaveLength(0);

  completeTask(app, child.id, "MacBook, arrives Friday");
  await settleBackgroundDrains();
  expect(onlyChild(db, parent.id, 1).body).toBe("Laptop: MacBook, arrives Friday");
});

/** A two-step chain whose first step's result the second uses; returns its first (human) child. */
async function needyChain(db: Db, app: AppDeps) {
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const parentType = typeWithRule(db, "New hire", {
    steps: [
      spawn("s1", "step1", a.type.id),
      spawn("s2", "step2", b.type.id, { pass: ["step1"] }),
      { id: "end", type: "assign", to: "human" },
    ],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  expect(child.chainStep?.needsResult).toBe(true);
  expect(child.assignee).toBe("human");
  return { parent, child };
}

test("a note is required only while the child is its parent's live step", async () => {
  // Live child: required.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { child } = await needyChain(db, app);
    expect(() => completeTask(app, child.id)).toThrow(ChainNoteRequired);
  }
  // (i) Stale: the wait now points at a newer attempt.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent, child } = await needyChain(db, app);
    const newer = insertTask(db, { ...sample, externalId: "newer", parentId: parent.id });
    restartWait(db, parent.id, newer.id, 2);
    expect(completeTask(app, child.id).state).toBe("done");
    await settleBackgroundDrains();
    expect(getWait(db, parent.id)?.childTaskId).toBe(newer.id);
  }
  // (ii) The wait is stopped.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent, child } = await needyChain(db, app);
    markWaitStopped(db, parent.id, "dismissed");
    expect(completeTask(app, child.id).state).toBe("done");
    await settleBackgroundDrains();
    expect(getWait(db, parent.id)?.stoppedReason).toBe("dismissed");
  }
  // (iii) The wait is gone (the parent was closed by hand).
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent, child } = await needyChain(db, app);
    completeTask(app, parent.id);
    await settleBackgroundDrains();
    expect(getWait(db, parent.id)).toBeNull();
    expect(completeTask(app, child.id).state).toBe("done");
  }
  // (iv) A finished child, reopened and closed again: the parent has moved on.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent, child } = await needyChain(db, app);
    completeTask(app, child.id, "MacBook");
    await settleBackgroundDrains();
    expect(listChildren(db, parent.id)).toHaveLength(2);
    reopenTask(app, child.id);
    await settleBackgroundDrains();
    expect(completeTask(app, child.id).state).toBe("done");
    await settleBackgroundDrains();
    expect(listChildren(db, parent.id)).toHaveLength(2);
    expect(audits(db, parent.id, "chain_step_done")).toHaveLength(1);
  }
});

test("a child whose result nothing needs completes with no note and the chain goes on", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  expect(child.chainStep?.needsResult).toBe(false);

  expect(completeTask(app, child.id).state).toBe("done");
  await settleBackgroundDrains();

  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.context.chain).toEqual({ step1: { status: "done", outputs: {}, drafts: [] } });
});

test("a child whose rule fails stops the chain: parent chain_stopped with the reason, wait row kept and stopped", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const broken = typeWithRule(db, "Send welcome", {
    steps: [
      { id: "send", type: "mcp_tool", server: "boom", tool: "send", input: {}, output: "sent" },
      { id: "h", type: "assign", to: "human" },
    ],
  });
  const parentType = typeWithRule(db, "New hire", chainOf(broken.type.id, { title: "Welcome Dana" }));
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  const child = onlyChild(db, parent.id);
  expect(child.state).toBe("failed");
  const stopped = getTask(db, parent.id)!;
  expect(stopped.state).toBe("chain_stopped");
  expect(stopped.context.chainStop).toEqual({
    stepId: "s1",
    index: 1,
    total: 1,
    title: "Welcome Dana",
    reason: expect.stringContaining("mailbox unreachable"),
  });
  const wait = getWait(db, parent.id)!;
  expect(wait.childTaskId).toBe(child.id);
  expect(wait.stoppedReason).toContain("mailbox unreachable");
  expect(audits(db, parent.id, "chain_step_stopped")).toHaveLength(1);

  // Nothing but Task 6's retry/skip claims a stopped wait.
  expect(await resumeWait(app, parent.id, "done", "system", { status: "done" })).toBeNull();
  expect(await wakeDueWaits(app)).toBe(0);
  expect(getWait(db, parent.id)?.stoppedReason).toContain("mailbox unreachable");
  expect(getTask(db, parent.id)?.state).toBe("chain_stopped");
  expect(audits(db, parent.id, "chain_step_stopped")).toHaveLength(1);
});

test("merging a child into a task that is not done stops the chain", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  const other = updateTask(db, insertTask(db, { ...sample, externalId: "other" }).id, {
    state: "assigned_human",
    assignee: "human",
  });

  mergeTasks(app, child.id, other.id);
  await settleBackgroundDrains();

  expect(getTask(db, child.id)).toBeNull();
  const stopped = getTask(db, parent.id)!;
  expect(stopped.state).toBe("chain_stopped");
  expect(stopped.context.chainStop).toMatchObject({ stepId: "s1", reason: "merged into a task that is not done" });
  expect(getWait(db, parent.id)?.stoppedReason).toBe("merged into a task that is not done");
});

test("merging a child into a done task resumes the chain with that task's note", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  const other = updateTask(db, insertTask(db, { ...sample, externalId: "other" }).id, {
    state: "done",
    assignee: "human",
    context: { completionNote: "laptop already ordered" },
  });

  mergeTasks(app, child.id, other.id);
  await settleBackgroundDrains();

  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.context.chain).toEqual({
    step1: { status: "done", note: "laptop already ordered", outputs: {}, drafts: [] },
  });
  expect(getWait(db, parent.id)).toBeNull();
});

test("a stale child (no longer the wait's child) finishing changes nothing", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const stale = onlyChild(db, parent.id);
  const current = insertTask(db, { ...sample, externalId: "current", parentId: parent.id });
  restartWait(db, parent.id, current.id, 2);

  completeTask(app, stale.id);
  await settleBackgroundDrains();

  expect(getTask(db, parent.id)?.state).toBe("waiting");
  const wait = getWait(db, parent.id)!;
  expect(wait.childTaskId).toBe(current.id);
  expect(wait.stoppedReason).toBeNull();
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(0);
  expect(audits(db, parent.id, "wait_resumed")).toHaveLength(0);

  // A resume for a child that is not the wait's current one is refused too.
  expect(await resumeWait(app, parent.id, "done", "system", { status: "done" }, { childTaskId: stale.id })).toBeNull();
  expect(getWait(db, parent.id)?.childTaskId).toBe(current.id);
});

test("a chain wait is never claimed by a resume that carries no child result", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  expect(await resumeWait(app, parent.id, "done", "human")).toBeNull();
  expect(await resumeWait(app, parent.id, "timed_out", "timer")).toBeNull();
  expect(getWait(db, parent.id)?.childTaskId).toBe(onlyChild(db, parent.id).id);
  expect(getTask(db, parent.id)?.state).toBe("waiting");
});

test("completing a child while the wait is already being resumed resumes the parent once only", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const parentType = typeWithRule(db, "New hire", {
    steps: [spawn("s1", "step1", a.type.id), spawn("s2", "step2", b.type.id), { id: "end", type: "assign", to: "human" }],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);

  // Another resumer (the ticker) gets there first and is mid-run.
  updateTask(db, child.id, { state: "done" });
  const racing = wakeDueWaits(app);
  completeTask(app, child.id);
  const again = await resumeWait(app, parent.id, "done", "system", { status: "done" }, { childTaskId: child.id });
  expect(await racing).toBe(1);
  await settleBackgroundDrains();

  expect(again).toBeNull();
  expect(listChildren(db, parent.id)).toHaveLength(2);
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(1);
  expect(audits(db, parent.id, "wait_resumed")).toHaveLength(1);
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(getWait(db, parent.id)?.childTaskId).toBe(onlyChild(db, parent.id, 1).id);
});

test("a child finishing after its parent's wait was claimed elsewhere changes nothing", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);

  claimWait(db, parent.id);
  completeTask(app, child.id);
  await settleBackgroundDrains();

  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(audits(db, parent.id, "wait_resumed")).toHaveLength(0);
});

test("buildChainResult keeps step outputs, the note and draft links, and nothing internal", () => {
  const db = freshDb();
  const child = updateTask(db, insertTask(db, sample).id, {
    state: "done",
    context: {
      ruleLog: [
        { stepId: "a", type: "ai", output: "summary" },
        { stepId: "g", type: "agent", output: "found" },
        { stepId: "m", type: "mcp_tool", output: "fetched" },
        { stepId: "w", type: "wait", output: "answer" },
        { stepId: "b", type: "branch", output: "summary-case" },
        { stepId: "s", type: "spawn", output: "sub" },
        { stepId: "h", type: "assign" },
      ],
      summary: "short",
      found: "it",
      fetched: "{}",
      answer: "replied",
      "summary-case": "nope",
      sub: "done",
      wait: { who: "x" },
      urgency: { level: "high" },
      priorityOverride: true,
      completionNote: "  all set  ",
      handoff: [
        { kind: "draft", label: "Reply to Dana", content: "Hi" },
        { kind: "url", label: "Thread", url: "https://x" },
      ],
    },
  });

  expect(buildChainResult(child)).toEqual({
    status: "done",
    note: "all set",
    outputs: { summary: "short", found: "it", fetched: "{}", answer: "replied" },
    drafts: [{ taskId: child.id, label: "Reply to Dana" }],
  });
});

// ---- Task 6: retry, skip, abandon ----

/** Runs `definition` on a fresh parent and fails its first child, which stops the chain. */
async function stoppedChain(db: Db, app: AppDeps, definition: (a: string, b: string) => RuleDefinition) {
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const parentType = typeWithRule(db, "New hire", definition(a.type.id, b.type.id));
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  updateTask(db, child.id, { state: "failed", context: { ...child.context, error: "laptop out of stock" } });
  await wakeDueWaits(app);
  await settleBackgroundDrains();
  expect(getTask(db, parent.id)?.state).toBe("chain_stopped");
  return { a, b, parent: getTask(db, parent.id)!, child: getTask(db, child.id)! };
}

const oneStep = (a: string): RuleDefinition => chainOf(a);

test("retrying a stopped step creates attempt 2, parks the parent on it, and its completion resumes the chain", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent, child } = await stoppedChain(db, app, oneStep);

  const retried = await retryChainStep(app, parent.id);
  expect(retried.state).toBe("waiting");
  expect(retried.context.chainStop).toBeUndefined();
  await settleBackgroundDrains();

  const children = listChildren(db, parent.id);
  expect(children).toHaveLength(2);
  const second = children.find((c) => c.id !== child.id)!;
  expect(second.chainStep?.attempt).toBe(2);
  expect(second.chainStep?.stepId).toBe("s1");
  expect(second.externalId.endsWith(":2")).toBe(true);
  expect(getTask(db, second.id)?.state).toBe("assigned_human");
  expect(getTask(db, child.id)?.state).toBe("failed");

  const wait = getWait(db, parent.id)!;
  expect(wait.childTaskId).toBe(second.id);
  expect(wait.attempt).toBe(2);
  expect(wait.stoppedReason).toBeNull();
  const live = getTask(db, parent.id)!;
  expect(live.state).toBe("waiting");
  expect(live.context.chainStop).toBeUndefined();
  expect(audits(db, parent.id, "chain_step_retried")).toHaveLength(1);

  completeTask(app, second.id);
  await settleBackgroundDrains();
  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.context.chain).toEqual({ step1: { status: "done", outputs: {}, drafts: [] } });
  expect(getWait(db, parent.id)).toBeNull();
});

test("a retry whose step type lost its active rule throws and leaves the chain stopped", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent, a } = await stoppedChain(db, app, oneStep);
  db.query("UPDATE rules SET status = 'superseded' WHERE id = ?").run(a.rule.id);

  await expect(retryChainStep(app, parent.id)).rejects.toThrow("has no active rule");
  expect(getTask(db, parent.id)?.state).toBe("chain_stopped");
  expect(getTask(db, parent.id)?.context.chainStop).toBeDefined();
  expect(getWait(db, parent.id)?.stoppedReason).toBe("laptop out of stock");
  expect(listChildren(db, parent.id)).toHaveLength(1);
  expect(audits(db, parent.id, "chain_step_retried")).toHaveLength(0);
});

test("skipping a stopped step resumes with status skipped, and a branch on it takes the skipped case", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent, child } = await stoppedChain(db, app, (a) => ({
    steps: [
      spawn("s1", "step1", a),
      {
        id: "b",
        type: "branch",
        on: "step1",
        cases: { skipped: [{ id: "was-skipped", type: "assign", to: "human" }] },
        default: [{ id: "was-done", type: "assign", to: "human" }],
      },
    ],
  }));

  await skipChainStep(app, parent.id);
  await settleBackgroundDrains();

  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(finished.context.chain).toEqual({ step1: { status: "skipped" } });
  expect(finished.context.step1).toBe("skipped");
  expect(finished.context.chainStop).toBeUndefined();
  const log = finished.context.ruleLog as { stepId: string }[];
  expect(log.some((e) => e.stepId === "was-skipped")).toBe(true);
  expect(log.some((e) => e.stepId === "was-done")).toBe(false);
  expect(getWait(db, parent.id)).toBeNull();
  expect(audits(db, parent.id, "chain_step_skipped")).toHaveLength(1);
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(0);
  expect(listChildren(db, parent.id)).toHaveLength(1);
  expect(getTask(db, child.id)?.state).toBe("failed");
});

test("abandoning a stopped chain dismisses the parent and creates or touches no child", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const c = typeWithRule(db, "Book intro");
  const parentType = typeWithRule(db, "New hire", {
    steps: [
      spawn("s1", "step1", a.type.id),
      spawn("s2", "step2", b.type.id),
      spawn("s3", "step3", c.type.id),
      { id: "end", type: "assign", to: "human" },
    ],
  });
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const first = onlyChild(db, parent.id);
  completeTask(app, first.id, "ordered");
  await settleBackgroundDrains();
  const second = onlyChild(db, parent.id, 1);
  updateTask(db, second.id, { state: "failed", context: { ...second.context, error: "no seat" } });
  await wakeDueWaits(app);
  await settleBackgroundDrains();
  expect(getTask(db, parent.id)?.state).toBe("chain_stopped");

  const abandoned = abandonChain(app, parent.id);
  await settleBackgroundDrains();

  expect(abandoned.state).toBe("dismissed");
  expect(abandoned.context.chainStop).toBeUndefined();
  expect(getTask(db, parent.id)?.state).toBe("dismissed");
  expect(getWait(db, parent.id)).toBeNull();
  expect(listChildren(db, parent.id)).toHaveLength(2);
  expect(getTask(db, first.id)?.state).toBe("done");
  expect(getTask(db, second.id)?.state).toBe("failed");
  expect(audits(db, parent.id, "chain_abandoned")).toHaveLength(1);
});

test("retry, skip and abandon throw on a parent whose chain is not stopped", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const plain = insertTask(db, { ...sample, externalId: "plain" });

  for (const id of [parent.id, plain.id, "no-such-task"]) {
    await expect(retryChainStep(app, id)).rejects.toThrow("task has no stopped chain step");
    await expect(skipChainStep(app, id)).rejects.toThrow("task has no stopped chain step");
    expect(() => abandonChain(app, id)).toThrow("task has no stopped chain step");
  }
  await settleBackgroundDrains();
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(getWait(db, parent.id)?.stoppedReason).toBeNull();
  expect(listChildren(db, parent.id)).toHaveLength(1);

  // A stopped wait row under a parent that is not chain_stopped is not a stopped chain either.
  markWaitStopped(db, parent.id, "dismissed");
  await expect(retryChainStep(app, parent.id)).rejects.toThrow("task has no stopped chain step");
  await expect(skipChainStep(app, parent.id)).rejects.toThrow("task has no stopped chain step");
  expect(() => abandonChain(app, parent.id)).toThrow("task has no stopped chain step");
  expect(getWait(db, parent.id)).not.toBeNull();
  expect(getTask(db, parent.id)?.state).toBe("waiting");
});

test("resumeWait with fromStopped never claims a live chain wait", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();

  expect(await resumeWait(app, parent.id, "done", "human", { status: "skipped" }, { fromStopped: true })).toBeNull();
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(getWait(db, parent.id)?.childTaskId).toBe(onlyChild(db, parent.id).id);
});

test("completing a stopped parent by hand deletes its wait and its chainStop", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = await stoppedChain(db, app, oneStep);

  const done = completeTask(app, parent.id, "handled it myself");
  await settleBackgroundDrains();

  expect(done.state).toBe("done");
  expect(done.context.chainStop).toBeUndefined();
  expect(getTask(db, parent.id)?.context.chainStop).toBeUndefined();
  expect(getWait(db, parent.id)).toBeNull();
  const cancelled = audits(db, parent.id, "wait_cancelled");
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]!.data.reason).toBe("completed");
  expect(listChildren(db, parent.id)).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// One-off chains, promotion and cycle checks

/** A task as triage leaves it after proposing a new type: typed, waiting for onboarding. */
function proposedTask(db: Db, externalId = "p1") {
  const proposed = insertTaskType(db, { name: "Onboarding bundle", description: "proposed by triage" });
  const task = updateTask(db, insertTask(db, { ...sample, externalId }).id, {
    typeId: proposed.id,
    state: "needs_onboarding",
  });
  return { proposed, task };
}

/** Two types whose active rules spawn each other (A -> B -> A), built past validation. */
function cyclicPair(db: Db) {
  const alpha = insertTaskType(db, { name: "Alpha", description: "a" });
  const beta = insertTaskType(db, { name: "Beta", description: "b" });
  activateRule(db, insertRule(db, { typeId: alpha.id, definition: chainOf(beta.id) }).id);
  activateRule(db, insertRule(db, { typeId: beta.id, definition: chainOf(alpha.id) }).id);
  return { alpha, beta };
}

test("chainTypeInfo lists every type with whether it has an active rule", () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: withRule } = typeWithRule(db, "Order laptop");
  const bare = insertTaskType(db, { name: "Bare", description: "no rule" });

  const info = chainTypeInfo(app);

  expect(info).toHaveLength(2);
  expect(info).toContainEqual({ id: withRule.id, name: "Order laptop", hasActiveRule: true });
  expect(info).toContainEqual({ id: bare.id, name: "Bare", hasActiveRule: false });
});

test("saveOneOffChain stores a typeless rule owned by the task, drops the proposed type and runs it", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { proposed, task } = proposedTask(db);

  const result = await saveOneOffChain(app, task.id, chainOf(laptop.id));
  await settleBackgroundDrains();

  const parent = getTask(db, task.id)!;
  expect(parent.chainRuleId).not.toBeNull();
  expect(parent.typeId).toBeNull();
  expect(result.state).toBe("waiting");
  expect(parent.state).toBe("waiting");

  const rule = getRule(db, parent.chainRuleId!)!;
  expect(rule.typeId).toBeNull();
  expect(rule.ownerTaskId).toBe(task.id);
  expect(rule.status).toBe("active");
  expect(rule.definition).toEqual(chainOf(laptop.id));

  expect(getTaskType(db, proposed.id)).toBeNull();
  for (const type of listTaskTypes(db)) {
    expect(listRules(db, type.id).map((r) => r.id)).not.toContain(rule.id);
  }

  const children = listChildren(db, task.id);
  expect(children).toHaveLength(1);
  expect(children[0]!.typeId).toBe(laptop.id);
  expect(getWait(db, task.id)?.ruleId).toBe(rule.id);
  expect(audits(db, task.id, "chain_started")).toHaveLength(1);
});

test("saveOneOffChain keeps a proposed type that other tasks still use", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { proposed, task } = proposedTask(db);
  updateTask(db, insertTask(db, { ...sample, externalId: "p2" }).id, { typeId: proposed.id, state: "needs_onboarding" });

  await saveOneOffChain(app, task.id, chainOf(laptop.id));
  await settleBackgroundDrains();

  expect(getTaskType(db, proposed.id)).not.toBeNull();
  expect(getTask(db, task.id)?.typeId).toBe(proposed.id);
  expect(getTask(db, task.id)?.chainRuleId).not.toBeNull();
});

test("invalid chains are rejected with the problem, and nothing is saved", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const bare = insertTaskType(db, { name: "Bare", description: "no rule" });
  const { alpha } = cyclicPair(db);
  const { task } = proposedTask(db);

  const duplicate: RuleDefinition = {
    steps: [spawn("s1", "same", laptop.id), spawn("s2", "same", laptop.id)],
  };

  await expect(saveOneOffChain(app, task.id, chainOf("nope"))).rejects.toThrow(/unknown task type "nope"/);
  await expect(saveOneOffChain(app, task.id, chainOf(bare.id))).rejects.toThrow(/"Bare" has no active rule/);
  await expect(saveOneOffChain(app, task.id, duplicate)).rejects.toThrow(/Duplicate spawn output "same"/);
  await expect(saveOneOffChain(app, task.id, chainOf(alpha.id))).rejects.toThrow("chain cycle: Alpha -> Beta -> Alpha");
  expect(() => assertChainValid(app, chainOf(alpha.id), null)).toThrow("chain cycle: Alpha -> Beta -> Alpha");

  const after = getTask(db, task.id)!;
  expect(after.chainRuleId).toBeNull();
  expect(after.state).toBe("needs_onboarding");
  expect(listChildren(db, task.id)).toHaveLength(0);
});

test("assertChainValid lists every problem in one message", () => {
  const db = freshDb();
  const { app } = harness(db);
  const bare = insertTaskType(db, { name: "Bare", description: "no rule" });
  const def: RuleDefinition = { steps: [spawn("s1", "x", "nope"), spawn("s2", "x", bare.id)] };

  let message = "";
  try {
    assertChainValid(app, def, null);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain('unknown task type "nope"');
  expect(message).toContain('"Bare" has no active rule');
  expect(message).toContain('Duplicate spawn output "x"');
});

test("startChain one-off creates a manual parent with no type and parks it on the first step", async () => {
  const db = freshDb();
  const { app, providerCalls } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");

  const parent = await startChain(app, {
    title: "Onboard Dana",
    body: "Dana starts Monday",
    definition: chainOf(laptop.id),
    save: { kind: "one_off" },
  });
  await settleBackgroundDrains();

  const saved = getTask(db, parent.id)!;
  expect(saved.sourceId).toBe("manual");
  expect(saved.title).toBe("Onboard Dana");
  expect(saved.typeId).toBeNull();
  expect(saved.chainRuleId).not.toBeNull();
  expect(saved.state).toBe("waiting");
  expect(listChildren(db, parent.id)).toHaveLength(1);
  // No triage and no dedup.
  expect(providerCalls()).toBe(0);
  expect(audits(db, parent.id, "triaged")).toHaveLength(0);
});

test("startChain rejects an invalid chain before creating anything", async () => {
  const db = freshDb();
  const { app } = harness(db);

  await expect(
    startChain(app, { title: "x", body: "y", definition: chainOf("nope"), save: { kind: "one_off" } }),
  ).rejects.toThrow(/unknown task type/);
  expect(listTasks(db)).toHaveLength(0);
});

test("startChain as a type creates an active type whose active rule is the chain, and runs it", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");

  const parent = await startChain(app, {
    title: "Onboard Dana",
    body: "Dana starts Monday",
    definition: chainOf(laptop.id),
    save: { kind: "type", name: "New hire", description: "Everything a new starter needs" },
  });
  await settleBackgroundDrains();

  const saved = getTask(db, parent.id)!;
  const type = getTaskType(db, saved.typeId!)!;
  expect(type.name).toBe("New hire");
  expect(type.description).toBe("Everything a new starter needs");
  expect(type.status).toBe("active");
  const active = getActiveRule(db, type.id)!;
  expect(active.definition).toEqual(chainOf(laptop.id));
  expect(saved.chainRuleId).toBeNull();
  expect(saved.sourceId).toBe("manual");
  expect(saved.state).toBe("waiting");
  expect(listChildren(db, parent.id)).toHaveLength(1);
});

test("promoteChain moves a one-off rule into a new type, and a new task of that type runs the chain", async () => {
  const db = freshDb();
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { app: first } = harness(db);
  const parent = await startChain(first, {
    title: "Onboard Dana",
    body: "Dana starts Monday",
    definition: chainOf(laptop.id),
    save: { kind: "one_off" },
  });
  await settleBackgroundDrains();
  const ruleId = getTask(db, parent.id)!.chainRuleId!;

  const promoted = await promoteChain(first, parent.id, { name: "New hire", description: "Starters" });

  expect(promoted.id).toBe(ruleId);
  expect(promoted.typeId).not.toBeNull();
  expect(promoted.ownerTaskId).toBeNull();
  expect(promoted.status).toBe("active");
  const type = getTaskType(db, promoted.typeId!)!;
  expect(type.name).toBe("New hire");
  expect(type.status).toBe("active");
  expect(getActiveRule(db, type.id)?.id).toBe(ruleId);
  expect(getTask(db, parent.id)?.typeId).toBe(type.id);
  expect(audits(db, parent.id, "chain_promoted")).toHaveLength(1);

  // A fresh item triaged to the new type runs the chain.
  const { app: second } = harness(db, [
    JSON.stringify({ duplicateOfTaskId: null, confidence: 0.1, rationale: "different person" }),
    JSON.stringify({ scores: [{ typeId: type.id, confidence: 0.95 }], proposal: null }),
  ]);
  const next = insertTask(db, { ...sample, externalId: "p9", title: "Onboard Sam" });
  const ran = await onTaskIngested(second, next);
  await settleBackgroundDrains();

  expect(ran.typeId).toBe(type.id);
  expect(ran.state).toBe("waiting");
  expect(listChildren(db, next.id)).toHaveLength(1);
  expect(getWait(db, next.id)?.ruleId).toBe(ruleId);
});

test("promoteChain into a type that already has an active rule leaves exactly one active rule", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { type: hire, rule: old } = typeWithRule(db, "New hire");
  const parent = await startChain(app, {
    title: "Onboard Dana",
    body: "Dana starts Monday",
    definition: chainOf(laptop.id),
    save: { kind: "one_off" },
  });
  await settleBackgroundDrains();

  const promoted = await promoteChain(app, parent.id, { typeId: hire.id });

  const rules = listRules(db, hire.id);
  expect(rules.filter((r) => r.status === "active").map((r) => r.id)).toEqual([promoted.id]);
  expect(getRule(db, old.id)?.status).toBe("superseded");
  expect(promoted.version).toBe(2);
  expect(getTask(db, parent.id)?.typeId).toBe(hire.id);
});

test("promoteChain refuses a task without its own one-off rule", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);

  await expect(promoteChain(app, parent.id, { name: "X", description: "y" })).rejects.toThrow(/one-off/);
  expect(listTaskTypes(db).some((t) => t.name === "X")).toBe(false);
});

test("promoteChain refuses a type the chain would cycle through, leaving the rule one-off", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const alpha = insertTaskType(db, { name: "Alpha", description: "a" });
  activateRule(db, insertRule(db, { typeId: alpha.id, definition: toHuman }).id);
  const parent = await startChain(app, {
    title: "t",
    body: "b",
    definition: chainOf(alpha.id),
    save: { kind: "one_off" },
  });
  await settleBackgroundDrains();
  const ruleId = getTask(db, parent.id)!.chainRuleId!;

  await expect(promoteChain(app, parent.id, { typeId: alpha.id })).rejects.toThrow("chain cycle: Alpha -> Alpha");

  const rule = getRule(db, ruleId)!;
  expect(rule.typeId).toBeNull();
  expect(rule.ownerTaskId).toBe(parent.id);
});

test("activateTypeRule rejects a rule that closes a type cycle", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const alpha = insertTaskType(db, { name: "Alpha", description: "a" });
  const beta = insertTaskType(db, { name: "Beta", description: "b" });
  const alphaPlain = await activateTypeRule(app, insertRule(db, { typeId: alpha.id, definition: toHuman }).id);
  await activateTypeRule(app, insertRule(db, { typeId: beta.id, definition: chainOf(alpha.id) }).id);

  const closing = insertRule(db, { typeId: alpha.id, definition: chainOf(beta.id) });
  await expect(activateTypeRule(app, closing.id)).rejects.toThrow("chain cycle: Alpha -> Beta -> Alpha");

  expect(getActiveRule(db, alpha.id)?.id).toBe(alphaPlain.id);
  expect(getRule(db, closing.id)?.status).toBe("draft");
});

// ---- Task 8: triage proposes a chain ----

const newTypeReply = JSON.stringify({
  scores: [],
  proposal: { name: "Hire bundle", description: "A new hire", rationale: "none fit" },
});
const noDup = JSON.stringify({ duplicateOfTaskId: null, confidence: 0.1, rationale: "x" });

test("new_type with two active types calls compose once and stores chainProposal", async () => {
  const db = freshDb();
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const composeReply = JSON.stringify({
    steps: [{ typeId: a.type.id, reason: "hardware" }, { typeId: b.type.id, reason: "access" }],
  });
  const { app, providerCalls } = harness(db, [newTypeReply, composeReply]);
  const task = insertTask(db, sample);
  // no other open tasks besides this one => no dedup call
  const result = await onTaskIngested(app, task);
  expect(providerCalls()).toBe(2);
  expect(result.state).toBe("needs_onboarding");
  expect(getTask(db, task.id)?.context.chainProposal).toEqual({
    steps: [{ typeId: a.type.id, reason: "hardware" }, { typeId: b.type.id, reason: "access" }],
  });
  expect(listChildren(db, task.id)).toHaveLength(0);
});

test("new_type with fewer than two active types never calls compose", async () => {
  const db = freshDb();
  typeWithRule(db, "Order laptop");
  insertTaskType(db, { name: "No rule", description: "x" });
  const { app, providerCalls } = harness(db, [newTypeReply]);
  const result = await onTaskIngested(app, insertTask(db, sample));
  expect(providerCalls()).toBe(1);
  expect(result.state).toBe("needs_onboarding");
  expect(result.context.chainProposal).toBeUndefined();
});

test("matched and ambiguous outcomes never call compose", async () => {
  const db = freshDb();
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const matched = JSON.stringify({ scores: [{ typeId: a.type.id, confidence: 0.95 }], proposal: null });
  const h1 = harness(db, [matched]);
  await onTaskIngested(h1.app, insertTask(db, sample));
  await settleBackgroundDrains();
  expect(h1.providerCalls()).toBe(1);

  const ambiguous = JSON.stringify({
    scores: [{ typeId: a.type.id, confidence: 0.8 }, { typeId: b.type.id, confidence: 0.75 }],
    proposal: null,
  });
  const h2 = harness(db, [noDup, ambiguous]);
  const t2 = await onTaskIngested(h2.app, insertTask(db, { ...sample, externalId: "p2" }));
  expect(t2.state).toBe("needs_type_confirmation");
  expect(h2.providerCalls()).toBe(2);
});

test("a compose failure leaves onboarding as today", async () => {
  const db = freshDb();
  typeWithRule(db, "Order laptop");
  typeWithRule(db, "Create account");
  const { app } = harness(db, [newTypeReply, "garbage"]);
  const result = await onTaskIngested(app, insertTask(db, sample));
  expect(result.state).toBe("needs_onboarding");
  expect(getTask(db, result.id)?.context.chainProposal).toBeUndefined();
});

test("draftChainRule builds with a synthetic type and the chain catalogue", async () => {
  const db = freshDb();
  const a = typeWithRule(db, "Order laptop");
  const reply = JSON.stringify({
    steps: [
      { id: "c1", type: "spawn", output: "laptop", taskType: a.type.id },
      { id: "end", type: "assign", to: "human" },
    ],
  });
  const { app, prompts } = harness(db, [reply]);
  const def = await draftChainRule(app, { title: "Onboard Dana", description: "order a laptop" });
  expect(def.steps[0]?.type).toBe("spawn");
  expect(prompts[0]).toContain("Onboard Dana");
  expect(prompts[0]).toContain("Order laptop");
});

// ---- Task 8 fix: a stale chainProposal never survives re-triage ----

const staleProposal = { steps: [{ typeId: "gone1", reason: "x" }, { typeId: "gone2", reason: "y" }] };

function holdingProposal(db: Db) {
  const task = insertTask(db, sample);
  return updateTask(db, task.id, { context: { chainProposal: staleProposal } });
}

test("re-triage into matched drops a stale chainProposal", async () => {
  const db = freshDb();
  const a = typeWithRule(db, "Order laptop");
  const matched = JSON.stringify({ scores: [{ typeId: a.type.id, confidence: 0.95 }], proposal: null });
  const { app } = harness(db, [matched]);
  const result = await retriageTask(app, holdingProposal(db));
  await settleBackgroundDrains();
  expect(result.context.chainProposal).toBeUndefined();
  expect(getTask(db, result.id)?.context.chainProposal).toBeUndefined();
});

test("re-triage into new_type without a fresh proposal drops the stale one", async () => {
  const db = freshDb();
  typeWithRule(db, "Order laptop");
  const { app } = harness(db, [newTypeReply]);
  const result = await retriageTask(app, holdingProposal(db));
  expect(result.state).toBe("needs_onboarding");
  expect(getTask(db, result.id)?.context.chainProposal).toBeUndefined();
});

test("re-triage into new_type with a fresh proposal replaces the old one", async () => {
  const db = freshDb();
  const a = typeWithRule(db, "Order laptop");
  const b = typeWithRule(db, "Create account");
  const fresh = { steps: [{ typeId: a.type.id, reason: "p" }, { typeId: b.type.id, reason: "q" }] };
  const { app } = harness(db, [newTypeReply, JSON.stringify(fresh)]);
  const result = await retriageTask(app, holdingProposal(db));
  expect(getTask(db, result.id)?.context.chainProposal).toEqual(fresh);
});

test("saveOneOffChain drops the stored chain proposal", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { task } = proposedTask(db, "p-prop");
  updateTask(db, task.id, { context: { keep: "me", chainProposal: { steps: [{ typeId: laptop.id, reason: "r" }] } } });

  await saveOneOffChain(app, task.id, chainOf(laptop.id));
  await settleBackgroundDrains();

  const stored = getTask(db, task.id)!;
  expect(stored.context.chainProposal).toBeUndefined();
  expect(stored.context.keep).toBe("me");
});

test("running a rule for a task drops a leftover chain proposal (permanent save path)", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type } = typeWithRule(db, "Plain");
  const task = updateTask(db, insertTask(db, { ...sample, externalId: "p-perm" }).id, {
    typeId: type.id,
    context: { chainProposal: { steps: [{ typeId: type.id, reason: "r" }] } },
  });
  await runRuleForTask(app, task);
  await settleBackgroundDrains();
  expect(getTask(db, task.id)!.context.chainProposal).toBeUndefined();
});

test("the quote -> contract -> invoice fixture runs end to end, one child at a time", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const quote = typeWithRule(db, "Quote");
  const contract = typeWithRule(db, "Contract");
  const invoice = typeWithRule(db, "Invoice");
  const parentType = typeWithRule(
    db,
    "Sale",
    quoteChainRule({ quote: quote.type.id, contract: contract.type.id, invoice: invoice.type.id }),
  );
  const parent = updateTask(db, insertTask(db, sample).id, { typeId: parentType.type.id });

  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  expect(listChildren(db, parent.id)).toHaveLength(1);
  const q = onlyChild(db, parent.id);
  expect(q.typeId).toBe(quote.type.id);

  completeTask(app, q.id, "quote #7, 1200 EUR");
  await settleBackgroundDrains();
  expect(listChildren(db, parent.id)).toHaveLength(2);
  const c = onlyChild(db, parent.id, 1);
  expect(c.typeId).toBe(contract.type.id);
  expect(c.body).toContain("quote #7, 1200 EUR");
  expect(c.context.chain).toMatchObject({ quote: { status: "done", note: "quote #7, 1200 EUR" } });

  completeTask(app, c.id, "contract signed");
  await settleBackgroundDrains();
  expect(listChildren(db, parent.id)).toHaveLength(3);
  const i = onlyChild(db, parent.id, 2);
  expect(i.typeId).toBe(invoice.type.id);
  expect(i.body).toContain("contract signed");
  expect(i.context.chain).toMatchObject({ quote: { note: "quote #7, 1200 EUR" }, contract: { note: "contract signed" } });

  completeTask(app, i.id, "invoice sent");
  await settleBackgroundDrains();

  const finished = getTask(db, parent.id)!;
  expect(finished.state).toBe("assigned_human");
  expect(getWait(db, parent.id)).toBeNull();
  expect(audits(db, parent.id, "chain_started")).toHaveLength(1);
  expect(audits(db, parent.id, "chain_step_started")).toHaveLength(3);
  expect(audits(db, parent.id, "chain_step_done")).toHaveLength(3);
});

// ---- Fix wave: whole-branch review findings ----

test("a source change on a chain_stopped parent is skipped: no rerun, no new child, the stopped wait unchanged", async () => {
  const db = freshDb();
  // A relevance check, were one made, would say the change matters.
  const { app, providerCalls } = harness(db, [RELEVANT, RELEVANT]);
  const { parent, child } = await stoppedChain(db, app, oneStep);
  const waitBefore = getWait(db, parent.id);

  const after = await onTaskChanged(app, parent, [
    { key: "m2", occurredAt: "2026-12-02T00:00:00.000Z", title: "Re: Onboard Dana", body: "Any news?" },
  ]);
  await settleBackgroundDrains();

  expect(after.state).toBe("chain_stopped");
  expect(getTask(db, parent.id)?.state).toBe("chain_stopped");
  expect(getTask(db, parent.id)?.context.chainStop).toEqual(parent.context.chainStop);
  expect(listChildren(db, parent.id).map((c) => c.id)).toEqual([child.id]);
  expect(getWait(db, parent.id)).toEqual(waitBefore);
  expect(providerCalls()).toBe(0);
  const skipped = audits(db, parent.id, "reopen_skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.data).toMatchObject({ keys: ["m2"], chainStopped: true });
  expect(audits(db, parent.id, "rule_ran")).toHaveLength(1);
});

test("saveOneOffChain removes a proposed type whose only rules are drafts, and the task has no type", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { proposed, task } = proposedTask(db);
  // The builder ran at onboarding and left a draft under the proposed type.
  const draft = insertRule(db, { typeId: proposed.id, definition: toHuman });
  expect(draft.status).toBe("draft");

  await saveOneOffChain(app, task.id, chainOf(laptop.id));
  await settleBackgroundDrains();

  expect(getTaskType(db, proposed.id)).toBeNull();
  expect(getRule(db, draft.id)).toBeNull();
  expect(getTask(db, task.id)?.typeId).toBeNull();
  expect(audits(db, task.id, "chain_started")[0]!.data.removedTypeId).toBe(proposed.id);
});

test("saveOneOffChain keeps a proposed type that has an active or superseded rule", async () => {
  for (const status of ["active", "superseded"] as const) {
    const db = freshDb();
    const { app } = harness(db);
    const { type: laptop } = typeWithRule(db, "Order laptop");
    const { proposed, task } = proposedTask(db);
    const kept = activateRule(db, insertRule(db, { typeId: proposed.id, definition: toHuman }).id);
    if (status === "superseded") db.query("UPDATE rules SET status = 'superseded' WHERE id = ?").run(kept.id);

    await saveOneOffChain(app, task.id, chainOf(laptop.id));
    await settleBackgroundDrains();

    expect(getTaskType(db, proposed.id)).not.toBeNull();
    expect(getRule(db, kept.id)?.status).toBe(status);
    expect(getTask(db, task.id)?.typeId).toBe(proposed.id);
  }
});

test("mergeTasks refuses to merge away a waiting or stopped chain parent, and deletes nothing", async () => {
  // Waiting on its step.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent } = setup(db);
    await runRuleForTask(app, parent);
    await settleBackgroundDrains();
    const child = onlyChild(db, parent.id);
    const other = updateTask(db, insertTask(db, { ...sample, externalId: "other" }).id, {
      state: "assigned_human",
      assignee: "human",
    });

    expect(() => mergeTasks(app, parent.id, other.id)).toThrow(/chain/);
    await settleBackgroundDrains();
    expect(getTask(db, parent.id)?.state).toBe("waiting");
    expect(getWait(db, parent.id)?.childTaskId).toBe(child.id);
    expect(getTask(db, child.id)).not.toBeNull();
    expect(getTask(db, other.id)?.context.mergedFrom).toBeUndefined();
    expect(audits(db, parent.id, "merged")).toHaveLength(0);
  }
  // Stopped.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent } = await stoppedChain(db, app, oneStep);
    const other = insertTask(db, { ...sample, externalId: "other" });

    expect(() => mergeTasks(app, parent.id, other.id)).toThrow(/chain/);
    expect(getTask(db, parent.id)?.state).toBe("chain_stopped");
    expect(getWait(db, parent.id)?.stoppedReason).toBe("laptop out of stock");
  }
});

test("merging a task into a waiting chain parent still works; the parent keeps waiting on its step", async () => {
  const db = freshDb();
  const { app } = harness(db);
  const { parent } = setup(db);
  await runRuleForTask(app, parent);
  await settleBackgroundDrains();
  const child = onlyChild(db, parent.id);
  const dup = insertTask(db, { ...sample, externalId: "dup", title: "Fwd: Onboard Dana" });

  const kept = mergeTasks(app, dup.id, parent.id);
  await settleBackgroundDrains();

  expect(kept.id).toBe(parent.id);
  expect(getTask(db, dup.id)).toBeNull();
  expect(getTask(db, parent.id)?.state).toBe("waiting");
  expect(getWait(db, parent.id)?.childTaskId).toBe(child.id);
});

test("completing a waiting or stopped chain parent by hand audits chain_abandoned (reason completed)", async () => {
  // Waiting.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent } = setup(db);
    await runRuleForTask(app, parent);
    await settleBackgroundDrains();
    const child = onlyChild(db, parent.id);

    completeTask(app, parent.id, "did it myself");
    await settleBackgroundDrains();

    const abandoned = audits(db, parent.id, "chain_abandoned");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.actor).toBe("human");
    expect(abandoned[0]!.data).toMatchObject({ reason: "completed", childTaskId: child.id, attempt: 1 });
    expect(audits(db, parent.id, "wait_cancelled")).toHaveLength(1);
  }
  // Stopped.
  {
    const db = freshDb();
    const { app } = harness(db);
    const { parent } = await stoppedChain(db, app, oneStep);

    completeTask(app, parent.id);
    await settleBackgroundDrains();

    const abandoned = audits(db, parent.id, "chain_abandoned");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.data).toMatchObject({ reason: "completed" });
    expect(audits(db, parent.id, "wait_cancelled")).toHaveLength(1);
  }
  // A plain task, or a non-chain wait, abandons no chain.
  {
    const db = freshDb();
    const { app } = harness(db);
    const plain = updateTask(db, insertTask(db, sample).id, { state: "assigned_human", assignee: "human" });
    completeTask(app, plain.id);
    await settleBackgroundDrains();
    expect(audits(db, plain.id, "chain_abandoned")).toHaveLength(0);
  }
});

test("promoteChain runs the target type's queued needs_onboarding tasks in the background", async () => {
  const db = freshDb();
  const { type: laptop } = typeWithRule(db, "Order laptop");
  const { type: hire } = typeWithRule(db, "New hire");

  // The chain's first step asks the model; while `held`, that call waits for release().
  let held = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const provider: AiProvider = {
    id: "stub",
    async complete() {
      if (held) await gate;
      return { text: "plan", toolCalls: [] };
    },
  };
  const app: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async () => "ok" },
    now: () => T0,
  };
  const definition: RuleDefinition = {
    steps: [
      { id: "plan", type: "ai", output: "plan", prompt: "plan it" },
      spawn("s1", "step1", laptop.id),
      { id: "end", type: "assign", to: "human" },
    ],
  };
  const parent = await startChain(app, { title: "Onboard Dana", body: "b", definition, save: { kind: "one_off" } });
  await settleBackgroundDrains();
  const queued = updateTask(db, insertTask(db, { ...sample, externalId: "queued" }).id, {
    typeId: hire.id,
    state: "needs_onboarding",
  });

  held = true;
  const outcome = await Promise.race([
    promoteChain(app, parent.id, { typeId: hire.id }).then(() => "returned"),
    new Promise((r) => setTimeout(() => r("held"), 200)),
  ]);
  expect(outcome).toBe("returned");
  expect(getTask(db, queued.id)?.state).toBe("processing");

  release();
  await settleBackgroundDrains();
  expect(getTask(db, queued.id)?.state).toBe("waiting");
  expect(listChildren(db, queued.id)).toHaveLength(1);
});
