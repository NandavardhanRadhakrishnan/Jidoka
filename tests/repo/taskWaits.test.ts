import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import type { SuspendedRun } from "../../src/rule/executor";
import { insertWait, getWait, listDueWaits, claimWait, deleteWait, markWaitStopped, restartWait, findWaitByChild, listWaitsWithChildren } from "../../src/repo/taskWaits";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

function suspended(over: Partial<SuspendedRun> = {}): SuspendedRun {
  return {
    cursor: [{ index: 1, via: "case:yes" }, { index: 0 }],
    stepId: "w1",
    output: "waiting",
    who: "the customer",
    note: "chase on Friday",
    wakeAt: "2026-12-20T00:00:00.000Z",
    endsOn: ["reply", "human"],
    context: { a: { b: [1, 2] } },
    log: [],
    assignee: null,
    ...over,
  };
}

test("insertWait then getWait round-trips cursor and context", () => {
  const db = freshDb();
  const s = suspended();
  const w = insertWait(db, { taskId: "t1", ruleId: "r1", suspended: s, startedAt: "2026-12-15T00:00:00.000Z" });
  expect(w.who).toBe("the customer");
  expect(w.note).toBe("chase on Friday");
  expect(w.wakeAt).toBe(s.wakeAt);
  expect(w.endsOn).toEqual(["reply", "human"]);
  expect(w.startedAt).toBe("2026-12-15T00:00:00.000Z");
  expect(getWait(db, "t1")).toEqual(w);
  expect(getWait(db, "t1")?.suspended).toEqual(s);
  expect(getWait(db, "nope")).toBeNull();
});

test("a wait without a note reads back with note null", () => {
  const db = freshDb();
  const w = insertWait(db, { taskId: "t1", ruleId: "r1", suspended: suspended({ note: undefined }) });
  expect(w.note).toBeNull();
});

test("inserting twice for one task leaves one row", () => {
  const db = freshDb();
  insertWait(db, { taskId: "t1", ruleId: "r1", suspended: suspended() });
  insertWait(db, { taskId: "t1", ruleId: "r2", suspended: suspended({ who: "legal" }) });
  const count = db.query("SELECT COUNT(*) AS n FROM task_waits").get() as { n: number };
  expect(count.n).toBe(1);
  expect(getWait(db, "t1")?.ruleId).toBe("r2");
  expect(getWait(db, "t1")?.who).toBe("legal");
});

test("listDueWaits returns due rows oldest first and skips null wake_at", () => {
  const db = freshDb();
  insertWait(db, { taskId: "late", ruleId: "r", suspended: suspended({ wakeAt: "2026-12-18T00:00:00.000Z" }) });
  insertWait(db, { taskId: "early", ruleId: "r", suspended: suspended({ wakeAt: "2026-12-16T00:00:00.000Z" }) });
  insertWait(db, { taskId: "future", ruleId: "r", suspended: suspended({ wakeAt: "2027-01-01T00:00:00.000Z" }) });
  insertWait(db, { taskId: "open", ruleId: "r", suspended: suspended({ wakeAt: null }) });
  const due = listDueWaits(db, "2026-12-18T00:00:00.000Z");
  expect(due.map((w) => w.taskId)).toEqual(["early", "late"]);
});

test("claimWait returns the row once, then null", () => {
  const db = freshDb();
  insertWait(db, { taskId: "t1", ruleId: "r1", suspended: suspended() });
  expect(claimWait(db, "t1")?.taskId).toBe("t1");
  expect(claimWait(db, "t1")).toBeNull();
  expect(getWait(db, "t1")).toBeNull();
});

test("deleteWait returns true then false", () => {
  const db = freshDb();
  insertWait(db, { taskId: "t1", ruleId: "r1", suspended: suspended() });
  expect(deleteWait(db, "t1")).toBe(true);
  expect(deleteWait(db, "t1")).toBe(false);
});

test("child waits: round-trip, stop, find by child, restart", () => {
  const db = freshDb();
  const w = insertWait(db, { taskId: "t1", ruleId: "r1", suspended: suspended(), childTaskId: "c1", attempt: 2 });
  expect(w.childTaskId).toBe("c1");
  expect(w.attempt).toBe(2);
  expect(w.stoppedReason).toBeNull();
  const plain = insertWait(db, { taskId: "t2", ruleId: "r1", suspended: suspended() });
  expect(plain.childTaskId).toBeNull();
  expect(plain.attempt).toBe(1);

  markWaitStopped(db, "t1", "boom");
  expect(findWaitByChild(db, "c1")?.stoppedReason).toBe("boom");
  expect(findWaitByChild(db, "zzz")).toBeNull();
  expect(listWaitsWithChildren(db).map((x) => x.taskId)).toEqual(["t1"]);

  restartWait(db, "t1", "c2", 3);
  const r = getWait(db, "t1")!;
  expect(r.stoppedReason).toBeNull();
  expect(r.childTaskId).toBe("c2");
  expect(r.attempt).toBe(3);
});
