import { test, expect } from "bun:test";
import { startWaitTicker } from "../src/waitTicker";
import { openDb, migrate } from "../src/db";
import { insertTask, getTask, updateTask, deleteTask, listChildren } from "../src/repo/tasks";
import { insertTaskType } from "../src/repo/taskTypes";
import { insertRule, activateRule } from "../src/repo/rules";
import { getWait } from "../src/repo/taskWaits";
import { recordAudit } from "../src/repo/audit";
import { runRuleForTask, settleBackgroundDrains, wakeDueWaits, type AppDeps } from "../src/orchestrator";

async function dueWaitDeps() {
  const db = openDb(":memory:");
  migrate(db);
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  const deps: AppDeps = {
    db,
    provider: { id: "stub", async complete() { return { text: "x", toolCalls: [] }; } },
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async () => "ok" },
    now: () => now,
  };
  const type = insertTaskType(db, { name: "T", description: "d" });
  activateRule(
    db,
    insertRule(db, {
      typeId: type.id,
      definition: {
        steps: [
          { id: "w", type: "wait", output: "o", who: "customer", until: { after: "1d" }, endsOn: ["reply"] },
          { id: "a", type: "assign", to: "human" },
        ],
      } as never,
    }).id,
  );
  const task = updateTask(db, insertTask(db, { sourceId: "s", externalId: "e", title: "t", body: "b" }).id, { typeId: type.id });
  await runRuleForTask(deps, task);
  now += 2 * 86_400_000; // the wait is now due
  return { deps, db, taskId: task.id };
}

/** A parent whose rule spawns one child (assigned to a human), then assigns to a human. */
async function chainDeps() {
  const db = openDb(":memory:");
  migrate(db);
  const deps: AppDeps = {
    db,
    provider: { id: "stub", async complete() { return { text: "x", toolCalls: [] }; } },
    modelProvider: "anthropic",
    mcp: { listTools: () => [], callTool: async () => "ok" },
    now: () => Date.parse("2026-12-01T00:00:00.000Z"),
  };
  const leaf = insertTaskType(db, { name: "Order laptop", description: "d" });
  activateRule(db, insertRule(db, { typeId: leaf.id, definition: { steps: [{ id: "h", type: "assign", to: "human" }] } }).id);
  const top = insertTaskType(db, { name: "New hire", description: "d" });
  activateRule(
    db,
    insertRule(db, {
      typeId: top.id,
      definition: {
        steps: [
          { id: "s1", type: "spawn", output: "step1", taskType: leaf.id },
          { id: "end", type: "assign", to: "human" },
        ],
      },
    }).id,
  );
  const parent = updateTask(db, insertTask(db, { sourceId: "s", externalId: "p", title: "Onboard Dana", body: "b" }).id, {
    typeId: top.id,
  });
  await runRuleForTask(deps, parent);
  await settleBackgroundDrains();
  const child = listChildren(db, parent.id)[0]!;
  return { deps, db, parentId: parent.id, childId: child.id };
}

test("wakeDueWaits resumes a chain parent whose child finished while no hook ran", async () => {
  const { deps, db, parentId, childId } = await chainDeps();
  expect(getTask(db, parentId)!.state).toBe("waiting");
  // As if the app went down between the child closing and the hook running.
  updateTask(db, childId, {
    state: "done",
    context: { ...getTask(db, childId)!.context, completionNote: "ordered", urgency: { level: "high" } },
  });

  expect(await wakeDueWaits(deps)).toBe(1);
  await settleBackgroundDrains();

  const parent = getTask(db, parentId)!;
  expect(parent.state).toBe("assigned_human");
  expect(parent.context.chain).toEqual({ step1: { status: "done", note: "ordered", outputs: {}, drafts: [] } });
  expect(getWait(db, parentId)).toBeNull();
  // Nothing left to do on the next tick.
  expect(await wakeDueWaits(deps)).toBe(0);
});

test("wakeDueWaits leaves a chain parent alone while its child is still open", async () => {
  const { deps, db, parentId } = await chainDeps();
  expect(await wakeDueWaits(deps)).toBe(0);
  expect(getTask(db, parentId)!.state).toBe("waiting");
  expect(getWait(db, parentId)?.stoppedReason).toBeNull();
});

test("wakeDueWaits stops a chain whose child failed or vanished while no hook ran", async () => {
  const failed = await chainDeps();
  updateTask(failed.db, failed.childId, { state: "failed", context: { error: "no stock" } });
  expect(await wakeDueWaits(failed.deps)).toBe(0);
  expect(getTask(failed.db, failed.parentId)!.state).toBe("chain_stopped");
  expect(getTask(failed.db, failed.parentId)!.context.chainStop).toMatchObject({ reason: "no stock", stepId: "s1" });
  expect(getWait(failed.db, failed.parentId)?.stoppedReason).toBe("no stock");

  const gone = await chainDeps();
  deleteTask(gone.db, gone.childId);
  expect(await wakeDueWaits(gone.deps)).toBe(0);
  expect(getTask(gone.db, gone.parentId)!.state).toBe("chain_stopped");
  expect(getWait(gone.db, gone.parentId)?.stoppedReason).toBe("the step's task no longer exists");
});

test("wakeDueWaits treats a child merged away into a done task as done with that task's note", async () => {
  const { deps, db, parentId, childId } = await chainDeps();
  const target = updateTask(db, insertTask(db, { sourceId: "s", externalId: "t", title: "Laptop", body: "b" }).id, {
    state: "done",
    context: { completionNote: "already ordered" },
  });
  // The merge's audit trail survived; its hook did not run.
  recordAudit(db, { kind: "merged", actor: "human", taskId: childId, data: { intoTaskId: target.id } });
  deleteTask(db, childId);

  expect(await wakeDueWaits(deps)).toBe(1);
  await settleBackgroundDrains();
  expect(getTask(db, parentId)!.context.chain).toMatchObject({ step1: { status: "done", note: "already ordered" } });
});

test("startWaitTicker runs a tick immediately and the stop function clears the interval", async () => {
  const { deps, db, taskId } = await dueWaitDeps();
  expect(getTask(db, taskId)!.state).toBe("waiting");

  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  let tick: (() => void) | undefined;
  let cleared: unknown;
  const handle = { fake: true };
  globalThis.setInterval = ((fn: () => void) => {
    tick = fn;
    return handle;
  }) as never;
  globalThis.clearInterval = ((h: unknown) => {
    cleared = h;
  }) as never;
  try {
    const stop = startWaitTicker(deps, 5);
    expect(tick).toBeDefined();
    for (let i = 0; i < 200 && getTask(db, taskId)!.state !== "assigned_human"; i++) await new Promise((r) => setImmediate(r));
    expect(getTask(db, taskId)!.state).toBe("assigned_human");
    expect(cleared).toBeUndefined();
    stop();
    expect(cleared).toBe(handle);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("a tick is skipped while the previous one is still running, and a failing tick is logged, not thrown", async () => {
  const { deps } = await dueWaitDeps();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const wake = async () => {
    calls += 1;
    if (calls === 1) await gate;
    if (calls === 2) throw new Error("boom");
    return 0;
  };
  const realSet = globalThis.setInterval;
  let tick!: () => void;
  globalThis.setInterval = ((fn: () => void) => {
    tick = fn;
    return 0;
  }) as never;
  const realError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const stop = startWaitTicker(deps, 5, wake);
    expect(calls).toBe(1);
    tick(); // the first tick is still blocked: skipped
    tick();
    expect(calls).toBe(1);
    release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    tick(); // free again, and this one throws
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls).toBe(2);
    expect(logged).toHaveLength(1);
    tick();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls).toBe(3);
    stop();
  } finally {
    globalThis.setInterval = realSet;
    console.error = realError;
  }
});
