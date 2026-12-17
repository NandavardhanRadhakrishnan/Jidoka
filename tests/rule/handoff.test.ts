import { test, expect } from "bun:test";
import { RuleDefinitionSchema } from "../../src/domain/rule";
import { runRule, resolveHandoff } from "../../src/rule/executor";
import type { Task } from "../../src/domain/task";
import type { AgentRunner } from "../../src/agent/runner";

const task: Task = {
  id: "t1",
  sourceId: "outlook",
  externalId: "m1",
  url: "https://outlook.office.com/mail/id/m1",
  title: "Where is my order?",
  body: "Nothing arrived.",
  metadata: { from: "customer@example.com" },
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

const scope = {
  task: { title: "Where is my order?", url: "https://example.com/m1" },
  context: { reply: "We are checking with the courier.", brief_session: "sess-99", blank: "" },
};

test("session targets become a resume command and empty ones are dropped", () => {
  const resolved = resolveHandoff(
    [
      { kind: "url", label: "The email", url: "{{task.url}}" },
      { kind: "url", label: "Missing", url: "{{context.blank}}" },
      { kind: "draft", label: "Reply", content: "{{context.reply}}" },
      { kind: "session", label: "Prep chat", sessionId: "{{context.brief_session}}" },
      { kind: "session", label: "No session", sessionId: "{{context.nothing}}" },
      { kind: "command", label: "Checkout", command: "gh pr checkout 42" },
    ],
    scope,
  );

  expect(resolved).toEqual([
    { kind: "url", label: "The email", url: "https://example.com/m1" },
    { kind: "draft", label: "Reply", content: "We are checking with the courier." },
    { kind: "command", label: "Prep chat", command: "claude --resume sess-99" },
    { kind: "command", label: "Checkout", command: "gh pr checkout 42" },
  ]);
});

test("an agent step's session id reaches the handoff the assign step declares", async () => {
  const definition = RuleDefinitionSchema.parse({
    steps: [
      {
        id: "s1",
        type: "agent",
        prompt: "Review {{task.title}}",
        tools: ["github__get_pr"],
        output: "review",
      },
      {
        id: "s2",
        type: "assign",
        to: "human",
        open: [
          { kind: "url", label: "The email", url: "{{task.url}}" },
          { kind: "session", label: "Review conversation", sessionId: "{{context.review_session}}" },
        ],
      },
    ],
  });

  const runner: AgentRunner = {
    id: "fake",
    async run() {
      return { text: "looks fine", toolCalls: [], sessionId: "sess-abc" };
    },
  };

  const result = await runRule(
    {
      provider: { id: "stub", async complete() { return { text: "", toolCalls: [] }; } },
      callTool: async () => "",
      loadRule: () => null,
      listTools: () => [
        { name: "github__get_pr", description: "PR", inputSchema: { type: "object" } },
      ],
      runAgent: runner,
    },
    definition,
    task,
  );

  expect(result.context.review_session).toBe("sess-abc");
  expect(result.handoff).toEqual([
    { kind: "url", label: "The email", url: "https://outlook.office.com/mail/id/m1" },
    { kind: "command", label: "Review conversation", command: "claude --resume sess-abc" },
  ]);
  expect(result.assignee).toBe("human");
});

test("an assign step with no open list produces no handoff", async () => {
  const definition = RuleDefinitionSchema.parse({
    steps: [{ id: "s1", type: "assign", to: "human" }],
  });

  const result = await runRule(
    {
      provider: { id: "stub", async complete() { return { text: "", toolCalls: [] }; } },
      callTool: async () => "",
      loadRule: () => null,
    },
    definition,
    task,
  );

  expect(result.handoff).toBeUndefined();
});

test("a draft with send renders its input and injects the draft text at bodyField", () => {
  const resolved = resolveHandoff(
    [
      {
        kind: "draft",
        label: "Reply",
        content: "Hi {{context.name}}",
        send: {
          server: "gmail",
          tool: "reply",
          input: { to: "{{task.email}}", body: "" },
          bodyField: "body",
        },
      },
    ],
    { task: { email: "a@b.c" }, context: { name: "Sam" } },
    undefined,
    "r1",
  );

  expect(resolved).toEqual([
    {
      kind: "draft",
      label: "Reply",
      content: "Hi Sam",
      send: {
        server: "gmail",
        tool: "reply",
        input: { to: "a@b.c", body: "Hi Sam" },
        bodyField: "body",
        ruleId: "r1",
        status: "ready",
      },
    },
  ]);
});

test("a draft with empty content is dropped together with its send", () => {
  const resolved = resolveHandoff(
    [
      {
        kind: "draft",
        label: "Reply",
        content: "{{context.blank}}",
        send: { server: "gmail", tool: "reply", input: {}, bodyField: "body" },
      },
    ],
    scope,
  );
  expect(resolved).toEqual([]);
});

test("running a rule with a send draft never calls the tool", async () => {
  const calls: string[] = [];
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
            content: "Hello",
            send: { server: "gmail", tool: "reply", input: {}, bodyField: "body" },
          },
        ],
      },
    ],
  });
  const result = await runRule(
    {
      provider: {} as never,
      callTool: async (s, t) => {
        calls.push(`${s}__${t}`);
        return "";
      },
      loadRule: () => null,
      self: { typeId: "type-1", version: 1, ruleId: "r9" },
    },
    definition,
    task,
  );
  expect(calls).toEqual([]);
  const draft = result.handoff?.[0];
  expect(draft?.kind === "draft" && draft.send?.ruleId).toBe("r9");
});
