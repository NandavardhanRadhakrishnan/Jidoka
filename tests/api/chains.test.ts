import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import { insertTask, getTask, updateTask, listChildren } from "../../src/repo/tasks";
import { insertTaskType } from "../../src/repo/taskTypes";
import { insertRule, activateRule } from "../../src/repo/rules";
import type { RuleDefinition, RuleStep } from "../../src/domain/rule";
import type { AiProvider, ToolSpec } from "../../src/ai/provider";
import { listAudit } from "../../src/repo/audit";
import {
  runRuleForTask,
  settleBackgroundDrains,
  wakeDueWaits,
  type AppDeps,
} from "../../src/orchestrator";
import { createServer } from "../../src/api/server";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const sample = { sourceId: "manual", externalId: "p1", title: "Onboard Dana", body: "Dana starts Monday" };
const toHuman: RuleDefinition = { steps: [{ id: "h", type: "assign", to: "human" }] };

function spawn(id: string, output: string, taskType: string, over: Partial<Extract<RuleStep, { type: "spawn" }>> = {}): RuleStep {
  return { id, type: "spawn", output, taskType, ...over };
}

function harness(replies: string[] = [], tools: ToolSpec[] = []) {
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
    mcp: { listTools: () => tools, callTool: async () => "ok" },
    now: () => T0,
  };
  const server = createServer(deps);
  const req = async (path: string, method = "GET", body?: unknown) => {
    const res = await server.fetch(
      new Request(`http://localhost${path}`, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
      }),
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  const typeWithRule = (name: string, definition: RuleDefinition = toHuman) => {
    const type = insertTaskType(db, { name, description: `${name} tasks` });
    const rule = activateRule(db, insertRule(db, { typeId: type.id, definition }).id);
    return { type, rule };
  };
  return { db, deps, req, typeWithRule };
}

/** A parent of a type whose rule spawns the given types in order, then assigns to a human. */
async function runningChain(n = 3) {
  const h = harness();
  const types = Array.from({ length: n }, (_, i) => h.typeWithRule(`Step type ${i + 1}`).type);
  const def: RuleDefinition = {
    steps: [...types.map((t, i) => spawn(`s${i + 1}`, `step${i + 1}`, t.id)), { id: "end", type: "assign", to: "human" }],
  };
  const parentType = h.typeWithRule("Onboarding", def);
  const parent = updateTask(h.db, insertTask(h.db, sample).id, { typeId: parentType.type.id });
  await runRuleForTask(h.deps, parent);
  await settleBackgroundDrains();
  return { ...h, types, parent, parentType };
}

const onlyOpenChild = (db: ReturnType<typeof harness>["db"], parentId: string) => {
  const kids = listChildren(db, parentId);
  return kids[kids.length - 1]!;
};

async function stopped(n = 2) {
  const c = await runningChain(n);
  const child = onlyOpenChild(c.db, c.parent.id);
  updateTask(c.db, child.id, { state: "failed", context: { ...child.context, error: "out of stock" } });
  await wakeDueWaits(c.deps);
  await settleBackgroundDrains();
  expect(getTask(c.db, c.parent.id)!.state).toBe("chain_stopped");
  return { ...c, child };
}

// ---- GET chain ----

test("GET chain shows done, current, pending for a 3-step chain mid-run", async () => {
  const c = await runningChain(3);
  const first = onlyOpenChild(c.db, c.parent.id);
  const done = await c.req(`/api/tasks/${first.id}/complete`, "POST", { note: "ok" });
  expect(done.status).toBe(200);
  await settleBackgroundDrains();

  const { status, json } = await c.req(`/api/tasks/${c.parent.id}/chain`);
  expect(status).toBe(200);
  expect(json.kind).toBe("type");
  expect(json.stop).toBeNull();
  expect(json.steps.map((s: any) => s.status)).toEqual(["done", "current", "pending"]);
  expect(json.steps[0]).toMatchObject({ stepId: "s1", index: 1, taskType: c.types[0]!.id, taskTypeName: "Step type 1", attempts: 1 });
  expect(json.steps[0].childTaskId).toBe(first.id);
  expect(json.steps[1].childTaskId).toBeTruthy();
  expect(json.steps[2]).toMatchObject({ childTaskId: null, attempts: 0 });
  expect(json.children).toHaveLength(2);
});

test("GET chain shows stopped with a reason after a failed child", async () => {
  const c = await stopped(2);
  const { json } = await c.req(`/api/tasks/${c.parent.id}/chain`);
  expect(json.steps.map((s: any) => s.status)).toEqual(["stopped", "pending"]);
  expect(json.stop).toEqual({ stepId: "s1", reason: "out of stock" });
});

test("GET chain: 404 for unknown task, null kind for a task without a chain", async () => {
  const c = await runningChain(1);
  expect((await c.req("/api/tasks/nope/chain")).status).toBe(404);
  const plain = insertTask(c.db, { ...sample, externalId: "p2" });
  const { json } = await c.req(`/api/tasks/${plain.id}/chain`);
  expect(json).toMatchObject({ steps: [], stop: null, kind: null, children: [] });
});

// ---- retry / skip / abandon ----

test("retry makes a new attempt and parks the parent again", async () => {
  const c = await stopped(2);
  const { status, json } = await c.req(`/api/tasks/${c.parent.id}/chain/retry`, "POST");
  expect(status).toBe(200);
  expect(json.task.state).toBe("waiting");
  await settleBackgroundDrains();
  expect(listChildren(c.db, c.parent.id)).toHaveLength(2);
  const chain = (await c.req(`/api/tasks/${c.parent.id}/chain`)).json;
  expect(chain.steps[0]).toMatchObject({ status: "current", attempts: 2 });
});

test("retry, skip, abandon: 404 unknown task, 409 when nothing is stopped", async () => {
  const c = await runningChain(2);
  for (const action of ["retry", "skip", "abandon"]) {
    expect((await c.req(`/api/tasks/nope/chain/${action}`, "POST")).status).toBe(404);
    const res = await c.req(`/api/tasks/${c.parent.id}/chain/${action}`, "POST");
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("task has no stopped chain step");
  }
});

test("skip resumes the chain past the stopped step; the step reads skipped", async () => {
  const c = await stopped(2);
  const { status, json } = await c.req(`/api/tasks/${c.parent.id}/chain/skip`, "POST");
  expect(status).toBe(200);
  await settleBackgroundDrains();
  expect(json.task.id).toBe(c.parent.id);
  const chain = (await c.req(`/api/tasks/${c.parent.id}/chain`)).json;
  expect(chain.steps.map((s: any) => s.status)).toEqual(["skipped", "current"]);
});

test("skip answers 409 with warn when a later step needs the result, unless confirmed", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const b = h.typeWithRule("Create account").type;
  const def: RuleDefinition = {
    steps: [spawn("s1", "step1", a.id), spawn("s2", "step2", b.id, { brief: "Use {{chain.step1.note}}" }), { id: "end", type: "assign", to: "human" }],
  };
  const pt = h.typeWithRule("Onboarding", def);
  const parent = updateTask(h.db, insertTask(h.db, sample).id, { typeId: pt.type.id });
  await runRuleForTask(h.deps, parent);
  await settleBackgroundDrains();
  const child = onlyOpenChild(h.db, parent.id);
  updateTask(h.db, child.id, { state: "failed", context: { ...child.context, error: "x" } });
  await wakeDueWaits(h.deps);
  await settleBackgroundDrains();

  const warn = await h.req(`/api/tasks/${parent.id}/chain/skip`, "POST");
  expect(warn.status).toBe(409);
  expect(warn.json.warn).toBe(true);
  expect(getTask(h.db, parent.id)!.state).toBe("chain_stopped");

  const ok = await h.req(`/api/tasks/${parent.id}/chain/skip`, "POST", { confirm: true });
  expect(ok.status).toBe(200);
  await settleBackgroundDrains();
});

test("abandon dismisses the parent", async () => {
  const c = await stopped(2);
  const { status, json } = await c.req(`/api/tasks/${c.parent.id}/chain/abandon`, "POST");
  expect(status).toBe(200);
  expect(json.task.state).toBe("dismissed");
});

// ---- one-off, promote, compose, draft, start ----

function proposedTask(h: ReturnType<typeof harness>) {
  const proposed = insertTaskType(h.db, { name: "Proposed", description: "p", status: "proposed" } as any);
  return updateTask(h.db, insertTask(h.db, { ...sample, externalId: "q1" }).id, { typeId: proposed.id, state: "needs_onboarding" });
}

test("one-off saves and runs a chain; 404, 400 invalid, 409 while running", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const task = proposedTask(h);
  const def: RuleDefinition = { steps: [spawn("s1", "step1", a.id), { id: "end", type: "assign", to: "human" }] };

  expect((await h.req("/api/tasks/nope/chain/one-off", "POST", { definition: def })).status).toBe(404);
  expect((await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", {})).status).toBe(400);
  const bad = await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", {
    definition: { steps: [spawn("s1", "step1", "nope"), { id: "end", type: "assign", to: "human" }] },
  });
  expect(bad.status).toBe(400);
  expect(bad.json.error).toMatch(/unknown task type "nope"/);

  const ok = await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", { definition: def });
  expect(ok.status).toBe(200);
  await settleBackgroundDrains();
  expect(getTask(h.db, task.id)!.chainRuleId).not.toBeNull();
  const chain = (await h.req(`/api/tasks/${task.id}/chain`)).json;
  expect(chain.kind).toBe("one_off");
  expect(chain.steps[0].status).toBe("current");

  const again = await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", { definition: def });
  expect(again.status).toBe(409);
});

test("promote moves a one-off chain into a type; 400 on bad body, 409 without a one-off", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const task = proposedTask(h);
  const def: RuleDefinition = { steps: [spawn("s1", "step1", a.id), { id: "end", type: "assign", to: "human" }] };

  expect((await h.req("/api/tasks/nope/chain/promote", "POST", { name: "n", description: "d" })).status).toBe(404);
  expect((await h.req(`/api/tasks/${task.id}/chain/promote`, "POST", { name: "n", description: "d" })).status).toBe(409);

  await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", { definition: def });
  await settleBackgroundDrains();
  expect((await h.req(`/api/tasks/${task.id}/chain/promote`, "POST", {})).status).toBe(400);

  const ok = await h.req(`/api/tasks/${task.id}/chain/promote`, "POST", { name: "Onboarding", description: "d" });
  expect(ok.status).toBe(200);
  expect(ok.json.rule.typeId).toBeTruthy();
  expect(getTask(h.db, task.id)!.typeId).toBe(ok.json.rule.typeId);
});

test("compose returns a definition without saving; 404, 400", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const b = h.typeWithRule("Create account").type;
  const task = proposedTask(h);
  const { status, json } = await h.req(`/api/tasks/${task.id}/chain/compose`, "POST", {
    steps: [{ typeId: a.id, brief: "go" }, { typeId: b.id }],
    closing: "ai",
  });
  expect(status).toBe(200);
  expect(json.definition.steps.map((s: any) => s.type)).toEqual(["spawn", "spawn", "assign"]);
  expect(json.definition.steps[2].to).toBe("ai");
  expect(getTask(h.db, task.id)!.chainRuleId).toBeNull();

  expect((await h.req("/api/tasks/nope/chain/compose", "POST", { steps: [{ typeId: a.id }] })).status).toBe(404);
  expect((await h.req(`/api/tasks/${task.id}/chain/compose`, "POST", { steps: [] })).status).toBe(400);
  expect((await h.req(`/api/tasks/${task.id}/chain/compose`, "POST", { steps: [{ typeId: "nope" }] })).status).toBe(400);
});

test("POST /api/chains/draft returns a definition; 400 without input, 502 on builder failure", async () => {
  const replies: string[] = [];
  const h = harness(replies);
  const a = h.typeWithRule("Order laptop").type;
  replies.push(JSON.stringify({ steps: [spawn("c1", "laptop", a.id), { id: "end", type: "assign", to: "human" }] }));

  const ok = await h.req("/api/chains/draft", "POST", { title: "Onboard", description: "laptop" });
  expect(ok.status).toBe(200);
  expect(ok.json.definition.steps[0].type).toBe("spawn");

  const bad = await harness(["not json"]).req("/api/chains/draft", "POST", { title: "x", description: "y" });
  expect(bad.status).toBe(502);
  expect((await h.req("/api/chains/draft", "POST", { title: "x" })).status).toBe(400);
});

test("POST /api/chains starts a one-off chain or a type; 400 on invalid input", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const def: RuleDefinition = { steps: [spawn("s1", "step1", a.id), { id: "end", type: "assign", to: "human" }] };

  const one = await h.req("/api/chains", "POST", { title: "Dana", body: "b", definition: def, save: { kind: "one_off" } });
  expect(one.status).toBe(201);
  expect(one.json.task.chainRuleId).not.toBeNull();
  await settleBackgroundDrains();

  const asType = await h.req("/api/chains", "POST", {
    title: "Eli", body: "b", definition: def, save: { kind: "type", name: "Onboarding", description: "d" },
  });
  expect(asType.status).toBe(201);
  expect(asType.json.task.typeId).toBeTruthy();
  await settleBackgroundDrains();

  expect((await h.req("/api/chains", "POST", { title: "", body: "b", definition: def, save: { kind: "one_off" } })).status).toBe(400);
  expect((await h.req("/api/chains", "POST", { title: "t", body: "b", definition: def })).status).toBe(400);
  const bad = await h.req("/api/chains", "POST", {
    title: "t", body: "b", definition: { steps: [spawn("s1", "x", "nope"), { id: "end", type: "assign", to: "human" }] }, save: { kind: "one_off" },
  });
  expect(bad.status).toBe(400);
  expect(bad.json.error).toMatch(/unknown task type/);
});

// ---- complete, wait, rules ----

test("complete without a note on a chain child whose result is used answers 400 saying a later step uses it", async () => {
  const h = harness();
  const a = h.typeWithRule("Order laptop").type;
  const b = h.typeWithRule("Create account").type;
  const def: RuleDefinition = {
    steps: [spawn("s1", "step1", a.id), spawn("s2", "step2", b.id, { brief: "Use {{chain.step1.note}}" }), { id: "end", type: "assign", to: "human" }],
  };
  const pt = h.typeWithRule("Onboarding", def);
  const parent = updateTask(h.db, insertTask(h.db, sample).id, { typeId: pt.type.id });
  await runRuleForTask(h.deps, parent);
  await settleBackgroundDrains();
  const child = onlyOpenChild(h.db, parent.id);

  const res = await h.req(`/api/tasks/${child.id}/complete`, "POST", {});
  expect(res.status).toBe(400);
  expect(res.json.error).toBe("A later step will use this: write what you found");
  expect(getTask(h.db, child.id)!.state).not.toBe("done");
});

test("mark-duplicate on a waiting chain parent answers 409 and deletes nothing", async () => {
  const c = await runningChain(2);
  const other = insertTask(c.db, { ...sample, externalId: "other" });
  const res = await c.req(`/api/tasks/${c.parent.id}/mark-duplicate`, "POST", { ofTaskId: other.id });
  expect(res.status).toBe(409);
  expect(res.json.error).toMatch(/chain/);
  expect(getTask(c.db, c.parent.id)?.state).toBe("waiting");
  expect(listChildren(c.db, c.parent.id)).toHaveLength(1);
});

test("GET wait includes the chain from the parent's context", async () => {
  const c = await runningChain(2);
  const { json } = await c.req(`/api/tasks/${c.parent.id}/wait`);
  expect(json.chain).toMatchObject({ index: 1, total: 2, stepId: "s1" });
  const plain = insertTask(c.db, { ...sample, externalId: "p3" });
  expect((await c.req(`/api/tasks/${plain.id}/wait`)).json.chain).toBeNull();
});

test("POST /api/types/:id/rules and activate answer 400 for a chain cycle or invalid reference", async () => {
  const h = harness();
  const a = h.typeWithRule("Alpha");
  const beta = h.typeWithRule("Beta", { steps: [spawn("s1", "x", a.type.id), { id: "end", type: "assign", to: "human" }] });
  // Alpha spawning Beta, which spawns Alpha, would loop.
  const loop: RuleDefinition = { steps: [spawn("s1", "x", beta.type.id), { id: "end", type: "assign", to: "human" }] };
  const res = await h.req(`/api/types/${a.type.id}/rules`, "POST", { definition: loop });
  expect(res.status).toBe(400);
  expect(res.json.error).toContain("chain cycle");

  const nope = await h.req(`/api/types/${a.type.id}/rules`, "POST", { definition: { steps: [spawn("s1", "x", "nope"), { id: "end", type: "assign", to: "human" }] } });
  expect(nope.status).toBe(400);
});

// ---- write-tool acknowledgement ----

const writeTool: ToolSpec = { name: "files__write_file", description: "", inputSchema: {}, annotations: { readOnlyHint: false } };
const writeStep: RuleStep = { id: "w", type: "agent", prompt: "p", tools: ["files__write_file"], maxIterations: 6, output: "o" };

function gated() {
  const h = harness([], [writeTool]);
  const a = h.typeWithRule("Order laptop").type;
  const def: RuleDefinition = {
    steps: [spawn("s1", "step1", a.id), writeStep, { id: "end", type: "assign", to: "human" }],
  };
  const plain: RuleDefinition = { steps: [spawn("s1", "step1", a.id), { id: "end", type: "assign", to: "human" }] };
  return { ...h, a, def, plain };
}

type Case = { name: string; path: (h: ReturnType<typeof gated>) => string; body: (h: ReturnType<typeof gated>) => any; prep?: (h: ReturnType<typeof gated>) => Promise<void> | void };

const cases: Case[] = [
  {
    name: "chain/one-off",
    path: (h) => `/api/tasks/${(h as any).task.id}/chain/one-off`,
    body: (h) => ({ definition: h.def }),
    prep: (h) => { (h as any).task = proposedTask(h); },
  },
  {
    name: "POST /api/chains (one_off)",
    path: () => "/api/chains",
    body: (h) => ({ title: "t", body: "b", definition: h.def, save: { kind: "one_off" } }),
  },
  {
    name: "POST /api/chains (type)",
    path: () => "/api/chains",
    body: (h) => ({ title: "t", body: "b", definition: h.def, save: { kind: "type", name: "Onb", description: "d" } }),
  },
  {
    name: "chain/promote",
    path: (h) => `/api/tasks/${(h as any).task.id}/chain/promote`,
    body: () => ({ name: "Onb", description: "d" }),
    prep: async (h) => {
      // A one-off already saved without any write tool, then given one by editing its rule row.
      const task = proposedTask(h);
      (h as any).task = task;
      await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", { definition: h.plain });
      await settleBackgroundDrains();
      const rule = getTask(h.db, task.id)!.chainRuleId!;
      h.db.query("UPDATE rules SET definition = ? WHERE id = ?").run(JSON.stringify(h.def), rule);
    },
  },
];

for (const kase of cases) {
  test(`${kase.name} enforces the write-tool acknowledgement and records it`, async () => {
    const h = gated();
    await kase.prep?.(h);
    const send = (ack?: string[]) =>
      h.req(kase.path(h), "POST", { ...kase.body(h), ...(ack ? { acknowledgedWriteTools: ack } : {}) });

    const none = await send();
    expect(none.status).toBe(400);
    expect(none.json).toMatchObject({ required: ["files__write_file"], missing: ["files__write_file"] });

    const extra = await send(["files__write_file", "other__tool"]);
    expect(extra.status).toBe(400);
    expect(extra.json.extra).toEqual(["other__tool"]);
    expect(extra.json.missing).toBeUndefined();

    const ok = await send(["files__write_file"]);
    expect(ok.status).toBeLessThan(300);
    await settleBackgroundDrains();
    const audits = listAudit(h.db).filter((e) => e.kind === "rule_activated" || e.kind === "chain_started");
    expect(audits.some((e) => JSON.stringify(e.data.acknowledgedWriteTools) === '["files__write_file"]')).toBe(true);
  });
}

test("a spawn/assign-only definition needs no acknowledgement even when write tools exist", async () => {
  const h = gated();
  const task = proposedTask(h);
  const ok = await h.req(`/api/tasks/${task.id}/chain/one-off`, "POST", { definition: h.plain });
  expect(ok.status).toBe(200);
  const start = await h.req("/api/chains", "POST", { title: "t", body: "b", definition: h.plain, save: { kind: "one_off" } });
  expect(start.status).toBe(201);
  await settleBackgroundDrains();
});

// ---- POST chain/dismiss-proposal ----

test("dismiss-proposal removes context.chainProposal and keeps the rest of the context", async () => {
  const h = harness();
  const task = updateTask(h.db, insertTask(h.db, sample).id, {
    state: "needs_onboarding",
    context: { keep: "me", chainProposal: { steps: [{ typeId: "t1", reason: "because" }] } },
  });
  const { status, json } = await h.req(`/api/tasks/${task.id}/chain/dismiss-proposal`, "POST");
  expect(status).toBe(200);
  expect(json.task.context.chainProposal).toBeUndefined();
  const stored = getTask(h.db, task.id)!;
  expect(stored.context.chainProposal).toBeUndefined();
  expect(stored.context.keep).toBe("me");
  expect(stored.state).toBe("needs_onboarding");
});

test("dismiss-proposal: 404 for an unknown task, 409 when there is no proposal", async () => {
  const h = harness();
  expect((await h.req("/api/tasks/nope/chain/dismiss-proposal", "POST")).status).toBe(404);
  const task = insertTask(h.db, sample);
  expect((await h.req(`/api/tasks/${task.id}/chain/dismiss-proposal`, "POST")).status).toBe(409);
});
