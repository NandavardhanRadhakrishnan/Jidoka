# Waiting State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A rule can pause at a `wait` step and resume after it when a timer runs out, a relevant reply arrives, or a person clicks "Done waiting"; waiting tasks show on the board.

**Architecture:** The executor's `runSteps` stops at a `wait` and returns a `SuspendedRun` (cursor, context, log, wake time). The orchestrator persists it in a new `task_waits` table and moves the task to a new `waiting` state. A resume walks the cursor back down through `branch` cases and `call_rule` bodies and continues after the wait, writing the outcome to `context[step.output]`. Ending a wait is an atomic claim (delete the row, resume only if a row was deleted). A 60-second tick in `main.ts` wakes due waits.

**Tech Stack:** Bun, `bun:sqlite`, Hono, Zod, React, `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-15-waiting-state-design.md`. One deviation, decided while planning: the board is three **lanes** (`LaneKey` in `src/client/columns.ts`), not columns, so "Waiting column" becomes a fourth lane, "Waiting", between "Running itself" and "Settled". Update the spec's Board section in Task 7.

## Global Constraints

- `src/orchestrator.ts` is the only module that changes a task's state; the executor never writes task state.
- All SQL in `src/repo/`; tables only in `src/db/migrations.ts` (append to `MIGRATIONS`, never edit earlier entries).
- Durations are `<n>m|h|d` plain elapsed time; `deadlineOffset` is `+<n>m|h|d` or `-<n>m|h|d` from `task.deadline` read as `T00:00:00Z`.
- A `wait` needs `until` or `endsOn` containing `"human"`; outcomes are exactly `"replied" | "done" | "timed_out"`.
- A task with no deadline reaching `deadlineOffset` fails the task with a clear message.
- Tick interval 60 000 ms, once at startup too. Waiting tasks are skipped by re-triage.
- Tests use stub providers and an injected clock (`now: () => number`); nothing sleeps or touches a network. `bun run typecheck` must stay clean.
- Check `src/client/modernist.css` before adding any CSS; reuse existing classes.

## Review Focus

- A timer tick and a human click racing on one wait: exactly one resumes (Task 3 claim test, Task 4 race test).
- App restarted while a wait came due: wakes on the first tick (Task 4).
- A rule edited or re-activated while a task waits: the task resumes on the version it paused on (Task 4).
- A source change on a wait that does not list `reply`, or judged irrelevant: task stays waiting (Task 4).
- A person completes or merges a waiting task: the wait row is deleted and never fires later (Task 4).

## File Structure

- Create `src/rule/duration.ts`: `parseDuration`, `parseOffset`, `computeWakeAt`.
- Create `src/repo/taskWaits.ts`: `task_waits` CRUD and the atomic claim.
- Modify `src/domain/rule.ts` (WaitStep), `src/domain/task.ts` (`waiting`), `src/domain/audit.ts` (kinds), `src/db/migrations.ts`.
- Modify `src/rule/executor.ts`: suspend and resume.
- Modify `src/orchestrator.ts`: persist, resume, wake, cancel, reply path.
- Modify `src/api/server.ts` (resume route), `src/api/handoff.ts` (allow `waiting`), `src/main.ts` (tick), `src/rule/builder.ts`.
- Modify client: `src/client/columns.ts`, `Board.tsx`, `App.tsx`, `TaskDetail.tsx`, `StepList.tsx`, `RuleFlow.tsx`, `api.ts`.
- Tests: `tests/rule/duration.test.ts`, `tests/rule/wait.test.ts`, `tests/repo/taskWaits.test.ts`, `tests/orchestrator.wait.test.ts`, `tests/api/wait.test.ts`; extend `tests/domain/rule.test.ts`, `tests/rule/builder.test.ts`, `tests/client/columns.test.ts`, `tests/api/handoff.test.ts`, `tests/db/migrations.test.ts`.

---

### Task 1: Domain types, duration helpers, audit kinds

**Files:**
- Create: `src/rule/duration.ts`
- Modify: `src/domain/rule.ts`, `src/domain/task.ts`, `src/domain/audit.ts`, `src/client/columns.ts`
- Test: `tests/rule/duration.test.ts`, `tests/domain/rule.test.ts`, `tests/client/columns.test.ts`

**Interfaces:**
- Produces:
  - `WaitOutcome = "replied" | "done" | "timed_out"` and `WaitEnd = "reply" | "human"` (exported from `src/domain/rule.ts`).
  - `RuleStep` gains `{ id; type: "wait"; output: string; who: string; until?: { after: string } | { deadlineOffset: string }; endsOn: WaitEnd[]; note?: string }`.
  - `TaskState` gains `"waiting"`; `AuditKind` gains `"wait_started" | "wait_resumed" | "wait_cancelled"`.
  - `parseDuration(text: string): number | null` (ms), `parseOffset(text: string): number | null` (signed ms), `computeWakeAt(until: WaitUntil | undefined, nowMs: number, deadline: string | null): string | null` (ISO; throws `Error("wait step needs a task deadline for deadlineOffset")` when the offset has no deadline, and `Error("invalid duration ...")` on bad text).

- [ ] **Step 1: Write failing tests.** `tests/rule/duration.test.ts`: `parseDuration("3d") === 259_200_000`, `"90m" === 5_400_000`, `"2h" === 7_200_000`, `"3w"`, `"d"`, `""`, `"-1d"` are null; `parseOffset("+31d") === 31*86_400_000`, `"-2h"` is `-7_200_000`, `"31d"` is null; `computeWakeAt({ after: "3d" }, 0, null)` is `"1970-01-04T00:00:00.000Z"`; `computeWakeAt({ deadlineOffset: "+31d" }, 0, "2026-01-01")` is `"2026-02-01T00:00:00.000Z"`; the same with deadline null throws the deadline message; `computeWakeAt(undefined, 0, null)` is null. `tests/domain/rule.test.ts`: a rule with a `wait` step parses and `endsOn` defaults to `[]`; an `until` that is neither shape is rejected; a wait nested in a branch case parses. `tests/client/columns.test.ts`: `LANE_OF.waiting === "waiting"` and `groupByLane` returns a `waiting` bucket.
- [ ] **Step 2: Run** `bun test tests/rule/duration.test.ts tests/domain/rule.test.ts tests/client/columns.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `WaitStep` in `src/domain/rule.ts` (add to `RuleStep` union and to `RuleStepSchema`'s discriminated union; `until` is a Zod union of `{ after: z.string() }` and `{ deadlineOffset: z.string() }`, `endsOn: z.array(z.enum(["reply","human"])).default([])`); `src/rule/duration.ts` per the signatures above; the new `TaskState` and `AuditKind` members; in `src/client/columns.ts` add `"waiting"` to `LaneKey`, a `LANES` entry `{ key: "waiting", label: "Waiting", sub: "on someone else or a date" }` between `running` and `settled`, `LANE_OF.waiting = "waiting"`, `STATE_LABEL.waiting = "waiting"`, and `groupByLane` initial object gains `waiting: []`.
- [ ] **Step 4: Run** the three test files plus `bun run typecheck`. Expected: PASS for tests; typecheck lists exhaustive-switch/Record gaps elsewhere (`RuleFlow.tsx`, `StepList.tsx`, `Board.tsx` tone). Stub these minimally so typecheck is clean (real UI is Task 7): a `wait` case that renders its `id` in `RuleFlow.tsx`/`StepList.tsx`, and `waiting` mapped to the `running` tone in `Board.tsx`'s `laneTone` call.
- [ ] **Step 5: Commit** `feat(rule): wait step schema, duration helpers, waiting state`.

### Task 2: Executor suspend and resume

**Files:**
- Modify: `src/rule/executor.ts`
- Test: `tests/rule/wait.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `computeWakeAt`.
- Produces (exported from `src/rule/executor.ts`):
  - `CursorFrame = { index: number; via?: string }` where `via` is `"case:<key>"`, `"default"` or `"call:<typeId>@<version>"`; the last frame has no `via` and points at the wait step.
  - `SuspendedRun = { cursor: CursorFrame[]; stepId: string; output: string; who: string; note?: string; wakeAt: string | null; endsOn: WaitEnd[]; context: Record<string, unknown>; log: StepLogEntry[]; assignee: Assignee | null; handoff?: ResolvedHandoffTarget[]; agentTask?: ResolvedAgentTask }`.
  - `RunResult.suspended?: SuspendedRun` (when set, `assignee`/`handoff`/`agentTask` mirror the suspension and the run is not finished).
  - `ExecutorDeps.now?: () => number` (default `Date.now`).
  - `resumeRule(deps: ExecutorDeps, definition: RuleDefinition, task: Task, suspended: SuspendedRun, outcome: WaitOutcome): Promise<RunResult>`.

- [ ] **Step 1: Write failing tests** in `tests/rule/wait.test.ts` using stub deps (stub provider returning fixed text, `callTool` recording calls, `loadRule` for `call_rule`, `now: () => 0`):
  1. A top-level wait: `runRule` over `[mcp_tool a, wait w, mcp_tool b, assign]` returns `suspended` with cursor `[{index:1}]`, only `a` called, `wakeAt` equal to `computeWakeAt` of the step's `until`.
  2. `resumeRule(..., "timed_out")` calls `b` only (not `a`), sets `context[w.output] === "timed_out"`, returns `assignee: "human"` and no `suspended`.
  3. A wait inside a `branch` case: cursor is `[{index:i, via:"case:<key>"},{index:j}]`; resume continues the rest of that case then the steps after the branch.
  4. A wait inside a called rule: cursor has a `via:"call:<typeId>@<version>"` frame; resume finishes the called rule's remaining steps, then the caller's.
  5. Two waits in a row: resuming past the first returns a new `suspended` at the second.
  6. A branch on the wait's output after resume picks the right case (`replied` vs `timed_out`).
  7. `deadlineOffset` with `task.deadline === null` rejects with the deadline message; a wait with no `until` and no `"human"` rejects with `wait step ${id} can never end`.
  8. Loop detection still works after resume: a called rule that calls itself throws the `rule loop detected` error.
- [ ] **Step 2: Run** `bun test tests/rule/wait.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Give `RunState` an optional `suspended`. In `runSteps`, add a `startAt`/`resume` parameter: `{ cursor: CursorFrame[]; outcome: WaitOutcome } | undefined`. At a `wait` step: if not resuming, compute `wakeAt`, set `state.suspended` (cursor built by each recursion level prepending its own frame), and return immediately; every nested `runSteps` call site (`branch`, `call_rule`) must check `state.suspended` after the call and return without continuing. When resuming, the first frame's `index` is where the loop starts; a frame with `via` descends into that branch case or called rule (loading it with `deps.loadRule`) passing the remaining cursor; the final frame writes `context[output] = outcome`, logs the step, and continues at `index + 1`. `resumeRule` seeds `RunState` from the suspension (context, log, assignee, handoff, agentTask) and rebuilds `stack` from the `call:` frames plus `deps.self`. Validate unbounded waits at the point the wait step runs.
- [ ] **Step 4: Run** `bun test tests/rule/` and `bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(rule): executor suspends at wait and resumes from a cursor`.

### Task 3: task_waits table and repo

**Files:**
- Modify: `src/db/migrations.ts`
- Create: `src/repo/taskWaits.ts`
- Test: `tests/repo/taskWaits.test.ts`, `tests/db/migrations.test.ts`

**Interfaces:**
- Consumes: `SuspendedRun` from Task 2.
- Produces (`src/repo/taskWaits.ts`):
  - `interface TaskWait { taskId: string; ruleId: string; suspended: SuspendedRun; who: string; note: string | null; wakeAt: string | null; endsOn: WaitEnd[]; startedAt: string }`
  - `insertWait(db, input: { taskId: string; ruleId: string; suspended: SuspendedRun; startedAt?: string }): TaskWait` (replaces any existing row for the task; `who`, `note`, `wakeAt`, `endsOn` are copied from `suspended`)
  - `getWait(db, taskId): TaskWait | null`
  - `listDueWaits(db, nowIso: string): TaskWait[]` (`wake_at IS NOT NULL AND wake_at <= nowIso`, oldest first)
  - `claimWait(db, taskId): TaskWait | null` (reads and deletes in one transaction; null if no row)
  - `deleteWait(db, taskId): boolean`

- [ ] **Step 1: Write failing tests:** insert then get round-trips (including nested cursor and context); inserting twice for one task leaves one row; `listDueWaits` returns only rows due at the given time and excludes `wake_at` null; `claimWait` returns the row once and null the second time; `deleteWait` returns true then false; migration test: table exists after `migrate`.
- [ ] **Step 2: Run** `bun test tests/repo/taskWaits.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Append `CREATE TABLE IF NOT EXISTS task_waits (task_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, suspended TEXT NOT NULL, wake_at TEXT, started_at TEXT NOT NULL)` plus an index on `wake_at`. Store the full `SuspendedRun` as JSON and derive `who/note/endsOn` from it on read. `claimWait` uses `db.transaction`.
- [ ] **Step 4: Run** `bun test tests/repo/taskWaits.test.ts tests/db/migrations.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): task_waits table and repo`.

### Task 4: Orchestrator: persist, resume, wake, cancel, reply

**Files:**
- Modify: `src/orchestrator.ts`
- Test: `tests/orchestrator.wait.test.ts`

**Interfaces:**
- Consumes: Tasks 1-3.
- Produces (exported from `src/orchestrator.ts`):
  - `resumeWait(deps: AppDeps, taskId: string, outcome: WaitOutcome, actor: "timer" | "source" | "human"): Promise<Task | null>`: claims the wait; null if none or the task is gone; otherwise sets `processing`, loads the **pinned** rule (`getRule(db, wait.ruleId)`), calls `resumeRule`, and settles the result exactly like a fresh run; failures set `failed` with `context.error`.
  - `wakeDueWaits(deps: AppDeps, nowMs?: number): Promise<number>`: resumes every due wait with `timed_out` (actor `timer`), returns the count started; errors on one wait are logged and do not stop the others.
  - `AppDeps.now?: () => number`, passed to executor deps as `now`.

- [ ] **Step 1: Write failing tests** in `tests/orchestrator.wait.test.ts`, following the helpers in `tests/orchestrator.test.ts` (`freshDb`, `deps`, `insertTaskType`, `insertRule`, `activateRule`):
  1. Running a rule that hits a `wait` leaves the task in `waiting` with an `task_waits` row, the pre-wait step's context saved, and audit kinds `rule_ran` and `wait_started`.
  2. `wakeDueWaits` with a clock before `wakeAt` resumes nothing; at or after it, resumes once with `timed_out`, task ends `assigned_human`, row gone, audit `wait_resumed` with actor `system` and `data.outcome === "timed_out"`.
  3. Calling `wakeDueWaits` twice, and `resumeWait` (human) concurrently with it via `Promise.all`, resumes exactly once (assert the post-wait `mcp_tool` was called one time).
  4. A wait with `endsOn: ["human"]`: `resumeWait(..., "done", "human")` resumes with `done`.
  5. Pinned version: after suspension, insert and activate a new rule version for the type with a different post-wait step; resuming runs the **old** version's post-wait step.
  6. Reply: `onTaskChanged` on a waiting task whose wait lists `reply` and whose relevance stub says relevant resumes with `replied` (task body refreshed); irrelevant (`RELEVANT` stub replaced by `{"relevant":false}`) leaves state `waiting`, row kept, audit `reopen_skipped`. A wait without `reply` in `endsOn` stays waiting without calling the provider.
  7. `completeTask` on a waiting task deletes the wait and `wakeDueWaits` later does nothing; `mergeTasks(duplicate, into)` of a waiting duplicate does the same; both write `wait_cancelled`.
  8. `retriageOpenTasksForType` does not touch a waiting task (provider call count unchanged).
  9. A resume whose rule step throws sets the task `failed` with `context.error`, wait row already deleted.
  10. Restart: build a fresh `AppDeps` over the same db after suspension, then `wakeDueWaits` resumes it.
- [ ] **Step 2: Run** `bun test tests/orchestrator.wait.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Extract the post-run half of `runRuleForTask` (the `try` body after `runRule`, plus its `catch`) into a helper `settleRun(deps, task, running, active, run: () => Promise<RunResult>)` used by both fresh runs and `resumeWait`. When `result.suspended` is set, the helper saves `context` (with `ruleLog`, `handoff` if present, and `wait: { who, note, wakeAt, endsOn }` so the board needs no extra request; `resumeWait` removes `wait` from the context when it claims), `assignee` from the suspension, `state: "waiting"`, `insertWait`, audits `rule_ran` then `wait_started` (`who`, `wakeAt`, `endsOn`), and returns without starting an AI completion. `onTaskChanged`: right after re-reading the task, handle `task.state === "waiting"` before the defer/relevance logic as described in test 6. `completeTask` and `mergeTasks` call `deleteWait` and audit `wait_cancelled` when a row existed. Do not add `waiting` to `OPEN_FOR_RETRIAGE`, `DEFER_CHANGE_STATES` or `REOPENABLE_STATES`.
- [ ] **Step 4: Run** `bun test tests/orchestrator.wait.test.ts tests/orchestrator.test.ts` and `bun run typecheck`. Expected: PASS (existing orchestrator tests unchanged).
- [ ] **Step 5: Commit** `feat(orchestrator): persist, resume and wake waits`.

### Task 5: API route, handoff routes, tick

**Files:**
- Modify: `src/api/server.ts`, `src/api/handoff.ts`, `src/main.ts`
- Test: `tests/api/wait.test.ts`, `tests/api/handoff.test.ts`, `tests/main.smoke.test.ts`

**Interfaces:**
- Consumes: `resumeWait`, `wakeDueWaits`, `getWait`.
- Produces: `POST /api/tasks/:id/wait/resume` (404 unknown task; 409 `task is not waiting` if no wait; 409 `this wait can only end by reply or time` if its `endsOn` lacks `human`; otherwise `{ task }`); `GET /api/tasks/:id/wait` returning `{ wait: { who, note, wakeAt, endsOn, startedAt } | null }`; `startWaitTicker(deps: AppDeps, intervalMs?: number): () => void` in `src/main.ts` (returns a stop function; skips a tick while the previous one still runs).

- [ ] **Step 1: Write failing tests.** `tests/api/wait.test.ts`: resume route happy path (state leaves `waiting`), the two 409s, 404; GET returns the wait fields and null after resume. `tests/api/handoff.test.ts`: editing and sending a draft on a **waiting** task is allowed, and a send that finishes all drafts completes the task and removes its wait. `tests/main.smoke.test.ts`: `startWaitTicker` with a stubbed `wakeDueWaits` path is exercised by calling the exported tick once through a due wait and the returned stop function clears the interval (use a tiny `intervalMs` and `await` a microtask loop, no real sleeps beyond one tick via `settleBackgroundDrains`-style awaiting; if timing is flaky, test only that the first immediate tick runs).
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.** Routes in `src/api/server.ts` beside the reopen route. In `src/api/handoff.ts` change the state guard at the send route (`task.state !== "assigned_human"`, near line 235), the completion condition (`fresh?.state === "assigned_human"`, near line 304) and the equivalent guard in the edit route to accept `waiting` as well. `startWaitTicker` calls `wakeDueWaits(deps)` immediately and then via `setInterval`, with an in-flight flag and a `.catch` that logs; `main.ts` starts it next to the poller (inside `import.meta.main`).
- [ ] **Step 4: Run** `bun test tests/api tests/main.smoke.test.ts` and `bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): wait resume route, drafts editable while waiting, wake tick`.

### Task 6: Builder prompt and validation

**Files:**
- Modify: `src/rule/builder.ts`
- Test: `tests/rule/builder.test.ts`

**Interfaces:**
- Consumes: Task 1 `RuleStep`.
- Produces: `validateReferences` returns these new problem strings: `wait step ${id} can never end: give it "until" or "human" in endsOn`; `invalid duration "${text}" in wait step ${id}`; `invalid deadlineOffset "${text}" in wait step ${id}`; `duplicate wait output: ${output}`. `collectSteps` already flattens branch cases, so nested waits are covered.

- [ ] **Step 1: Write failing tests:** each problem string above for a rule that triggers it; a valid ladder (`wait` after `deadline+31d`, send `mcp_tool`, `wait` `+61d`, branch on outcome, assign in every branch) returns no problems; `BUILDER_SYSTEM` contains `"type": "wait"` and the words `every wait must end`.
- [ ] **Step 2: Run** `bun test tests/rule/builder.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the `wait` shape line and rules to `BUILDER_SYSTEM`: `- { "id": "s5", "type": "wait", "who": "<who or what is waited on>", "until": { "after": "3d" } | { "deadlineOffset": "+31d" }, "endsOn": ["reply" | "human"], "note": "<optional>", "output": "<context key>" }`, "the outcome lands in the output key as replied, done or timed_out; branch on it", "every wait must end: give it until, or human in endsOn", and the dunning example in one short paragraph. Add the validation to `validateReferences`.
- [ ] **Step 4: Run** `bun test tests/rule/builder.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(builder): teach the builder the wait step`.

### Task 7: Client

**Files:**
- Modify: `src/client/Board.tsx`, `App.tsx`, `TaskDetail.tsx`, `StepList.tsx`, `RuleFlow.tsx`, `api.ts`, `src/client/columns.ts`; spec Board section
- Test: `tests/client/columns.test.ts`

**Interfaces:**
- Consumes: `GET /api/tasks/:id/wait`, `POST /api/tasks/:id/wait/resume`.
- Produces: `api.getWait(taskId): Promise<WaitInfo | null>`, `api.resumeWait(taskId): Promise<Task>`; `waitDueLabel(wakeAt: string | null, nowMs: number): { label: string; overdue: boolean }` in `src/client/columns.ts`.

- [ ] **Step 1: Write failing tests** for `waitDueLabel`: `null` gives `{ label: "until someone acts", overdue: false }`; 3 days ahead gives `"due in 3d"`; 90 minutes ahead `"due in 2h"` (rounded up to whole hours); 5 hours past `{ label: "overdue by 5h", overdue: true }`.
- [ ] **Step 2: Run** `bun test tests/client/columns.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `waitDueLabel` in `columns.ts`. Board: the Waiting lane already exists from Task 1; the task card shows `waiting on <who> · <due label>` (fetch waits for waiting tasks once per board load via one list call, or read `who`/`wakeAt` from `task.context.wait` if the orchestrator also writes a copy there: prefer the copy so the board needs no extra requests, and add it in Task 4's suspension save as `context.wait = { who, note, wakeAt, endsOn }`, cleared on resume). `App.tsx` header counts include the waiting lane. `TaskDetail.tsx`: a wait panel (who, note, due, what can end it) and a "Done waiting" button when `endsOn` includes `human`. `StepList.tsx`: add `wait` to the editable step types with fields for `who`, `until`, `endsOn`, `note`, `output`; `RuleFlow.tsx`: a `wait` node labelled with `who`. Update the spec Board section to say "Waiting lane".
- [ ] **Step 4: Run** `bun test tests/client` and `bun run typecheck`, then verify in a browser: `bun run dev`, seed a waiting task by activating a rule with a `wait`, confirm the lane, card text, detail panel and Done-waiting button end the wait.
- [ ] **Step 5: Commit** `feat(client): Waiting lane, wait panel and rule editor support`.

### Task 8: Dunning fixture, docs, whole-suite check

**Files:**
- Create: `tests/rule/dunning.fixture.ts` (the rule definition), test in `tests/orchestrator.wait.test.ts`
- Modify: `README.md`, `docs/backlog.md`

- [ ] **Step 1: Write the failing end-to-end test:** a task with `deadline: "2026-01-01"` and the rule `wait(deadlineOffset +31d) → mcp_tool chase → wait(+61d, endsOn reply) → branch on outcome { replied: assign human, timed_out: assign human with escalation note }`. With an injected clock: nothing before day 31; at day 31 the chase tool is called once and the task waits again; a `reply` before day 61 resumes with `replied`; with no reply, day 61 resumes with `timed_out`. Asserts the tool is called exactly once overall.
- [ ] **Step 2: Run** it. Expected: FAIL until the fixture exists; then PASS with no production changes (if it fails for a real reason, fix that in the owning task's code).
- [ ] **Step 3: Docs.** README: document the `wait` step, its fields, the three outcomes, the Waiting lane, and the 60 s tick. `docs/backlog.md`: delete item 1's body and mark it built like item 2 (per the file's own note, delete finished items; leave a one-line pointer to the spec), and note in "Small follow-ups" that the real ledger source and extension config storage are still unbuilt.
- [ ] **Step 4: Run** `bun test`, `bun run typecheck`, `bun run build`. Expected: all pass, build succeeds.
- [ ] **Step 5: Commit** `feat(rule): dunning fixture and docs for waiting state`.
