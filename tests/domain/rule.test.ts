import { test, expect } from "bun:test";
import { RuleDefinitionSchema } from "../../src/domain/rule";

test("an assign-to-ai step accepts an optional agentTask with AgentStep-shaped defaults", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [
      {
        id: "s1",
        type: "assign",
        to: "ai",
        agentTask: { prompt: "Resolve {{task.title}}", tools: ["files__write"] },
      },
    ],
  });

  const step = parsed.steps[0];
  if (step?.type !== "assign") throw new Error("expected an assign step");
  expect(step.agentTask?.prompt).toBe("Resolve {{task.title}}");
  expect(step.agentTask?.tools).toEqual(["files__write"]);
  expect(step.agentTask?.maxIterations).toBe(6);
});

test("an assign-to-human step does not require agentTask", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "human" }],
  });
  const step = parsed.steps[0];
  if (step?.type !== "assign") throw new Error("expected an assign step");
  expect(step.agentTask).toBeUndefined();
});

test("an assign-to-ai step with no agentTask parses fine too, for the fallback path", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "ai" }],
  });
  const step = parsed.steps[0];
  if (step?.type !== "assign") throw new Error("expected an assign step");
  expect(step.to).toBe("ai");
  expect(step.agentTask).toBeUndefined();
});

test("agentTask.tools defaults to an empty array when omitted", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "ai", agentTask: { prompt: "p" } }],
  });
  const step = parsed.steps[0];
  if (step?.type !== "assign") throw new Error("expected an assign step");
  expect(step.agentTask?.tools).toEqual([]);
});

test("agentTask.maxIterations is bounded like an agent step's", () => {
  expect(() =>
    RuleDefinitionSchema.parse({
      steps: [{ id: "s1", type: "assign", to: "ai", agentTask: { prompt: "p", maxIterations: 99 } }],
    }),
  ).toThrow();
});

test("a wait step parses with endsOn defaulting to []", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [{ id: "w", type: "wait", output: "w", who: "customer", until: { after: "3d" } }],
  });
  const step = parsed.steps[0];
  if (step?.type !== "wait") throw new Error("expected wait");
  expect(step.endsOn).toEqual([]);
});

test("a wait step rejects an until that is neither shape", () => {
  expect(() =>
    RuleDefinitionSchema.parse({
      steps: [{ id: "w", type: "wait", output: "w", who: "x", until: { foo: "1d" } }],
    }),
  ).toThrow();
});

test("a wait step nests inside a branch case", () => {
  const parsed = RuleDefinitionSchema.parse({
    steps: [
      {
        id: "b",
        type: "branch",
        on: "x",
        cases: { a: [{ id: "w", type: "wait", output: "w", who: "x", endsOn: ["human"] }] },
      },
    ],
  });
  expect(parsed.steps).toHaveLength(1);
});

test("a spawn step needs id, output and taskType", () => {
  const ok = RuleDefinitionSchema.safeParse({ steps: [{ id: "s", type: "spawn", output: "o", taskType: "t" }] });
  expect(ok.success).toBe(true);
  const bad = RuleDefinitionSchema.safeParse({ steps: [{ id: "s", type: "spawn", output: "o" }] });
  expect(bad.success).toBe(false);
});

test("assign step accepts person for human and rejects it for ai", () => {
  const ok = RuleDefinitionSchema.safeParse({
    steps: [{ id: "s1", type: "assign", to: "human", person: "p-1" }],
  });
  expect(ok.success).toBe(true);
  const bad = RuleDefinitionSchema.safeParse({
    steps: [{ id: "s1", type: "assign", to: "ai", person: "p-1" }],
  });
  expect(bad.success).toBe(false);
  expect(JSON.stringify(bad.error?.issues)).toContain("person can only be set when assigning to a human");
});

test("an assign step without person still parses", () => {
  const parsed = RuleDefinitionSchema.parse({ steps: [{ id: "s1", type: "assign", to: "human" }] });
  const step = parsed.steps[0];
  if (step?.type !== "assign") throw new Error("expected an assign step");
  expect(step.person).toBeUndefined();
});
