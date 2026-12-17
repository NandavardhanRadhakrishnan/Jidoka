import { test, expect } from "bun:test";
import { runRule, resumeRule, type ExecutorDeps } from "../../src/rule/executor";
import { RuleDefinitionSchema, type RuleDefinition } from "../../src/domain/rule";
import { computeWakeAt } from "../../src/rule/duration";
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

const provider: AiProvider = {
  id: "stub",
  async complete() {
    return { text: "fixed", toolCalls: [] };
  },
};

function makeDeps(rules: Record<string, { id: string; definition: RuleDefinition }> = {}) {
  const calls: string[] = [];
  const deps: ExecutorDeps = {
    provider,
    callTool: async (_server, tool) => {
      calls.push(tool);
      return `${tool}-out`;
    },
    loadRule: (typeId, version) => rules[`${typeId}@${version}`] ?? null,
    now: () => 0,
  };
  return { deps, calls };
}

const parse = (steps: unknown[]) => RuleDefinitionSchema.parse({ steps });
const tool = (id: string) => ({ id, type: "mcp_tool", server: "s", tool: id, output: `${id}_out` });

const topLevel = parse([
  tool("a"),
  { id: "w", type: "wait", output: "reply", who: "customer", until: { after: "3d" }, endsOn: ["reply"] },
  tool("b"),
  { id: "done", type: "assign", to: "human" },
]);

test("a top-level wait suspends with a cursor at the wait and its wake time", async () => {
  const { deps, calls } = makeDeps();
  const result = await runRule(deps, topLevel, task);

  expect(result.suspended).toBeDefined();
  expect(result.suspended!.cursor).toEqual([{ index: 1 }]);
  expect(result.suspended!.stepId).toBe("w");
  expect(result.suspended!.output).toBe("reply");
  expect(result.suspended!.who).toBe("customer");
  expect(result.suspended!.endsOn).toEqual(["reply"]);
  expect(result.suspended!.wakeAt).toBe(computeWakeAt({ after: "3d" }, 0, null));
  expect(result.suspended!.context).toEqual({ a_out: "a-out" });
  expect(calls).toEqual(["a"]);
  expect(result.assignee).toBeNull();
});

test("resuming a top-level wait runs only the steps after it", async () => {
  const { deps, calls } = makeDeps();
  const first = await runRule(deps, topLevel, task);
  calls.length = 0;

  const result = await resumeRule(deps, topLevel, task, first.suspended!, "timed_out");

  expect(calls).toEqual(["b"]);
  expect(result.context.reply).toBe("timed_out");
  expect(result.context.a_out).toBe("a-out");
  expect(result.assignee).toBe("human");
  expect(result.suspended).toBeUndefined();
  expect(result.log.map((e) => e.stepId)).toEqual(["a", "w", "b", "done"]);
});

test("a wait inside a branch case resumes the rest of the case then the steps after the branch", async () => {
  const definition = parse([
    tool("a"),
    {
      id: "br",
      type: "branch",
      on: "a_out",
      cases: {
        "a-out": [
          tool("c1"),
          { id: "w", type: "wait", output: "reply", who: "x", endsOn: ["human"] },
          tool("c2"),
        ],
      },
      default: [tool("never")],
    },
    tool("after"),
    { id: "done", type: "assign", to: "human" },
  ]);
  const { deps, calls } = makeDeps();

  const first = await runRule(deps, definition, task);
  expect(first.suspended!.cursor).toEqual([{ index: 1, via: "case:a-out" }, { index: 1 }]);
  expect(first.suspended!.wakeAt).toBeNull();
  expect(calls).toEqual(["a", "c1"]);

  calls.length = 0;
  const result = await resumeRule(deps, definition, task, first.suspended!, "done");
  expect(calls).toEqual(["c2", "after"]);
  expect(result.context.reply).toBe("done");
  expect(result.assignee).toBe("human");
  expect(result.suspended).toBeUndefined();
});

test("a wait in a default branch records a default frame", async () => {
  const definition = parse([
    {
      id: "br",
      type: "branch",
      on: "missing",
      cases: { yes: [tool("never")] },
      default: [{ id: "w", type: "wait", output: "reply", who: "x", endsOn: ["human"] }, tool("d2")],
    },
    { id: "done", type: "assign", to: "ai" },
  ]);
  const { deps, calls } = makeDeps();

  const first = await runRule(deps, definition, task);
  expect(first.suspended!.cursor).toEqual([{ index: 0, via: "default" }, { index: 0 }]);

  const result = await resumeRule(deps, definition, task, first.suspended!, "done");
  expect(calls).toEqual(["d2"]);
  expect(result.assignee).toBe("ai");
});

test("a wait inside a called rule resumes the called rule then the caller", async () => {
  const sub = {
    id: "rule-sub",
    definition: parse([
      tool("s1"),
      { id: "w", type: "wait", output: "reply", who: "x", until: { after: "1h" } },
      tool("s2"),
    ]),
  };
  const definition = parse([tool("a"), { id: "call", type: "call_rule", typeId: "sub", version: 2 }, tool("b"), {
    id: "done",
    type: "assign",
    to: "human",
  }]);
  const { deps, calls } = makeDeps({ "sub@2": sub });

  const first = await runRule(deps, definition, task);
  expect(first.suspended!.cursor).toEqual([{ index: 1, via: "call:sub@2" }, { index: 1 }]);
  expect(calls).toEqual(["a", "s1"]);

  calls.length = 0;
  const result = await resumeRule(deps, definition, task, first.suspended!, "timed_out");
  expect(calls).toEqual(["s2", "b"]);
  expect(result.assignee).toBe("human");
  expect(result.suspended).toBeUndefined();
});

test("hints for ai steps in a resumed called rule use the called rule's id", async () => {
  const sub = {
    id: "rule-sub",
    definition: parse([
      { id: "w", type: "wait", output: "reply", who: "x", endsOn: ["human"] },
      { id: "think", type: "ai", prompt: "go", output: "thought" },
    ]),
  };
  const definition = parse([{ id: "call", type: "call_rule", typeId: "sub", version: 1 }]);
  const { deps } = makeDeps({ "sub@1": sub });
  const asked: string[] = [];
  deps.getHints = (ruleId, stepId) => {
    asked.push(`${ruleId}/${stepId}`);
    return [];
  };
  deps.self = { typeId: "main", version: 1, ruleId: "rule-main" };

  const first = await runRule(deps, definition, task);
  await resumeRule(deps, definition, task, first.suspended!, "done");
  expect(asked).toEqual(["rule-sub/think"]);
});

test("two waits in a row: resuming past the first suspends at the second", async () => {
  const definition = parse([
    { id: "w1", type: "wait", output: "first", who: "x", until: { after: "1d" } },
    tool("chase"),
    { id: "w2", type: "wait", output: "second", who: "y", until: { after: "2d" } },
    { id: "done", type: "assign", to: "human" },
  ]);
  const { deps, calls } = makeDeps();

  const first = await runRule(deps, definition, task);
  expect(first.suspended!.stepId).toBe("w1");

  const second = await resumeRule(deps, definition, task, first.suspended!, "timed_out");
  expect(calls).toEqual(["chase"]);
  expect(second.suspended!.stepId).toBe("w2");
  expect(second.suspended!.cursor).toEqual([{ index: 2 }]);
  expect(second.suspended!.who).toBe("y");
  expect(second.suspended!.context.first).toBe("timed_out");
  expect(second.suspended!.wakeAt).toBe(computeWakeAt({ after: "2d" }, 0, null));
  expect(second.assignee).toBeNull();

  const final = await resumeRule(deps, definition, task, second.suspended!, "timed_out");
  expect(final.suspended).toBeUndefined();
  expect(final.assignee).toBe("human");
  expect(final.log.map((e) => e.stepId)).toEqual(["w1", "chase", "w2", "done"]);
});

test("a branch on the wait's output picks the case for the outcome", async () => {
  const definition = parse([
    { id: "w", type: "wait", output: "reply", who: "x", until: { after: "1d" }, endsOn: ["reply"] },
    {
      id: "br",
      type: "branch",
      on: "reply",
      cases: {
        replied: [tool("thank"), { id: "h", type: "assign", to: "human" }],
        timed_out: [tool("chase"), { id: "a", type: "assign", to: "ai" }],
      },
    },
  ]);

  for (const [outcome, expectedCall, expectedAssignee] of [
    ["replied", "thank", "human"],
    ["timed_out", "chase", "ai"],
  ] as const) {
    const { deps, calls } = makeDeps();
    const first = await runRule(deps, definition, task);
    const result = await resumeRule(deps, definition, task, first.suspended!, outcome);
    expect(calls).toEqual([expectedCall]);
    expect(result.assignee).toBe(expectedAssignee);
  }
});

test("a deadlineOffset wait on a task with no deadline fails", async () => {
  const definition = parse([
    { id: "w", type: "wait", output: "r", who: "x", until: { deadlineOffset: "+31d" } },
  ]);
  const { deps } = makeDeps();
  await expect(runRule(deps, definition, task)).rejects.toThrow(
    "wait step needs a task deadline for deadlineOffset",
  );
});

test("a deadlineOffset wait wakes relative to the task deadline", async () => {
  const definition = parse([
    { id: "w", type: "wait", output: "r", who: "x", until: { deadlineOffset: "+31d" } },
  ]);
  const { deps } = makeDeps();
  const result = await runRule(deps, definition, { ...task, deadline: "2026-03-01" });
  expect(result.suspended!.wakeAt).toBe(computeWakeAt({ deadlineOffset: "+31d" }, 0, "2026-03-01"));
});

test("a wait with no timer and no human end is rejected when it runs", async () => {
  const definition = parse([{ id: "w", type: "wait", output: "r", who: "x", endsOn: ["reply"] }]);
  const { deps } = makeDeps();
  await expect(runRule(deps, definition, task)).rejects.toThrow("wait step w can never end");
});

test("who and note are templated", async () => {
  const definition = parse([
    { id: "w", type: "wait", output: "r", who: "{{task.title}}", note: "chase {{context.a_out}}", endsOn: ["human"] },
  ]);
  const { deps } = makeDeps();
  const result = await runRule(deps, { ...definition }, { ...task, context: { a_out: "x" } });
  expect(result.suspended!.who).toBe("Invoice 42 overdue");
  expect(result.suspended!.note).toBe("chase x");
});

test("loop detection still applies after resuming inside a called rule", async () => {
  const sub = {
    id: "rule-sub",
    definition: parse([
      { id: "w", type: "wait", output: "r", who: "x", endsOn: ["human"] },
      { id: "again", type: "call_rule", typeId: "sub", version: 1 },
    ]),
  };
  const definition = parse([{ id: "call", type: "call_rule", typeId: "sub", version: 1 }]);
  const { deps } = makeDeps({ "sub@1": sub });
  deps.self = { typeId: "main", version: 1, ruleId: "rule-main" };

  const first = await runRule(deps, definition, task);
  expect(first.suspended!.cursor).toEqual([{ index: 0, via: "call:sub@1" }, { index: 0 }]);

  await expect(resumeRule(deps, definition, task, first.suspended!, "done")).rejects.toThrow(
    "rule loop detected: main@1 -> sub@1 -> sub@1",
  );
});

test("a cursor that does not point at the suspended wait is rejected", async () => {
  const { deps } = makeDeps();
  const first = await runRule(deps, topLevel, task);
  await expect(
    resumeRule(deps, topLevel, task, { ...first.suspended!, cursor: [{ index: 0 }] }, "done"),
  ).rejects.toThrow();
  await expect(
    resumeRule(deps, topLevel, task, { ...first.suspended!, stepId: "other" }, "done"),
  ).rejects.toThrow();
});
