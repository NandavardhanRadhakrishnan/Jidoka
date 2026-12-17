import { test, expect } from "bun:test";
import { buildRule, validateReferences } from "../../src/rule/builder";
import { RuleDefinitionSchema } from "../../src/domain/rule";
import type { AiProvider } from "../../src/ai/provider";
import type { TaskType } from "../../src/domain/taskType";
import { modelCatalog } from "../../src/ai/models";

const models = modelCatalog("anthropic");

const type: TaskType = {
  id: "type-1",
  name: "Customer email",
  description: "A question from an external customer",
  examples: [],
  status: "proposed",
  defaultPriority: "normal",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function scripted(replies: string[]): AiProvider & { prompts: string[] } {
  let i = 0;
  return {
    id: "stub",
    prompts: [],
    async complete(req) {
      const last = req.messages.at(-1);
      const content = last && "content" in last ? last.content : "";
      this.prompts.push(`${req.system ?? ""}\n${content}`);
      return { text: replies[i++] ?? "", toolCalls: [] };
    },
  };
}

const valid = JSON.stringify({
  steps: [
    { id: "s1", type: "ai", prompt: "Summarize {{task.body}}", output: "summary" },
    { id: "s2", type: "assign", to: "human", note: "{{context.summary}}" },
  ],
});

test("buildRule returns a validated definition", async () => {
  const provider = scripted([valid]);

  const definition = await buildRule(provider, {
    type,
    description: "Summarize the email then give it to a human",
    tools: [
      { name: "outlook__get_thread", description: "Fetch a thread", inputSchema: { type: "object" } },
    ],
    models: [],
  });

  expect(definition.steps).toHaveLength(2);
  expect(definition.steps[0]).toMatchObject({ type: "ai", output: "summary" });
  expect(provider.prompts[0]).toContain("outlook__get_thread");
  expect(provider.prompts[0]).toContain("Summarize the email then give it to a human");
});

test("buildRule retries once when the model emits an invalid step", async () => {
  const provider = scripted([
    JSON.stringify({ steps: [{ id: "s1", type: "teleport" }] }),
    valid,
  ]);

  const definition = await buildRule(provider, { type, description: "d", tools: [], models: [] });

  expect(definition.steps).toHaveLength(2);
  expect(provider.prompts).toHaveLength(2);
});

test("buildRule rejects a definition that references an unknown tool", async () => {
  const provider = scripted([
    JSON.stringify({
      steps: [
        { id: "s1", type: "mcp_tool", server: "ghost", tool: "x", input: {}, output: "o" },
        { id: "s2", type: "assign", to: "human" },
      ],
    }),
    valid,
  ]);

  const definition = await buildRule(provider, {
    type,
    description: "d",
    tools: [
      { name: "outlook__get_thread", description: "Fetch a thread", inputSchema: { type: "object" } },
    ],
    models: [],
  });

  expect(definition.steps[0]).toMatchObject({ type: "ai" });
  expect(provider.prompts[1]).toContain("ghost");
});

test("buildRule keeps a model the response sets on an ai/agent step", async () => {
  const withModel = JSON.stringify({
    steps: [
      { id: "s1", type: "ai", prompt: "Summarize {{task.body}}", model: "claude-haiku-4-5-20251001", output: "summary" },
      { id: "s2", type: "assign", to: "human" },
    ],
  });
  const provider = scripted([withModel]);

  const definition = await buildRule(provider, { type, description: "d", tools: [], models });

  expect(definition.steps[0]).toMatchObject({ model: "claude-haiku-4-5-20251001" });
  expect(provider.prompts[0]).toContain("claude-haiku-4-5-20251001");
});

test("buildRule retries when the response sets an unknown model id", async () => {
  const provider = scripted([
    JSON.stringify({
      steps: [
        { id: "s1", type: "ai", prompt: "x", model: "gpt-nonexistent", output: "o" },
        { id: "s2", type: "assign", to: "human" },
      ],
    }),
    valid,
  ]);

  const definition = await buildRule(provider, { type, description: "d", tools: [], models });

  expect(definition.steps).toHaveLength(2);
  expect(provider.prompts[1]).toContain("gpt-nonexistent");
});

test("buildRule includes previous rule and hints when previousRule is supplied", async () => {
  const previousDefinition = RuleDefinitionSchema.parse({
    steps: [
      { id: "s1", type: "ai", prompt: "Old prompt", output: "summary" },
      { id: "s2", type: "assign", to: "human" },
    ],
  });
  const provider = scripted([valid]);

  await buildRule(provider, {
    type,
    description: "Refresh handling",
    tools: [],
    models: [],
    previousRule: {
      definition: previousDefinition,
      hints: [
        { id: "h1", ruleId: "r1", stepId: "s1", text: "Use title case", excerpt: null, createdAt: "t" },
      ],
    },
  });

  expect(provider.prompts[0]).toContain("Previous active rule");
  expect(provider.prompts[0]).toContain("Old prompt");
  expect(provider.prompts[0]).toContain("step s1 (output: summary): Use title case");
});

test("buildRule without previousRule sends the same message as before this feature", async () => {
  const input = {
    type,
    description: "Summarize the email then give it to a human",
    tools: [
      { name: "outlook__get_thread", description: "Fetch a thread", inputSchema: { type: "object" } },
    ] as const,
    models: [] as const,
  };
  const first = scripted([valid]);
  await buildRule(first, { ...input, tools: [...input.tools], models: [...input.models] });
  const second = scripted([valid]);
  await buildRule(second, { ...input, tools: [...input.tools], models: [...input.models] });

  expect(second.prompts[0]).toBe(first.prompts[0]);
});

test("the builder is told to read full conversation history and to resume agent sessions on follow-ups", async () => {
  const provider = scripted([valid]);

  await buildRule(provider, { type, description: "Acknowledge each bug report", tools: [], models });

  expect(provider.prompts[0]).toContain("full history");
  expect(provider.prompts[0]).toContain('"resumeSessionFrom"');
});

test("a rebuild may change preserved steps that break the builder's current rules", async () => {
  const provider = scripted([valid]);
  const previous = JSON.parse(valid);

  await buildRule(provider, {
    type,
    description: "Same as before",
    tools: [],
    models,
    previousRule: { definition: previous, hints: [] },
  });

  expect(provider.prompts[0]).toContain("unless a preserved step falls short of the Rules");
});

test("the builder prompt teaches the draft send block and when to use it", async () => {
  const provider = scripted([valid]);
  await buildRule(provider, { type, description: "Reply to the customer", tools: [], models: [] });
  expect(provider.prompts[0]).toContain('"send"');
  expect(provider.prompts[0]).toContain("bodyField");
  expect(provider.prompts[0]).toContain("approve");
});

test("validateReferences flags a draft send tool that is not in the available tool list", () => {
  const definition = RuleDefinitionSchema.parse({
    steps: [
      {
        id: "s1",
        type: "assign",
        to: "human",
        open: [
          {
            kind: "draft",
            label: "Reply",
            content: "x",
            send: { server: "ghost", tool: "reply", input: {}, bodyField: "body" },
          },
        ],
      },
    ],
  });
  const problems = validateReferences(definition, [], []);
  expect(problems.join("\n")).toContain("ghost/reply");
});

import { BUILDER_SYSTEM } from "../../src/rule/builder";

const human = { type: "assign", to: "human" } as const;
const waitTools = [{ name: "mail__send", description: "send", inputSchema: {} }];

function waitProblems(steps: unknown[]) {
  return validateReferences(RuleDefinitionSchema.parse({ steps }), waitTools, []);
}

test("validateReferences flags a wait that can never end", () => {
  const problems = waitProblems([
    { id: "w1", type: "wait", who: "x", endsOn: ["reply"], output: "o" },
    { id: "a", ...human },
  ]);
  expect(problems).toContain('wait step w1 can never end: give it "until" or "human" in endsOn');
});

test("validateReferences flags invalid wait durations and offsets", () => {
  const problems = waitProblems([
    { id: "w1", type: "wait", who: "x", until: { after: "soon" }, output: "o1" },
    { id: "w2", type: "wait", who: "x", until: { deadlineOffset: "31d" }, output: "o2" },
    { id: "a", ...human },
  ]);
  expect(problems).toContain('invalid duration "soon" in wait step w1');
  expect(problems).toContain('invalid deadlineOffset "31d" in wait step w2');
});

test("validateReferences flags duplicate wait outputs, including nested ones", () => {
  const problems = waitProblems([
    { id: "w1", type: "wait", who: "x", until: { after: "1d" }, output: "o" },
    {
      id: "b",
      type: "branch",
      on: "o",
      cases: { replied: [{ id: "w2", type: "wait", who: "x", until: { after: "1d" }, output: "o" }, { id: "a1", ...human }] },
      default: [{ id: "a2", ...human }],
    },
  ]);
  expect(problems).toContain("duplicate wait output: o");
});

test("validateReferences accepts a dunning ladder", () => {
  const branchTail = [{ id: "a", ...human }];
  const problems = waitProblems([
    { id: "w1", type: "wait", who: "customer", until: { deadlineOffset: "+31d" }, endsOn: ["reply"], output: "first" },
    { id: "s", type: "mcp_tool", server: "mail", tool: "send", input: {}, output: "sent" },
    { id: "w2", type: "wait", who: "customer", until: { deadlineOffset: "+61d" }, endsOn: ["reply"], output: "second" },
    { id: "b", type: "branch", on: "second", cases: { replied: branchTail.map((s) => ({ ...s, id: "a1" })) }, default: [{ id: "a2", ...human }] },
  ]);
  expect(problems).toEqual([]);
});

test("BUILDER_SYSTEM teaches the wait step", () => {
  expect(BUILDER_SYSTEM).toContain('"type": "wait"');
  expect(BUILDER_SYSTEM).toContain("every wait must end");
});

const spawnReply = (taskType: string) =>
  JSON.stringify({
    steps: [
      { id: "c1", type: "spawn", output: "quote", taskType },
      { id: "end", type: "assign", to: "human" },
    ],
  });

test("BUILDER_SYSTEM documents spawn", async () => {
  const { BUILDER_SYSTEM } = await import("../../src/rule/builder");
  expect(BUILDER_SYSTEM).toContain("spawn");
  expect(BUILDER_SYSTEM).toContain("{{chain.<output>.note}}");
});

test("a spawn of a known runnable type passes, and the catalogue is in the prompt", async () => {
  const provider = scripted([spawnReply("t-quote")]);
  const chainTypes = [{ id: "t-quote", name: "Quote request", hasActiveRule: true }];
  const def = await buildRule(provider, { type, description: "d", tools: [], models, chainTypes });
  expect(def.steps[0]?.type).toBe("spawn");
  expect(provider.prompts[0]).toContain("Quote request");
  expect(provider.prompts[0]).toContain("t-quote");
});

test("a spawn of an unknown type is retried with the type named in the feedback", async () => {
  const provider = scripted([spawnReply("t-ghost"), spawnReply("t-quote")]);
  const chainTypes = [{ id: "t-quote", name: "Quote request", hasActiveRule: true }];
  const def = await buildRule(provider, { type, description: "d", tools: [], models, chainTypes });
  expect(provider.prompts).toHaveLength(2);
  expect(provider.prompts[1]).toContain("t-ghost");
  expect(def.steps[0]).toMatchObject({ taskType: "t-quote" });
});

test("a spawn of a rule-less type is retried, naming the type", async () => {
  const provider = scripted([spawnReply("t-quote"), spawnReply("t-quote")]);
  const chainTypes = [{ id: "t-quote", name: "Quote request", hasActiveRule: false }];
  await expect(buildRule(provider, { type, description: "d", tools: [], models, chainTypes })).rejects.toThrow(
    /Quote request/,
  );
});

test("validateReferences without chainTypes does not check spawns", () => {
  const def = RuleDefinitionSchema.parse(JSON.parse(spawnReply("t-ghost")));
  expect(validateReferences(def, [], models)).toEqual([]);
});

test("validateReferences flags an assign person missing from the roster", () => {
  const definition = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "human", person: "p-gone" }],
  });
  const problems = validateReferences(definition, [], [], undefined, [{ id: "p-1" }]);
  expect(problems.join("\n")).toContain('unknown person "p-gone" in assign step s1');
  expect(validateReferences(definition, [], [], undefined, [{ id: "p-gone" }])).toEqual([]);
});

test("validateReferences ignores assign person when no roster is passed", () => {
  const definition = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "human", person: "p-gone" }],
  });
  expect(validateReferences(definition, [], [])).toEqual([]);
});

test("the builder prompt lists roster people and the assign person field", async () => {
  const provider = scripted([JSON.stringify({ steps: [{ id: "s1", type: "assign", to: "human", person: "p-1" }] })]);
  const definition = await buildRule(provider, {
    type: { id: "t", name: "Invoices", description: "d", examples: [], status: "active", defaultPriority: "normal", createdAt: "x", updatedAt: "x" },
    description: "Send invoice queries to Priya",
    tools: [],
    models: [],
    people: [{ id: "p-1", name: "Priya", org: "Supplier Ltd" }],
  });
  expect(provider.prompts[0]).toContain('"person"');
  expect(provider.prompts[0]).toContain("p-1");
  expect(provider.prompts[0]).toContain("Priya");
  expect((definition.steps[0] as { person?: string }).person).toBe("p-1");
});
