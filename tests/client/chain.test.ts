import { test, expect, describe } from "bun:test";
import { chainStepView, noteRequiredFor, noteLabelFor, spawnableTypes, earlierSpawnOutputs, writeToolsFromError, readChainProposal, moveItem, composeInputFromSteps, hasSpawnStep, parentStoppedOnTask, isLiveChainParent, abandonConfirmText } from "../../src/client/chain";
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
    assigneePersonId: null,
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
    expect(noteLabelFor(child)).toBe("A later step will use this");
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

describe("parentStoppedOnTask", () => {
  const stop = { stepId: "s1", index: 2, total: 3, title: "Order laptop", reason: "out of stock" };
  const parent = task({ id: "p", state: "chain_stopped", assignee: null, context: { chainStop: stop } });
  const failed = task({ id: "c2", parentId: "p", state: "failed", chainStep: { ...step, attempt: 2 } });
  const older = task({ id: "c1", parentId: "p", state: "failed", chainStep: { ...step, attempt: 1 } });

  test("true for the failed child the stopped parent is stopped on (its latest attempt of that step)", () => {
    expect(parentStoppedOnTask(failed, [parent, older, failed])).toBe(true);
  });
  test("false for an earlier attempt of the step, another step, or a parent that is not stopped", () => {
    expect(parentStoppedOnTask(older, [parent, older, failed])).toBe(false);
    const other = { ...failed, chainStep: { ...step, stepId: "s2", attempt: 1 } };
    expect(parentStoppedOnTask(other, [parent, other])).toBe(false);
    const waiting = { ...parent, state: "waiting" as const, context: {} };
    expect(parentStoppedOnTask(failed, [waiting, failed])).toBe(false);
  });
  test("false when the parent is not on the board, or the task is outside a chain", () => {
    expect(parentStoppedOnTask(failed, [failed])).toBe(false);
    expect(parentStoppedOnTask(task({}), [parent])).toBe(false);
  });
});

describe("isLiveChainParent", () => {
  test("true for a chain parent waiting on a step, or stopped", () => {
    expect(isLiveChainParent(task({ state: "waiting", context: { wait: { chain: { index: 1, total: 2, childTaskId: "c" } } } }))).toBe(true);
    expect(isLiveChainParent(task({ state: "chain_stopped" }))).toBe(true);
  });
  test("false for an ordinary wait, or a task in any other state", () => {
    expect(isLiveChainParent(task({ state: "waiting", context: { wait: { who: "Dana", endsOn: ["reply"] } } }))).toBe(false);
    expect(isLiveChainParent(task({ state: "assigned_human" }))).toBe(false);
    expect(isLiveChainParent(task({ state: "done", context: { wait: { chain: { index: 1, total: 2, childTaskId: "c" } } } }))).toBe(false);
  });
});

describe("abandonConfirmText", () => {
  test("names the chain and says what abandoning does and does not do", () => {
    const text = abandonConfirmText("Onboard Dana");
    expect(text).toContain("Onboard Dana");
    expect(text).toMatch(/not yet started/i);
    expect(text).toMatch(/nothing is rolled back/i);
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

describe("onboarding chain proposal helpers", () => {
  test("readChainProposal returns the steps, or null for a missing or malformed proposal", () => {
    expect(readChainProposal({})).toBeNull();
    expect(readChainProposal({ chainProposal: { steps: [] } })).toBeNull();
    expect(readChainProposal({ chainProposal: { steps: [{ typeId: 1 }] } })).toBeNull();
    expect(readChainProposal({ chainProposal: { steps: [{ typeId: "a", reason: "r" }, { typeId: "b" }] } })).toEqual([
      { typeId: "a", reason: "r" },
      { typeId: "b", reason: "" },
    ]);
  });

  test("moveItem swaps with a neighbour and ignores moves off either end", () => {
    expect(moveItem(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });

  test("composeInputFromSteps keeps ticked steps in order and drops unticked ones", () => {
    const steps = [
      { key: "1", typeId: "a", ticked: true },
      { key: "2", typeId: "b", ticked: false },
      { key: "3", typeId: "c", ticked: true },
    ];
    expect(composeInputFromSteps(steps)).toEqual({ steps: [{ typeId: "a" }, { typeId: "c" }] });
    expect(composeInputFromSteps(steps.map((s) => ({ ...s, ticked: false })))).toBeNull();
  });

  test("hasSpawnStep finds a spawn at the top level or inside a branch", () => {
    const spawn = { id: "s", type: "spawn", output: "o", taskType: "t" } as RuleStep;
    const assign = { id: "a", type: "assign", to: "human" } as RuleStep;
    expect(hasSpawnStep({ steps: [assign] })).toBe(false);
    expect(hasSpawnStep({ steps: [assign, spawn] })).toBe(true);
    const branch = { id: "b", type: "branch", on: "x", cases: { y: [spawn] } } as unknown as RuleStep;
    expect(hasSpawnStep({ steps: [branch] })).toBe(true);
  });
});
