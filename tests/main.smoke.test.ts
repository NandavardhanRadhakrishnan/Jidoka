import { test, expect } from "bun:test";
import { createApp, createRoutes } from "../src/main";
import { startWaitTicker } from "../src/waitTicker";
import { openDb, migrate } from "../src/db";
import { insertTask, getTask, updateTask } from "../src/repo/tasks";
import { insertTaskType } from "../src/repo/taskTypes";
import { insertRule, activateRule } from "../src/repo/rules";
import { runRuleForTask, type AppDeps } from "../src/orchestrator";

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
