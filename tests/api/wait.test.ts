import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import { insertTask, getTask, updateTask } from "../../src/repo/tasks";
import { insertTaskType } from "../../src/repo/taskTypes";
import { insertRule, activateRule } from "../../src/repo/rules";
import { getWait } from "../../src/repo/taskWaits";
import type { RuleDefinition } from "../../src/domain/rule";
import type { AiProvider } from "../../src/ai/provider";
import { runRuleForTask, type AppDeps } from "../../src/orchestrator";
import { createServer } from "../../src/api/server";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");

function rule(endsOn: ("reply" | "human")[]): RuleDefinition {
  return {
    steps: [
      { id: "w", type: "wait", output: "outcome", who: "customer", until: { after: "3d" }, endsOn, note: "waiting for payment" },
      { id: "done", type: "assign", to: "human" },
    ],
  } as RuleDefinition;
}

async function setup(endsOn: ("reply" | "human")[] = ["reply", "human"]) {
  const db = openDb(":memory:");
  migrate(db);
  const provider: AiProvider = { id: "stub", async complete() { return { text: "x", toolCalls: [] }; } };
  const deps: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async () => "ok" },
    now: () => T0,
  };
  const type = insertTaskType(db, { name: "Overdue invoice", description: "d" });
  activateRule(db, insertRule(db, { typeId: type.id, definition: rule(endsOn) }).id);
  const task = updateTask(db, insertTask(db, { sourceId: "o", externalId: "m1", title: "t", body: "b" }).id, { typeId: type.id });
  await runRuleForTask(deps, task);
  const server = createServer(deps);
  const req = (path: string, method = "GET") => server.fetch(new Request(`http://localhost${path}`, { method }));
  return { db, task, req };
}

test("resume ends the wait, moves the task out of waiting and returns it", async () => {
  const { db, task, req } = await setup();
  expect(getTask(db, task.id)!.state).toBe("waiting");

  const res = await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { task: { state: string } };
  expect(body.task.state).toBe("assigned_human");
  expect(getTask(db, task.id)!.state).toBe("assigned_human");
  expect(getWait(db, task.id)).toBeNull();
});

test("resume answers 404 for an unknown task", async () => {
  const { req } = await setup();
  const res = await req("/api/tasks/nope/wait/resume", "POST");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "unknown task" });
});

test("resume answers 409 when the task is not waiting", async () => {
  const { req, task } = await setup();
  await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  const res = await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "task is not waiting" });
});

test("resume answers 409 when the wait cannot end by a person", async () => {
  const { req, task, db } = await setup(["reply"]);
  const res = await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "this wait can only end by reply or time" });
  expect(getTask(db, task.id)!.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();
});

test("resume answers 409 with a clear message while a draft is being sent, and works after", async () => {
  const { req, task, db } = await setup();
  const draft = (status: string) => [
    {
      kind: "draft",
      label: "Reply",
      content: "hi",
      send: { server: "mail", tool: "reply", input: { body: "hi" }, bodyField: "body", ruleId: null, status },
    },
  ];
  const waiting = getTask(db, task.id)!;
  updateTask(db, task.id, { context: { ...waiting.context, handoff: draft("sending") } });

  const res = await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "a draft is being sent; try again when it finishes" });
  expect(getTask(db, task.id)!.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();

  updateTask(db, task.id, { context: { ...getTask(db, task.id)!.context, handoff: draft("sent") } });
  const ok = await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  expect(ok.status).toBe(200);
  expect(getTask(db, task.id)!.state).toBe("assigned_human");
});

test("GET wait returns the wait fields, then null after resume", async () => {
  const { req, task } = await setup();
  const res = await req(`/api/tasks/${task.id}/wait`);
  expect(res.status).toBe(200);
  const { wait } = (await res.json()) as { wait: Record<string, unknown> };
  expect(Object.keys(wait).sort()).toEqual(["endsOn", "note", "startedAt", "wakeAt", "who"]);
  expect(wait.who).toBe("customer");
  expect(wait.note).toBe("waiting for payment");
  expect(wait.endsOn).toEqual(["reply", "human"]);
  expect(wait.wakeAt).toBe(new Date(T0 + 3 * 86_400_000).toISOString());

  await req(`/api/tasks/${task.id}/wait/resume`, "POST");
  const after = await req(`/api/tasks/${task.id}/wait`);
  expect(await after.json()).toEqual({ wait: null, chain: null });
});

test("GET wait answers 404 for an unknown task", async () => {
  const { req } = await setup();
  expect((await req("/api/tasks/nope/wait")).status).toBe(404);
});
