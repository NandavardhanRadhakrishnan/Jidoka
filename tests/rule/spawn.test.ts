import { test, expect } from "bun:test";
import { runRule, resumeRule, type ExecutorDeps } from "../../src/rule/executor";
import { RuleDefinitionSchema, type RuleDefinition } from "../../src/domain/rule";
import type { AiProvider } from "../../src/ai/provider";
import type { Task } from "../../src/domain/task";

const task: Task = {
  id: "t1",
  sourceId: "outlook",
  externalId: "m1",
  url: null,
  title: "Invoice 42 overdue",
  body: "Please pay.",
  metadata: {},
  typeId: "type-1",
  typeCandidates: null,
  state: "processing",
  assignee: null,
  assigneePersonId: null,
  deadline: null,
  priority: "normal",
  dedupCandidateId: null,
  parentId: null,
  chainStep: null,
  chainRuleId: null,
  context: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeDeps(rules: Record<string, { id: string; definition: RuleDefinition }> = {}) {
  const prompts: string[] = [];
  const provider: AiProvider = {
    id: "stub",
    async complete(req) {
      prompts.push(JSON.stringify(req.messages[0]));
      return { text: "fixed", toolCalls: [] };
    },
  };
  const deps: ExecutorDeps = {
    provider,
    callTool: async () => "out",
    loadRule: (typeId, version) => rules[`${typeId}@${version}`] ?? null,
    now: () => 0,
  };
  return { deps, prompts };
}

const parse = (steps: unknown[]) => RuleDefinitionSchema.parse({ steps });
const spawn = (extra: Record<string, unknown> = {}) => ({
  id: "s1",
  type: "spawn",
  output: "s1",
  taskType: "research",
  title: "Look into {{task.title}}",
  brief: "Brief: {{task.body}}",
  ...extra,
});
const ai = { id: "a", type: "ai", output: "a_out", prompt: "Note: {{context.chain.s1.note}}" };
const assign = { id: "done", type: "assign", to: "human" };

test("spawn suspends with rendered title/brief and no AI call", async () => {
  const { deps, prompts } = makeDeps();
  const result = await runRule(deps, parse([spawn(), ai, assign]), task);
  expect(prompts).toHaveLength(0);
  const s = result.suspended!;
  expect(s.cursor).toEqual([{ index: 0 }]);
  expect(s.who).toBe("Look into Invoice 42 overdue");
  expect(s.endsOn).toEqual([]);
  expect(s.wakeAt).toBeNull();
  expect(s.spawn).toEqual({
    stepId: "s1",
    output: "s1",
    taskType: "research",
    title: "Look into Invoice 42 overdue",
    brief: "Brief: Please pay.",
    chain: {},
  });
  expect(JSON.parse(JSON.stringify(s))).toEqual(s);
});

test("spawn without title/brief yields nulls and empty who", async () => {
  const { deps } = makeDeps();
  const result = await runRule(
    deps,
    parse([{ id: "s1", type: "spawn", output: "s1", taskType: "research" }]),
    task,
  );
  expect(result.suspended!.who).toBe("");
  expect(result.suspended!.spawn!.title).toBeNull();
  expect(result.suspended!.spawn!.brief).toBeNull();
});

test("resuming with a chain result runs the next step with chain in scope", async () => {
  const { deps, prompts } = makeDeps();
  const def = parse([spawn(), ai, assign]);
  const first = await runRule(deps, def, task);
  const result = await resumeRule(deps, def, task, first.suspended!, "done", {
    status: "done",
    note: "hello",
  });
  expect(prompts[0]).toContain("hello");
  expect(result.suspended).toBeUndefined();
  expect(result.assignee).toBe("human");
  expect(result.context.s1).toBe("done");
  expect((result.context.chain as any).s1.note).toBe("hello");
});

test("a prompt can read a chain result with the short {{chain.<output>}} form too", async () => {
  const { deps, prompts } = makeDeps();
  const short = { ...ai, prompt: "Short: {{chain.s1.note}} / Long: {{context.chain.s1.note}}" };
  const def = parse([spawn(), short, assign]);
  const first = await runRule(deps, def, task);
  await resumeRule(deps, def, task, first.suspended!, "done", { status: "done", note: "hello" });
  expect(JSON.parse(prompts[0]!).content).toBe("Short: hello / Long: hello");
});

test("the short {{chain.<output>}} form renders empty before any chain result exists", async () => {
  const { deps, prompts } = makeDeps();
  const def = parse([{ ...ai, prompt: "Short: [{{chain.s1.note}}]" }, assign]);
  await runRule(deps, def, task);
  expect(JSON.parse(prompts[0]!).content).toBe("Short: []");
});

test("a branch on the spawn output takes the skipped case", async () => {
  const { deps } = makeDeps();
  const def = parse([
    spawn(),
    {
      id: "b",
      type: "branch",
      on: "s1",
      cases: { skipped: [{ id: "x", type: "assign", to: "ai" }] },
      default: [assign],
    },
  ]);
  const first = await runRule(deps, def, task);
  const result = await resumeRule(deps, def, task, first.suspended!, "done", { status: "skipped" });
  expect(result.assignee).toBe("ai");
});

test("spawn inside a branch case resumes at the right step", async () => {
  const { deps, prompts } = makeDeps();
  const def = parse([
    { id: "b", type: "branch", on: "k", cases: { go: [spawn(), ai] }, default: [] },
    assign,
  ]);
  const withCtx = { ...task, context: { k: "go" } };
  const first = await runRule(deps, def, withCtx);
  expect(first.suspended!.cursor).toEqual([{ index: 0, via: "case:go" }, { index: 0 }]);
  const result = await resumeRule(deps, def, withCtx, first.suspended!, "done", {
    status: "done",
    note: "inner",
  });
  expect(prompts[0]).toContain("inner");
  expect(result.assignee).toBe("human");
});

test("spawn inside a call_rule resumes at the right step", async () => {
  const child = { id: "r2", definition: parse([spawn(), ai]) };
  const { deps, prompts } = makeDeps({ "other@1": child });
  const def = parse([{ id: "c", type: "call_rule", typeId: "other", version: 1 }, assign]);
  const first = await runRule(deps, def, task);
  expect(first.suspended!.spawn).toBeDefined();
  const result = await resumeRule(deps, def, task, first.suspended!, "done", {
    status: "done",
    note: "called",
  });
  expect(prompts[0]).toContain("called");
  expect(result.assignee).toBe("human");
});

test("pass limits the chain handed to the spawned task", async () => {
  const { deps } = makeDeps();
  const def = parse([spawn({ pass: ["a"] })]);
  const withChain = {
    ...task,
    context: { chain: { a: { status: "done", note: "A" }, b: { status: "done" } } },
  };
  const result = await runRule(deps, def, withChain);
  expect(Object.keys(result.suspended!.spawn!.chain)).toEqual(["a"]);
  const all = await runRule(deps, parse([spawn()]), withChain);
  expect(Object.keys(all.suspended!.spawn!.chain).sort()).toEqual(["a", "b"]);
});

test("resuming a spawn frame with no result throws", async () => {
  const { deps } = makeDeps();
  const def = parse([spawn(), assign]);
  const first = await runRule(deps, def, task);
  await expect(resumeRule(deps, def, task, first.suspended!, "done")).rejects.toThrow();
});
