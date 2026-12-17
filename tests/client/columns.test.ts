import { test, expect, describe } from "bun:test";
import { STATE_LABEL, LANES, LANE_OF, filterByDateRange, groupByLane, daysUntil, deadlineUrgency, priorityBadge } from "../../src/client/columns";
import type { Task, TaskState } from "../../src/domain/task";

function task(id: string, state: TaskState, createdAt = "2026-01-01T00:00:00.000Z"): Task {
  return {
    id,
    sourceId: "outlook",
    externalId: id,
    url: null,
    title: id,
    body: "",
    metadata: {},
    typeId: null,
    typeCandidates: null,
    state,
    assignee: null,
    assigneePersonId: null,
    deadline: null,
    priority: "normal",
    dedupCandidateId: null,
    parentId: null,
    chainStep: null,
    chainRuleId: null,
    context: {},
    createdAt,
    updatedAt: createdAt,
  };
}

test("every task state maps to exactly one of the three lanes", () => {
  expect(LANES.map((l) => l.key)).toEqual(["needs", "running", "waiting", "settled"]);
  const states: TaskState[] = [
    "ingested",
    "needs_type_confirmation",
    "needs_onboarding",
    "needs_dedup_confirmation",
    "processing",
    "assigned_ai",
    "assigned_human",
    "waiting",
    "done",
    "failed",
    "dismissed",
    "chain_stopped",
  ];
  for (const state of states) {
    expect(["needs", "running", "waiting", "settled"]).toContain(LANE_OF[state]);
  }
});

test("needs_dedup_confirmation lands in the needs lane specifically", () => {
  expect(LANE_OF.needs_dedup_confirmation).toBe("needs");
});

test("groupByLane buckets tasks and leaves empty lanes present", () => {
  const grouped = groupByLane([task("a", "ingested"), task("b", "assigned_human"), task("c", "ingested")]);

  expect(grouped.running.map((t) => t.id)).toEqual(["a", "c"]);
  expect(grouped.needs.map((t) => t.id)).toEqual(["b"]);
  expect(grouped.settled).toEqual([]);
});

test("filterByDateRange with no bounds returns tasks unchanged", () => {
  const tasks = [task("a", "done", "2026-01-05T00:00:00.000Z")];
  expect(filterByDateRange(tasks, "", "")).toEqual(tasks);
});

test("filterByDateRange keeps only tasks created within an inclusive [from, to] window", () => {
  const tasks = [
    task("early", "done", "2026-01-01T12:00:00.000Z"),
    task("mid", "done", "2026-01-05T12:00:00.000Z"),
    task("late", "done", "2026-01-10T12:00:00.000Z"),
  ];

  expect(filterByDateRange(tasks, "2026-01-03", "2026-01-07").map((t) => t.id)).toEqual(["mid"]);
  expect(filterByDateRange(tasks, "2026-01-05", "2026-01-05").map((t) => t.id)).toEqual(["mid"]);
  expect(filterByDateRange(tasks, "2026-01-05", "").map((t) => t.id)).toEqual(["mid", "late"]);
  expect(filterByDateRange(tasks, "", "2026-01-05").map((t) => t.id)).toEqual(["early", "mid"]);
});

test("daysUntil counts whole days between today and a yyyy-mm-dd deadline", () => {
  const today = new Date();
  const iso = (offsetDays: number) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  };

  expect(daysUntil(iso(0))).toBe(0);
  expect(daysUntil(iso(3))).toBe(3);
  expect(daysUntil(iso(-2))).toBe(-2);
});

test("deadlineUrgency labels and tones an overdue, due-today, soon, and later deadline", () => {
  expect(deadlineUrgency(-2)).toEqual({ label: "2d overdue", cls: "deadline-overdue" });
  expect(deadlineUrgency(0)).toEqual({ label: "due today", cls: "deadline-today" });
  expect(deadlineUrgency(2)).toEqual({ label: "2d left", cls: "deadline-soon" });
  expect(deadlineUrgency(6)).toEqual({ label: "6d left", cls: "deadline-later" });
});

test("priorityBadge shows nothing for normal, the baseline every task starts at", () => {
  expect(priorityBadge("normal")).toBeNull();
});

test("priorityBadge labels and tones the non-baseline priorities", () => {
  expect(priorityBadge("urgent")).toEqual({ label: "urgent", cls: "priority-urgent" });
  expect(priorityBadge("high")).toEqual({ label: "high", cls: "priority-high" });
  expect(priorityBadge("low")).toEqual({ label: "low", cls: "priority-low" });
});

test("a dismissed task settles, labelled as not relevant", () => {
  expect(LANE_OF.dismissed).toBe("settled");
  expect(STATE_LABEL.dismissed).toBe("not relevant");
});

test("waiting has its own lane", () => {
  expect(LANE_OF.waiting).toBe("waiting");
  expect(groupByLane([task("w", "waiting")]).waiting).toHaveLength(1);
});

import { waitDueLabel } from "../../src/client/columns";

describe("waitDueLabel", () => {
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  test("no wake time waits for a person", () => {
    expect(waitDueLabel(null, now)).toEqual({ label: "until someone acts", overdue: false });
  });
  test("days ahead", () => {
    expect(waitDueLabel(at(3 * DAY), now)).toEqual({ label: "due in 3d", overdue: false });
  });
  test("a day and a bit rounds up to whole days", () => {
    expect(waitDueLabel(at(DAY + HOUR), now).label).toBe("due in 2d");
  });
  test("under a day rounds up to whole hours", () => {
    expect(waitDueLabel(at(90 * MIN), now).label).toBe("due in 2h");
    expect(waitDueLabel(at(23 * HOUR + 30 * MIN), now).label).toBe("due in 24h");
  });
  test("under an hour shows minutes, rounded up", () => {
    expect(waitDueLabel(at(20 * MIN + 1000), now).label).toBe("due in 21m");
  });
  test("overdue is flagged and floors to the largest whole unit", () => {
    expect(waitDueLabel(at(-5 * HOUR), now)).toEqual({ label: "overdue by 5h", overdue: true });
    expect(waitDueLabel(at(-5 * HOUR - 20 * MIN), now).label).toBe("overdue by 5h");
    expect(waitDueLabel(at(-2 * DAY), now).label).toBe("overdue by 2d");
    expect(waitDueLabel(at(-20 * MIN), now).label).toBe("overdue by 20m");
  });
  test("just past the wake time still reads as overdue", () => {
    expect(waitDueLabel(at(-1000), now)).toEqual({ label: "overdue by 1m", overdue: true });
  });
  test("an unparseable date is treated as no deadline", () => {
    expect(waitDueLabel("garbage", now)).toEqual({ label: "until someone acts", overdue: false });
  });
});

import { readContextWait } from "../../src/client/columns";

describe("readContextWait", () => {
  test("reads a well-formed wait", () => {
    expect(readContextWait({ wait: { who: "Acme", note: "n", wakeAt: "2026-01-01T00:00:00.000Z", endsOn: ["human", "x"] } })).toEqual({
      who: "Acme",
      note: "n",
      wakeAt: "2026-01-01T00:00:00.000Z",
      endsOn: ["human"],
    });
  });
  test("null for absent or malformed", () => {
    expect(readContextWait({})).toBeNull();
    expect(readContextWait({ wait: "x" })).toBeNull();
    expect(readContextWait({ wait: { who: 3 } })).toBeNull();
  });
});

import { showsHandoff } from "../../src/client/columns";

describe("showsHandoff", () => {
  const draft = [{ kind: "draft", label: "Reply", content: "hi" }];

  test("shows a non-empty handoff while the task waits on a person or is waiting", () => {
    expect(showsHandoff("assigned_human", draft)).toBe(true);
    expect(showsHandoff("waiting", draft)).toBe(true);
  });

  test("hides an empty or missing handoff", () => {
    expect(showsHandoff("waiting", [])).toBe(false);
    expect(showsHandoff("waiting", null)).toBe(false);
    expect(showsHandoff("assigned_human", null)).toBe(false);
  });

  test("hides the handoff in every other state", () => {
    for (const state of ["processing", "assigned_ai", "done", "failed", "ingested"] as TaskState[]) {
      expect(showsHandoff(state, draft)).toBe(false);
    }
  });
});

import { readChainProgress, readChainStop, chainTag } from "../../src/client/columns";

describe("chain helpers", () => {
  test("chain_stopped is a needs-you state with its own label", () => {
    expect(LANE_OF.chain_stopped).toBe("needs");
    expect(STATE_LABEL.chain_stopped).toBe("chain stopped");
  });

  test("readChainProgress reads context.wait.chain, null when absent or malformed", () => {
    const wait = { who: "x", chain: { index: 2, total: 3, childTaskId: "c1", stepId: "s2" } };
    expect(readChainProgress({ wait })).toEqual({ index: 2, total: 3, childTaskId: "c1" });
    expect(readChainProgress({})).toBeNull();
    expect(readChainProgress({ wait: { who: "x" } })).toBeNull();
    expect(readChainProgress({ wait: { chain: { index: "2", total: 3, childTaskId: "c" } } })).toBeNull();
    expect(readChainProgress({ wait: { chain: { index: 2, total: 3 } } })).toBeNull();
  });

  test("readChainStop reads context.chainStop, null when malformed", () => {
    const chainStop = { stepId: "s2", index: 2, total: 3, title: "Draft", reason: "boom" };
    expect(readChainStop({ chainStop })).toEqual(chainStop);
    expect(readChainStop({})).toBeNull();
    expect(readChainStop({ chainStop: { ...chainStop, index: "2" } })).toBeNull();
    expect(readChainStop({ chainStop: "x" })).toBeNull();
  });

  test("chainTag labels a child with its parent, null when the parent is missing", () => {
    const parent = { ...task("p", "waiting"), title: "Onboard Acme" };
    const child = { ...task("c", "processing"), parentId: "p", chainStep: { stepId: "s", index: 2, total: 3, attempt: 1, needsResult: false } };
    expect(chainTag(child, [parent, child])).toEqual({ label: "part of Onboard Acme · step 2 of 3", parentId: "p" });
    expect(chainTag(child, [child])).toBeNull();
    expect(chainTag(parent, [parent, child])).toBeNull();
  });
});
