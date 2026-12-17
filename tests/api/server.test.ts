import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import { getTask, insertTask, updateTask, deleteTask } from "../../src/repo/tasks";
import { insertTaskType } from "../../src/repo/taskTypes";
import { insertRule, activateRule } from "../../src/repo/rules";
import { insertHint, listHintsForRule, listHintsForStep } from "../../src/repo/hints";
import { createServer } from "../../src/api/server";
import { listAudit } from "../../src/repo/audit";
import { createPerson } from "../../src/repo/roster";
import type { AppDeps } from "../../src/orchestrator";
import type { AiProvider, ToolSpec } from "../../src/ai/provider";

function app(
  replies: string[] = [],
  tools: ToolSpec[] = [],
): { deps: AppDeps; fetch: (req: Request) => Promise<Response> } {
  const db = openDb(":memory:");
  migrate(db);
  let i = 0;
  const provider: AiProvider = {
    id: "stub",
    async complete() {
      return { text: replies[i++] ?? "", toolCalls: [] };
    },
  };
  const deps: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: { listTools: () => tools, callTool: async () => "" },
  };
  const server = createServer(deps);
  return { deps, fetch: async (req) => server.fetch(req) };
}

test("POST /api/tasks responds immediately, then triages in the background", async () => {
  const { deps, fetch } = app([
    JSON.stringify({
      scores: [],
      proposal: { name: "Manual note", description: "Typed in by hand", rationale: "first" },
    }),
  ]);

  const response = await fetch(
    new Request("http://localhost/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Check the invoice", body: "Totals differ by 30" }),
    }),
  );

  // The response must not wait on triage — it reports the freshly ingested
  // task so the request (and any UI holding it open) never blocks on an AI call.
  expect(response.status).toBe(201);
  const body = (await response.json()) as { task: { id: string; sourceId: string; state: string; typeId: string | null } };
  expect(body.task.sourceId).toBe("manual");
  expect(body.task.state).toBe("ingested");
  expect(body.task.typeId).toBeNull();

  await Bun.sleep(10);
  const settled = getTask(deps.db, body.task.id);
  expect(settled?.state).toBe("needs_onboarding");
  expect(settled?.typeId).not.toBeNull();
});

test("POST /api/tasks rejects a missing title and a duplicate external id", async () => {
  const { deps, fetch } = app([]);
  insertTask(deps.db, { sourceId: "manual", externalId: "dupe", title: "One", body: "b" });

  const noTitle = await fetch(
    new Request("http://localhost/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "no title here" }),
    }),
  );
  expect(noTitle.status).toBe(400);

  const duplicate = await fetch(
    new Request("http://localhost/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Again", externalId: "dupe" }),
    }),
  );
  expect(duplicate.status).toBe(409);
});

test("a malformed JSON body is a 400, not a crash", async () => {
  const { deps, fetch } = app([]);
  const type = insertTaskType(deps.db, { name: "Email query", description: "d" });

  const inject = await fetch(
    new Request("http://localhost/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json at all",
    }),
  );
  expect(inject.status).toBe(400);

  const onboard = await fetch(
    new Request(`http://localhost/api/types/${type.id}/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{oops",
    }),
  );
  expect(onboard.status).toBe(400);
});

test("a human can complete a task and reopen it", async () => {
  const { deps, fetch } = app();
  const task = insertTask(deps.db, {
    sourceId: "manual",
    externalId: "m9",
    title: "Call the supplier",
    body: "b",
  });
  deps.db.query("UPDATE tasks SET state = 'assigned_human', assignee = 'human' WHERE id = ?").run(
    task.id,
  );

  const done = (await (
    await fetch(
      new Request(`http://localhost/api/tasks/${task.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "supplier agreed to credit it" }),
      }),
    )
  ).json()) as { task: { state: string; context: Record<string, unknown> } };

  expect(done.task.state).toBe("done");
  expect(done.task.context.completionNote).toBe("supplier agreed to credit it");
  expect(done.task.context.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

  const reopened = (await (
    await fetch(new Request(`http://localhost/api/tasks/${task.id}/reopen`, { method: "POST" }))
  ).json()) as { task: { state: string; assignee: string; context: Record<string, unknown> } };

  expect(reopened.task.state).toBe("assigned_human");
  expect(reopened.task.assignee).toBe("human");
  expect(reopened.task.context.completedAt).toBeUndefined();
  expect(reopened.task.context.completionNote).toBeUndefined();
});

test("completing without a note works, completing twice is a no-op, unknown ids 404", async () => {
  const { deps, fetch } = app();
  const task = insertTask(deps.db, { sourceId: "manual", externalId: "m10", title: "T", body: "" });

  const first = (await (
    await fetch(
      new Request(`http://localhost/api/tasks/${task.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    )
  ).json()) as { task: { state: string; context: Record<string, unknown> } };
  expect(first.task.state).toBe("done");
  expect(first.task.context.completionNote).toBeUndefined();

  const again = (await (
    await fetch(new Request(`http://localhost/api/tasks/${task.id}/complete`, { method: "POST" }))
  ).json()) as { task: { state: string; context: { completedAt: string } } };
  expect(again.task.state).toBe("done");
  expect(again.task.context.completedAt).toBe(first.task.context.completedAt as string);

  expect(
    (await fetch(new Request("http://localhost/api/tasks/ghost/complete", { method: "POST" }))).status,
  ).toBe(404);
  expect(
    (await fetch(new Request("http://localhost/api/tasks/ghost/reopen", { method: "POST" }))).status,
  ).toBe(404);
});

test("GET /api/tasks returns tasks", async () => {
  const { deps, fetch } = app();
  insertTask(deps.db, { sourceId: "outlook", externalId: "m1", title: "One", body: "b" });

  const response = await fetch(new Request("http://localhost/api/tasks"));

  expect(response.status).toBe(200);
  const body = (await response.json()) as { tasks: { title: string }[] };
  expect(body.tasks.map((t) => t.title)).toEqual(["One"]);
});

test("GET /api/types returns types with their active rule", async () => {
  const { deps, fetch } = app();
  insertTaskType(deps.db, { name: "Customer email", description: "d" });

  const body = (await (await fetch(new Request("http://localhost/api/types"))).json()) as {
    types: { name: string; activeRuleId: string | null }[];
  };

  expect(body.types).toEqual([
    expect.objectContaining({ name: "Customer email", activeRuleId: null }),
  ]);
});

test("POST /api/tasks/:id/type confirms an ambiguous task", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });
  const task = insertTask(deps.db, { sourceId: "outlook", externalId: "m1", title: "One", body: "b" });

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${task.id}/type`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ typeId: type.id }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { task: { typeId: string; state: string } };
  expect(body.task.typeId).toBe(type.id);
  expect(body.task.state).toBe("needs_onboarding");
});

test("POST /api/types/:id/onboard builds a draft rule and activate publishes it", async () => {
  const { deps, fetch } = app([
    JSON.stringify({
      steps: [
        { id: "s1", type: "ai", prompt: "Summarize {{task.body}}", output: "summary" },
        { id: "s2", type: "assign", to: "human" },
      ],
    }),
  ]);
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });

  const draft = (await (
    await fetch(
      new Request(`http://localhost/api/types/${type.id}/onboard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "Summarize then hand to a human" }),
      }),
    )
  ).json()) as { rule: { id: string; status: string } };

  expect(draft.rule.status).toBe("draft");

  const activated = (await (
    await fetch(
      new Request(`http://localhost/api/rules/${draft.rule.id}/activate`, {
        method: "POST",
      }),
    )
  ).json()) as { rule: { status: string } };

  expect(activated.rule.status).toBe("active");

  // Waiting tasks are processed after the response, so the route must not block.
  await Bun.sleep(10);
});

test("activating a rule with write tools rejects activation until the exact set is acknowledged", async () => {
  const writeTool: ToolSpec = {
    name: "files__write_file",
    description: "",
    inputSchema: {},
    annotations: { readOnlyHint: false },
  };
  const { deps, fetch } = app([], [writeTool]);
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });
  const draft = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        {
          id: "s1",
          type: "agent",
          prompt: "p",
          tools: ["files__write_file"],
          maxIterations: 6,
          output: "o",
        },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });

  const noBody = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, { method: "POST" }),
  );
  expect(noBody.status).toBe(400);
  const noBodyJson = (await noBody.json()) as { missing?: string[] };
  expect(noBodyJson.missing).toEqual(["files__write_file"]);

  const wrongAck = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgedWriteTools: ["files__some_other_tool"] }),
    }),
  );
  expect(wrongAck.status).toBe(400);
  const wrongAckJson = (await wrongAck.json()) as { missing?: string[]; extra?: string[] };
  expect(wrongAckJson.missing).toEqual(["files__write_file"]);
  expect(wrongAckJson.extra).toEqual(["files__some_other_tool"]);

  const correct = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgedWriteTools: ["files__write_file"] }),
    }),
  );
  expect(correct.status).toBe(200);
  const correctJson = (await correct.json()) as { rule: { status: string } };
  expect(correctJson.rule.status).toBe("active");
});

test("an assign-to-ai step's agentTask tools also require acknowledgment to activate", async () => {
  const writeTool: ToolSpec = {
    name: "files__write_file",
    description: "",
    inputSchema: {},
    annotations: { readOnlyHint: false },
  };
  const { deps, fetch } = app([], [writeTool]);
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });
  const draft = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        {
          id: "s1",
          type: "assign",
          to: "ai",
          agentTask: { prompt: "p", tools: ["files__write_file"], maxIterations: 6 },
        },
      ],
    },
  });

  const missingAck = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, { method: "POST" }),
  );
  expect(missingAck.status).toBe(400);

  const ok = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgedWriteTools: ["files__write_file"] }),
    }),
  );
  expect(ok.status).toBe(200);
});

test("activating a rule with no write tools needs no acknowledgment at all", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });
  const draft = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        { id: "s1", type: "ai", prompt: "p", output: "o" },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });

  const response = await fetch(
    new Request(`http://localhost/api/rules/${draft.id}/activate`, { method: "POST" }),
  );
  expect(response.status).toBe(200);
});

test("a request for an unknown task returns 404", async () => {
  const { fetch } = app();

  const response = await fetch(
    new Request("http://localhost/api/tasks/nope/skip-onboarding", { method: "POST" }),
  );

  expect(response.status).toBe(404);
});

test("GET /api/models returns the configured provider's catalog", async () => {
  const { fetch } = app();

  const body = (await (await fetch(new Request("http://localhost/api/models"))).json()) as {
    provider: string;
    models: { id: string; label: string }[];
  };

  expect(body.provider).toBe("anthropic");
  expect(body.models.map((m) => m.id)).toContain("claude-sonnet-5");
});

test("GET /api/mcp/tools returns the configured tool catalog", async () => {
  const db = openDb(":memory:");
  migrate(db);
  const deps: AppDeps = {
    db,
    provider: { id: "stub", async complete() { return { text: "", toolCalls: [] }; } },
    modelProvider: "anthropic",
    mcp: {
      listTools: () => [{ name: "outlook__get_thread", description: "Fetch a thread", inputSchema: { type: "object" } }],
      callTool: async () => "",
    },
  };
  const server = createServer(deps);

  const body = (await (
    await server.fetch(new Request("http://localhost/api/mcp/tools"))
  ).json()) as { tools: { name: string }[] };

  expect(body.tools.map((t) => t.name)).toEqual(["outlook__get_thread"]);
});

test("POST /api/types/:id/rules saves a hand-edited definition as a new draft version", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });

  const response = await fetch(
    new Request(`http://localhost/api/types/${type.id}/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        definition: {
          steps: [
            { id: "s1", type: "ai", prompt: "Summarize {{task.body}}", output: "summary" },
            { id: "s2", type: "assign", to: "human" },
          ],
        },
      }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { rule: { version: number; status: string } };
  expect(body.rule).toMatchObject({ version: 1, status: "draft" });
});

test("POST /api/types/:id/rules rejects a definition with no terminal assign step with 400", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });

  const response = await fetch(
    new Request(`http://localhost/api/types/${type.id}/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        definition: { steps: [{ id: "s1", type: "ai", prompt: "x", output: "o" }] },
      }),
    }),
  );

  expect(response.status).toBe(400);
  const body = (await response.json()) as { error: string };
  expect(body.error).toContain("assign");
});

test("POST /api/types/:id/rules rejects an invalid definition with 400", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Customer email", description: "d" });

  const response = await fetch(
    new Request(`http://localhost/api/types/${type.id}/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ definition: { steps: [{ id: "s1", type: "teleport" }] } }),
    }),
  );

  expect(response.status).toBe(400);
});

test("POST /api/tasks/:id/dedup confirms a duplicate, deletes it, and records the merge on the target", async () => {
  const { deps, fetch } = app([]);
  const target = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Original", body: "b" });
  const dup = insertTask(deps.db, { sourceId: "github", externalId: "t1", title: "Duplicate", body: "b" });
  updateTask(deps.db, dup.id, { state: "needs_dedup_confirmation", dedupCandidateId: target.id });

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/dedup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isDuplicate: true }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { merged: boolean; intoTaskId: string };
  expect(body.merged).toBe(true);
  expect(body.intoTaskId).toBe(target.id);
  expect(getTask(deps.db, dup.id)).toBeNull();
  expect(getTask(deps.db, target.id)?.context.mergedFrom).toBeDefined();
});

test("POST /api/tasks/:id/dedup on a task with no pending candidate is rejected", async () => {
  const { deps, fetch } = app([]);
  const task = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Solo", body: "b" });

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${task.id}/dedup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isDuplicate: true }),
    }),
  );

  expect(response.status).toBe(400);
});

test("POST /api/tasks/:id/dedup with isDuplicate false succeeds even with no pending candidate, so a dangling reference is never a dead end", async () => {
  const { deps, fetch } = app([
    JSON.stringify({ scores: [], proposal: { name: "Solo type", description: "d", rationale: "r" } }),
  ]);
  const task = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Solo", body: "b" });
  updateTask(deps.db, task.id, { state: "needs_dedup_confirmation", dedupCandidateId: null });

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${task.id}/dedup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isDuplicate: false }),
    }),
  );

  expect(response.status).toBe(200);
});

test("POST /api/tasks/:id/dedup on an unknown task 404s", async () => {
  const { fetch } = app([]);
  const response = await fetch(
    new Request("http://localhost/api/tasks/ghost/dedup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isDuplicate: true }),
    }),
  );
  expect(response.status).toBe(404);
});

test("POST /api/tasks/:id/dedup surfaces a 409, not a crash, when the candidate task is gone", async () => {
  const { deps, fetch } = app([]);
  const candidate = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Original", body: "b" });
  const dup = insertTask(deps.db, { sourceId: "github", externalId: "t1", title: "Duplicate", body: "b" });
  updateTask(deps.db, dup.id, { state: "needs_dedup_confirmation", dedupCandidateId: candidate.id });
  deleteTask(deps.db, candidate.id);

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/dedup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ isDuplicate: true }),
    }),
  );

  expect(response.status).toBe(409);
});

test("POST /api/tasks/:id/mark-duplicate merges into a chosen target of any state", async () => {
  const { deps, fetch } = app([]);
  const target = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Original", body: "b" });
  updateTask(deps.db, target.id, { state: "done" });
  const dup = insertTask(deps.db, { sourceId: "github", externalId: "t1", title: "Duplicate", body: "b" });

  const response = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/mark-duplicate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ofTaskId: target.id }),
    }),
  );

  expect(response.status).toBe(200);
  expect(getTask(deps.db, dup.id)).toBeNull();
});

test("POST /api/tasks/:id/mark-duplicate rejects an unknown target, self-reference, and a processing duplicate", async () => {
  const { deps, fetch } = app([]);
  const target = insertTask(deps.db, { sourceId: "outlook", externalId: "t0", title: "Original", body: "b" });
  const dup = insertTask(deps.db, { sourceId: "github", externalId: "t1", title: "Duplicate", body: "b" });

  const unknownTarget = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/mark-duplicate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ofTaskId: "ghost" }),
    }),
  );
  expect(unknownTarget.status).toBe(404);

  const selfMerge = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/mark-duplicate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ofTaskId: dup.id }),
    }),
  );
  expect(selfMerge.status).toBe(400);

  updateTask(deps.db, dup.id, { state: "processing" });
  const whileProcessing = await fetch(
    new Request(`http://localhost/api/tasks/${dup.id}/mark-duplicate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ofTaskId: target.id }),
    }),
  );
  expect(whileProcessing.status).toBe(409);
});

test("GET /api/rules/:id/hints lists hints and 404s for an unknown rule", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  const rule = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        { id: "s1", type: "ai", prompt: "x", output: "y" },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });
  insertHint(deps.db, { ruleId: rule.id, stepId: "s1", text: "Be polite" });

  const ok = (await (
    await fetch(new Request(`http://localhost/api/rules/${rule.id}/hints`))
  ).json()) as { hints: { text: string }[] };
  expect(ok.hints.map((h) => h.text)).toEqual(["Be polite"]);

  expect(
    (await fetch(new Request("http://localhost/api/rules/ghost/hints"))).status,
  ).toBe(404);
});

test("POST /api/rules/:id/hints creates a hint and validates input", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  const rule = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        { id: "s1", type: "ai", prompt: "x", output: "y" },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });

  const created = (await (
    await fetch(
      new Request(`http://localhost/api/rules/${rule.id}/hints`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stepId: "s1", text: "Use formal tone" }),
      }),
    )
  ).json()) as { hint: { ruleId: string; stepId: string; text: string } };
  expect(created.hint).toMatchObject({ ruleId: rule.id, stepId: "s1", text: "Use formal tone" });

  const bad = await fetch(
    new Request(`http://localhost/api/rules/${rule.id}/hints`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stepId: "s1" }),
    }),
  );
  expect(bad.status).toBe(400);

  expect(
    (
      await fetch(
        new Request("http://localhost/api/rules/ghost/hints", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stepId: "s1", text: "x" }),
        }),
      )
    ).status,
  ).toBe(404);
});

test("POST /api/tasks/:id/hints attaches to the type's active rule", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  const rule = activateRule(
    deps.db,
    insertRule(deps.db, {
      typeId: type.id,
      definition: {
        steps: [
          { id: "s1", type: "ai", prompt: "x", output: "y" },
          { id: "s2", type: "assign", to: "human" },
        ],
      },
    }).id,
  );
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "e", title: "T", body: "b" }).id, {
    typeId: type.id,
  });

  const created = (await (
    await fetch(
      new Request(`http://localhost/api/tasks/${task.id}/hints`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stepId: "s1", text: "From task drawer" }),
      }),
    )
  ).json()) as { hint: { ruleId: string; text: string } };
  expect(created.hint.ruleId).toBe(rule.id);
  expect(listHintsForRule(deps.db, rule.id)).toHaveLength(1);

  const noRule = insertTask(deps.db, { sourceId: "s", externalId: "e2", title: "T2", body: "b" });
  expect(
    (
      await fetch(
        new Request(`http://localhost/api/tasks/${noRule.id}/hints`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stepId: "s1", text: "x" }),
        }),
      )
    ).status,
  ).toBe(400);
});

test("GET /api/tasks/:id/hints lists hints for a step on the active rule", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  const rule = activateRule(
    deps.db,
    insertRule(deps.db, {
      typeId: type.id,
      definition: {
        steps: [
          { id: "s1", type: "ai", prompt: "x", output: "y" },
          { id: "s2", type: "assign", to: "human" },
        ],
      },
    }).id,
  );
  insertHint(deps.db, { ruleId: rule.id, stepId: "s1", text: "Step one" });
  insertHint(deps.db, { ruleId: rule.id, stepId: "s2", text: "Other step" });
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "e", title: "T", body: "b" }).id, {
    typeId: type.id,
  });

  const ok = (await (
    await fetch(new Request(`http://localhost/api/tasks/${task.id}/hints?stepId=s1`))
  ).json()) as { hints: { text: string }[] };
  expect(ok.hints.map((h) => h.text)).toEqual(["Step one"]);
  expect(listHintsForStep(deps.db, rule.id, "s1")).toHaveLength(1);

  expect(
    (await fetch(new Request(`http://localhost/api/tasks/${task.id}/hints`))).status,
  ).toBe(400);
  expect((await fetch(new Request("http://localhost/api/tasks/ghost/hints?stepId=s1"))).status).toBe(404);
});

test("DELETE /api/hints/:id removes the hint and succeeds even when missing", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  const rule = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        { id: "s1", type: "ai", prompt: "x", output: "y" },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });
  const hint = insertHint(deps.db, { ruleId: rule.id, stepId: "s1", text: "gone soon" });

  const deleted = await fetch(new Request(`http://localhost/api/hints/${hint.id}`, { method: "DELETE" }));
  expect(deleted.status).toBe(204);
  expect(listHintsForRule(deps.db, rule.id)).toHaveLength(0);

  const again = await fetch(new Request("http://localhost/api/hints/ghost", { method: "DELETE" }));
  expect(again.status).toBe(204);
});

test("POST /api/tasks/:id/rerun-step reruns one step and surfaces errors as 409", async () => {
  const { deps, fetch } = app(["rerun output"]);
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  activateRule(
    deps.db,
    insertRule(deps.db, {
      typeId: type.id,
      definition: {
        steps: [
          { id: "s1", type: "ai", prompt: "x", output: "summary" },
          { id: "s2", type: "assign", to: "human" },
        ],
      },
    }).id,
  );
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "e", title: "T", body: "b" }).id, {
    typeId: type.id,
    state: "assigned_human",
    assignee: "human",
    context: {
      summary: "old",
      ruleLog: [{ stepId: "s1", type: "ai", output: "summary" }],
    },
  });

  const ok = (await (
    await fetch(
      new Request(`http://localhost/api/tasks/${task.id}/rerun-step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stepId: "s1" }),
      }),
    )
  ).json()) as { task: { context: { summary: string; ruleLog: unknown[] }; state: string; assignee: string } };
  expect(ok.task.context.summary).toBe("rerun output");
  expect(ok.task.state).toBe("assigned_human");
  expect(ok.task.assignee).toBe("human");
  expect(ok.task.context.ruleLog).toHaveLength(2);

  const missingStep = await fetch(
    new Request(`http://localhost/api/tasks/${task.id}/rerun-step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stepId: "ghost-step" }),
    }),
  );
  expect(missingStep.status).toBe(409);

  const done = updateTask(deps.db, task.id, { state: "done" });
  expect(
    (
      await fetch(
        new Request(`http://localhost/api/tasks/${done.id}/rerun-step`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stepId: "s1" }),
        }),
      )
    ).status,
  ).toBe(409);

  expect(
    (
      await fetch(
        new Request("http://localhost/api/tasks/nope/rerun-step", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stepId: "s1" }),
        }),
      )
    ).status,
  ).toBe(404);
});

test("GET /api/tasks/:id/dependents returns safe and unsafe step ids", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Email", description: "d" });
  activateRule(
    deps.db,
    insertRule(deps.db, {
      typeId: type.id,
      definition: {
        steps: [
          { id: "a", type: "ai", prompt: "extract", output: "fields" },
          { id: "b", type: "ai", prompt: "from {{context.fields}}", output: "query" },
          { id: "c", type: "assign", to: "human" },
        ],
      },
    }).id,
  );
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "e", title: "T", body: "b" }).id, {
    typeId: type.id,
    context: {
      fields: "x",
      ruleLog: [
        { stepId: "a", type: "ai", output: "fields" },
        { stepId: "b", type: "ai", output: "query" },
      ],
    },
  });

  const ok = (await (
    await fetch(new Request(`http://localhost/api/tasks/${task.id}/dependents?stepId=a`))
  ).json()) as { safe: string[]; unsafe: string[] };
  expect(ok).toEqual({ safe: ["b"], unsafe: [] });

  const noParam = await fetch(new Request(`http://localhost/api/tasks/${task.id}/dependents`));
  expect(noParam.status).toBe(400);

  expect(
    (await fetch(new Request("http://localhost/api/tasks/ghost/dependents?stepId=a"))).status,
  ).toBe(404);
});

test("PATCH /api/types/:id: a pure rename triggers no re-triage", async () => {
  const { deps, fetch } = app([]); // zero replies queued — any AI call would fail the test
  const type = insertTaskType(deps.db, { name: "Customer email", description: "An external question" });
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "e", title: "T", body: "b" }).id, {
    typeId: type.id,
    state: "assigned_human",
    assignee: "human",
  });

  const response = await fetch(
    new Request(`http://localhost/api/types/${type.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Customer emails" }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { type: { name: string } };
  expect(body.type.name).toBe("Customer emails");

  await Bun.sleep(10);
  expect(getTask(deps.db, task.id)?.state).toBe("assigned_human");
});

test("PATCH /api/types/:id: a description change re-triages open tasks in the background, skipping done ones", async () => {
  const db = openDb(":memory:");
  migrate(db);
  const type = insertTaskType(db, { name: "Customer email", description: "An external question" });
  const otherType = insertTaskType(db, { name: "Internal request", description: "Internal-only" });
  const openTask = updateTask(db, insertTask(db, { sourceId: "s", externalId: "open", title: "T1", body: "b" }).id, {
    typeId: type.id,
    state: "assigned_human",
    assignee: "human",
  });
  const doneTask = updateTask(db, insertTask(db, { sourceId: "s", externalId: "done", title: "T2", body: "b" }).id, {
    typeId: type.id,
    state: "done",
  });

  const provider: AiProvider = {
    id: "stub",
    async complete() {
      return {
        text: JSON.stringify({ scores: [{ typeId: otherType.id, confidence: 0.9 }], proposal: null }),
        toolCalls: [],
      };
    },
  };
  const deps: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async () => "" },
  };
  const server = createServer(deps);

  const response = await server.fetch(
    new Request(`http://localhost/api/types/${type.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description: "A question from a paying customer, not staff" }),
    }),
  );

  expect(response.status).toBe(200);
  await Bun.sleep(10);

  expect(getTask(db, openTask.id)?.typeId).toBe(otherType.id);
  expect(getTask(db, doneTask.id)?.typeId).toBe(type.id);
  expect(getTask(db, doneTask.id)?.state).toBe("done");
});

test("POST /api/tasks/:id/priority pins a priority by hand and 'auto' unpins it", async () => {
  const { deps, fetch } = app();
  const task = insertTask(deps.db, { sourceId: "s", externalId: "x", title: "t", body: "b" });
  const post = (priority: string) =>
    fetch(
      new Request(`http://localhost/api/tasks/${task.id}/priority`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ priority }),
      }),
    );

  const pinned = (await (await post("urgent")).json()) as { task: { priority: string; context: Record<string, unknown> } };
  expect(pinned.task.priority).toBe("urgent");
  expect(pinned.task.context.priorityOverride).toBe(true);

  const auto = (await (await post("auto")).json()) as { task: { priority: string; context: Record<string, unknown> } };
  expect(auto.task.priority).toBe("normal");
  expect(auto.task.context.priorityOverride).toBeUndefined();

  expect((await post("P1")).status).toBe(400);
});

test("PATCH /api/types/:id with a new defaultPriority re-prioritises that type's open tasks", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Legal letter", description: "d" });
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "x", title: "t", body: "b" }).id, {
    typeId: type.id,
    state: "assigned_human",
  });
  const patch = (body: unknown) =>
    fetch(
      new Request(`http://localhost/api/types/${type.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  const response = await patch({ defaultPriority: "high" });

  expect(response.status).toBe(200);
  expect(getTask(deps.db, task.id)?.priority).toBe("high");
  expect((await patch({ defaultPriority: "P1" })).status).toBe(400);
});

test("GET /api/audit returns a task's trail, newest first", async () => {
  const { deps, fetch } = app();
  const task = insertTask(deps.db, { sourceId: "s", externalId: "x", title: "t", body: "b" });
  updateTask(deps.db, task.id, { state: "assigned_human" });

  const response = await fetch(new Request(`http://localhost/api/audit?taskId=${task.id}`));
  const body = (await response.json()) as { entries: { kind: string }[] };

  expect(response.status).toBe(200);
  expect(body.entries.map((e) => e.kind)).toEqual(["state_changed", "ingested"]);
});

test("activating a rule records the write tools the human acknowledged", async () => {
  const writeTool: ToolSpec = { name: "files__write_file", description: "", inputSchema: {}, annotations: { readOnlyHint: false } };
  const { deps, fetch } = app([], [writeTool]);
  const type = insertTaskType(deps.db, { name: "Filer", description: "d" });
  const rule = insertRule(deps.db, {
    typeId: type.id,
    definition: {
      steps: [
        { id: "s1", type: "agent", prompt: "p", tools: ["files__write_file"], maxIterations: 6, output: "o" },
        { id: "s2", type: "assign", to: "human" },
      ],
    },
  });

  await fetch(
    new Request(`http://localhost/api/rules/${rule.id}/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgedWriteTools: ["files__write_file"] }),
    }),
  );

  const entry = listAudit(deps.db).find((e) => e.kind === "rule_activated");
  expect(entry?.data.acknowledgedWriteTools).toEqual(["files__write_file"]);
});

test("PATCH /api/types/:id records what changed on the type", async () => {
  const { deps, fetch } = app();
  const type = insertTaskType(deps.db, { name: "Legal letter", description: "d" });

  await fetch(
    new Request(`http://localhost/api/types/${type.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Legal notice", defaultPriority: "high" }),
    }),
  );

  const entry = listAudit(deps.db).find((e) => e.kind === "type_updated");
  expect(entry).toMatchObject({
    actor: "human",
    typeId: type.id,
    data: { changes: { name: { from: "Legal letter", to: "Legal notice" }, defaultPriority: { from: "normal", to: "high" } } },
  });
});

test("POST /api/tasks/:id/assignee sets and clears a person", async () => {
  const { deps, fetch } = app();
  const task = updateTask(deps.db, insertTask(deps.db, { sourceId: "s", externalId: "x", title: "t", body: "b" }).id, {
    state: "assigned_human",
    assignee: "human",
  });
  const person = createPerson(deps.db, { name: "Priya", orgId: null });
  const post = (personId: unknown) =>
    fetch(
      new Request(`http://localhost/api/tasks/${task.id}/assignee`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId }),
      }),
    );
  const set = (await (await post(person.id)).json()) as { task: { assigneePersonId: string | null } };
  expect(set.task.assigneePersonId).toBe(person.id);
  const cleared = (await (await post(null)).json()) as { task: { assigneePersonId: string | null } };
  expect(cleared.task.assigneePersonId).toBeNull();
  expect((await post(42)).status).toBe(400);
});

test("POST /api/tasks/:id/assignee 409s on a task that is not assigned_human and 404s on unknowns", async () => {
  const { deps, fetch } = app();
  const task = insertTask(deps.db, { sourceId: "s", externalId: "x", title: "t", body: "b" });
  const person = createPerson(deps.db, { name: "Priya", orgId: null });
  const post = (id: string, personId: string | null) =>
    fetch(
      new Request(`http://localhost/api/tasks/${id}/assignee`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId }),
      }),
    );
  expect((await post(task.id, person.id)).status).toBe(409);
  expect((await post("nope", person.id)).status).toBe(404);
  updateTask(deps.db, task.id, { state: "assigned_human", assignee: "human" });
  expect((await post(task.id, "ghost")).status).toBe(404);
});
