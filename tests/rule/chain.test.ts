import { describe, expect, test } from "bun:test";
import { RuleDefinitionSchema, type RuleDefinition } from "../../src/domain/rule";
import { buildChainDefinition, findChainCycle, listSpawnSteps, needsResult, validateChain } from "../../src/rule/chain";

const spawn = (id: string, output: string, taskType: string, extra: object = {}) =>
  ({ id, type: "spawn", output, taskType, ...extra }) as const;

describe("listSpawnSteps", () => {
  test("finds spawns inside branches in document order", () => {
    const def: RuleDefinition = {
      steps: [
        spawn("a", "step1", "T1"),
        {
          id: "b",
          type: "branch",
          on: "x",
          cases: { one: [spawn("c", "step2", "T2")], two: [spawn("d", "step3", "T3")] },
          default: [spawn("e", "step4", "T4")],
        },
        spawn("f", "step5", "T5"),
      ],
    };
    expect(listSpawnSteps(def).map((s) => s.id)).toEqual(["a", "c", "d", "e", "f"]);
  });
});

describe("needsResult", () => {
  test("true when a later ai prompt references the output", () => {
    const def: RuleDefinition = {
      steps: [
        spawn("a", "step1", "T1"),
        { id: "p", type: "ai", prompt: "Got {{chain.step1.note}}", output: "o" },
      ],
    };
    expect(needsResult(def, "a")).toBe(true);
  });
  test("true for context.chain form and for pass", () => {
    const def: RuleDefinition = {
      steps: [
        spawn("a", "step1", "T1"),
        { id: "m", type: "mcp_tool", server: "s", tool: "t", input: { x: "{{ context.chain.step1.note }}" }, output: "o" },
        spawn("b", "step2", "T2", { pass: ["step1"] }),
      ],
    };
    expect(needsResult(def, "a")).toBe(true);
    const onlyPass: RuleDefinition = {
      steps: [spawn("a", "step1", "T1"), spawn("b", "step2", "T2", { pass: ["step1"] })],
    };
    expect(needsResult(onlyPass, "a")).toBe(true);
  });
  test("false when unused, for the last step, and for an earlier reference", () => {
    const def: RuleDefinition = {
      steps: [
        { id: "p", type: "ai", prompt: "{{chain.step1.note}}", output: "o" },
        spawn("a", "step1", "T1"),
        { id: "z", type: "assign", to: "human", note: "plain" },
      ],
    };
    expect(needsResult(def, "a")).toBe(false);
    expect(needsResult(def, "z")).toBe(false);
  });
  test("sees references inside handoff text and branch steps", () => {
    const def: RuleDefinition = {
      steps: [
        spawn("a", "step1", "T1"),
        {
          id: "b",
          type: "branch",
          on: "x",
          cases: { y: [{ id: "z", type: "assign", to: "human", open: [{ kind: "draft", label: "l", content: "{{chain.step1.note}}" }] }] },
        },
      ],
    };
    expect(needsResult(def, "a")).toBe(true);
  });
});

describe("validateChain", () => {
  const types = [
    { id: "T1", name: "Alpha", hasActiveRule: true },
    { id: "T2", name: "Beta", hasActiveRule: false },
  ];
  test("reports each problem once", () => {
    const def: RuleDefinition = {
      steps: [
        spawn("a", "step1", "T1", { pass: ["step2", "nope"] }),
        spawn("b", "step2", "T2"),
        spawn("c", "step2", "T1"),
        spawn("d", "step4", "TX"),
      ],
    };
    const problems = validateChain(def, types);
    expect(problems.length).toBe(5);
    expect(problems.filter((p) => p.includes("Beta") && p.includes("active rule")).length).toBe(1);
    expect(problems.filter((p) => p.includes("TX")).length).toBe(1);
    expect(problems.filter((p) => p.includes("step2") && p.toLowerCase().includes("duplicate")).length).toBe(1);
    expect(problems.filter((p) => p.includes("nope")).length).toBe(1);
    expect(problems.filter((p) => p.includes("step2") && p.includes("later")).length).toBe(1);
  });
  test("clean chain has no problems", () => {
    const def: RuleDefinition = { steps: [spawn("a", "step1", "T1"), spawn("b", "step2", "T1", { pass: ["step1"] })] };
    expect(validateChain(def, types)).toEqual([]);
  });
});

describe("findChainCycle", () => {
  const defs: Record<string, RuleDefinition> = {
    A: { steps: [spawn("s", "step1", "B")] },
    B: { steps: [spawn("s", "step1", "A")] },
    C: { steps: [spawn("s", "step1", "D")] },
    D: { steps: [{ id: "h", type: "assign", to: "human" }] },
  };
  const of = (id: string) => defs[id] ?? null;
  test("A to B to A", () => {
    expect(findChainCycle(defs.A!, "A", of)).toEqual(["A", "B", "A"]);
  });
  test("acyclic is null", () => {
    expect(findChainCycle(defs.C!, "C", of)).toBeNull();
  });
  test("one-off only cycles through types that cycle among themselves", () => {
    const oneOff: RuleDefinition = { steps: [spawn("s", "step1", "C")] };
    expect(findChainCycle(oneOff, null, of)).toBeNull();
    const toA: RuleDefinition = { steps: [spawn("s", "step1", "A")] };
    expect(findChainCycle(toA, null, of)).toEqual(["A", "B", "A"]);
  });
  test("self spawn", () => {
    expect(findChainCycle({ steps: [spawn("s", "step1", "A")] }, "A", () => null)).toEqual(["A", "A"]);
  });
});

describe("buildChainDefinition", () => {
  test("human closing", () => {
    const def = buildChainDefinition(
      [{ typeId: "T1", typeName: "Alpha", brief: "do it" }, { typeId: "T2", typeName: "Beta" }],
      "human",
    );
    expect(RuleDefinitionSchema.safeParse(def).success).toBe(true);
    expect(def.steps.map((s) => s.id)).toEqual(["chain1", "chain2", expect.any(String)]);
    expect(def.steps[0]).toMatchObject({ type: "spawn", output: "step1", taskType: "T1", brief: "do it" });
    expect(def.steps[1]).toMatchObject({ output: "step2", taskType: "T2" });
    expect(def.steps[2]).toMatchObject({ type: "assign", to: "human", note: "Chain finished" });
  });
  test("ai closing", () => {
    const def = buildChainDefinition([{ typeId: "T1", typeName: "Alpha" }], "ai");
    expect(RuleDefinitionSchema.safeParse(def).success).toBe(true);
    expect(def.steps.at(-1)).toMatchObject({ type: "assign", to: "ai" });
  });
});
