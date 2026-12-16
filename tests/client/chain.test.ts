import { test, expect, describe } from "bun:test";
import { chainStepView, noteRequiredFor, noteLabelFor, spawnableTypes, earlierSpawnOutputs, writeToolsFromError } from "../../src/client/chain";
import { ApiError } from "../../src/client/api";
import type { Task } from "../../src/domain/task";
import type { RuleStep } from "../../src/domain/rule";

function task(over: Partial<Task>): Task {
  return {
    id: "t",
    sourceId: "manual",
    externalId: "t",
    url: null,
    title: "t",
    body: "",
    metadata: {},
    typeId: null,
    typeCandidates: null,
    state: "assigned_human",
    assignee: "human",
    deadline: null,
    priority: "normal",
    dedupCandidateId: null,
    context: {},
    parentId: null,
    chainStep: null,
    chainRuleId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

const step = { stepId: "s1", index: 2, total: 3, attempt: 1, needsResult: true };

describe("chainStepView", () => {
  test("labels every status with a distinct class", () => {
    const statuses = ["done", "current", "stopped", "pending", "skipped"] as const;
    const views = statuses.map((s) => chainStepView(s));
    expect(views.map((v) => v.label)).toEqual(["done", "current", "failed", "not started", "skipped"]);
    expect(new Set(views.map((v) => v.cls)).size).toBe(5);
  });
});

describe("noteRequiredFor", () => {
  const parent = task({ id: "p", state: "waiting", context: { wait: { chain: { index: 2, total: 3, childTaskId: "c" } } } });
  const child = task({ id: "c", parentId: "p", chainStep: step });

  test("required for a human child the waiting parent is on, when a later step needs the result", () => {
    expect(noteRequiredFor(child, parent)).toBe(true);
    expect(noteLabelFor(child)).toBe("Step 3 will use this");
  });
  test("not required when no later step needs it", () => {
    expect(noteRequiredFor({ ...child, chainStep: { ...step, needsResult: false } }, parent)).toBe(false);
  });
  test("not required for AI assignee, a missing parent, or a parent not waiting on this child", () => {
    expect(noteRequiredFor({ ...child, assignee: "ai" }, parent)).toBe(false);
    expect(noteRequiredFor(child, undefined)).toBe(false);
    expect(noteRequiredFor(child, { ...parent, state: "chain_stopped" })).toBe(false);
    expect(noteRequiredFor({ ...child, id: "other" }, parent)).toBe(false);
  });
  test("not required for a task outside a chain", () => {
    expect(noteRequiredFor(task({}), undefined)).toBe(false);
  });
});

describe("spawnableTypes", () => {
  test("keeps only types with an active rule", () => {
    const types = [
      { id: "a", activeRuleId: "r1" },
      { id: "b", activeRuleId: null },
    ];
    expect(spawnableTypes(types).map((t) => t.id)).toEqual(["a"]);
  });
});

describe("earlierSpawnOutputs", () => {
  const steps: RuleStep[] = [
    { id: "1", type: "spawn", output: "research", taskType: "a" },
    { id: "2", type: "ai", prompt: "", output: "x" },
    { id: "3", type: "spawn", output: "draft", taskType: "b" },
    { id: "4", type: "spawn", output: "send", taskType: "c" },
  ];
  test("lists non-empty outputs of spawn steps before the given one", () => {
    expect(earlierSpawnOutputs(steps, "4")).toEqual(["research", "draft"]);
    expect(earlierSpawnOutputs(steps, "1")).toEqual([]);
  });
});

describe("writeToolsFromError", () => {
  test("reads required from an ApiError body", () => {
    const err = new ApiError("nope", 400, { error: "nope", required: ["a__b"] });
    expect(writeToolsFromError(err)).toEqual(["a__b"]);
  });
  test("null for other errors", () => {
    expect(writeToolsFromError(new ApiError("x", 400))).toBeNull();
    expect(writeToolsFromError(new Error("x"))).toBeNull();
  });
});

import { waitEndsText } from "../../src/client/chain";

describe("waitEndsText", () => {
  test("ordinary wait lists its end conditions", () => {
    expect(waitEndsText(["a reply arrives", "you mark it done"], false)).toBe("Ends when a reply arrives, or when you mark it done.");
  });
  test("chain wait with no conditions ends with the current step", () => {
    expect(waitEndsText([], true)).toBe("Ends when the current step finishes.");
  });
  test("ordinary wait with none keeps the old shape", () => {
    expect(waitEndsText([], false)).toBe("Ends when .");
  });
});
