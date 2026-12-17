# Named assignees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An `assign` step can name a roster person as the type's default human assignee; a source-reported `assignee` participant on the task overrides it; a human can reassign from the drawer.

**Architecture:** `tasks.assignee` stays `ai|human`. A new nullable `tasks.assignee_person_id` names the person. The executor only carries the step's default (`person`) out in `RunResult`; the orchestrator (the only module that changes task state) applies the participant override and persists the column in `settleRun`. Manual reassign is an orchestrator function behind one API route.

**Tech Stack:** Bun, bun:sqlite, Hono, Zod, React (`src/client`), `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-16-named-assignees-design.md` (builds on `2026-10-06-roster-design.md`).

## Global Constraints

- Bun only. `bun test` and `bun run typecheck` must stay clean (`tsc --noEmit`).
- Only `src/orchestrator.ts` changes a task's state/assignee; all SQL lives in `src/repo/`; `src/db/` only touches `bun:sqlite`.
- Tests use stub providers and injected seams; no network. IDs are `crypto.randomUUID()`, timestamps ISO-8601 UTC.
- CSS: use existing `modernist.css` classes (`field`, `input`, `btn`, `tag`, ...). Do not invent new CSS.
- Two tests are known flaky and unrelated: `tests/triage/reopenRelevance` and `tests/api/extensions` "namespaced identity".
- Manual reassign is allowed only in state `assigned_human` (design doc amended accordingly).

## Review Focus

- Source reports an `assignee` identity not in the roster: default `step.person` applies (task 3 test).
- Step's default person was deleted from the roster: task lands unnamed human, no crash (task 3 test).
- Two source assignees, first unresolved and second resolved: the first *resolved* one wins (task 3 test).
- `assign to: "ai"` or a rule that ends in AI: `assigneePersonId` is null even if participants include an assignee (task 3 test).
- Reopen/skip clears a stale person so an AI/unnamed result never shows a name (task 3 test).
- Old stored rules and old `task_waits` JSON without `person` still parse and run (task 2 test).

---

### Task 1: Task column + repo + domain type

**Files:**
- Modify: `src/db/migrations.ts` (append after the last entry, ~line 194)
- Modify: `src/domain/task.ts` (`Task` ~line 40, `TaskPatch` ~line 75)
- Modify: `src/repo/tasks.ts` (`Row`, `toTask`, `updateTask`)
- Test: `tests/repo/tasks.test.ts`, `tests/db/migrations.test.ts`

**Interfaces:**
- Produces: `Task.assigneePersonId: string | null`; `TaskPatch.assigneePersonId?: string | null`. `updateTask` persists it. `insertTask` leaves it NULL.

- [ ] **Step 1: Write failing tests.** In `tests/repo/tasks.test.ts`: `"assigneePersonId defaults to null and round-trips through updateTask"` (insert a task, expect `null`; create a person with `createPerson`, `updateTask(db, id, {assigneePersonId: person.id})`, `getTask` returns it). `"deleting the person sets assigneePersonId to null"` (`deletePerson`, then `getTask(...).assigneePersonId` is `null`). In `tests/db/migrations.test.ts`: migrating an already-migrated DB twice is still fine (follow the file's existing re-run test; add the new column to its expectation if it lists columns).
- [ ] **Step 2: Run** `bun test tests/repo/tasks.test.ts` — expect FAIL (property undefined).
- [ ] **Step 3: Implement.** Append `` `ALTER TABLE tasks ADD COLUMN assignee_person_id TEXT REFERENCES people(id) ON DELETE SET NULL` `` to the migrations list. Add the field to `Task`/`TaskPatch`, to `Row` (`assignee_person_id`), `toTask`, and the `UPDATE` in `updateTask` (column + param, keep param order matching).
- [ ] **Step 4: Run** `bun test tests/repo/tasks.test.ts tests/db/migrations.test.ts && bun run typecheck` — expect PASS. Fix any literal `Task` objects typecheck flags (add `assigneePersonId: null`), e.g. `tests/rule/executor.test.ts:7`.
- [ ] **Step 5: Commit** `feat(assignees): tasks.assignee_person_id column`.

### Task 2: `person` on the assign step; executor carries the default

**Files:**
- Modify: `src/domain/rule.ts` (`AssignStep`, ~line 101)
- Modify: `src/rule/executor.ts` (`RunResult` l.52, `SuspendedRun` l.87, `RunState`, `case "assign"` l.510, `toResult`, `resumeRule` l.643)
- Test: `tests/domain/rule.test.ts`, `tests/rule/executor.test.ts`

**Interfaces:**
- Produces: `AssignStep.person?: string`; schema rejects `person` when `to === "ai"` (use `.superRefine` or a refine on the step; error message `"person can only be set when assigning to a human"`). `RunResult.assigneePersonId?: string | null` and `SuspendedRun.assigneePersonId?: string | null` — the step's default person id; `null`/absent otherwise. `resumeRule` restores it into run state.

- [ ] **Step 1: Write failing tests.** `rule.test.ts`: `"assign step accepts person for human and rejects it for ai"`; `"an assign step without person still parses"`. `executor.test.ts`: `"assign with person reports it in RunResult.assigneePersonId"`; `"assign to ai never reports a person"`; `"a later assign in a branch replaces the earlier default"` (last assign wins, as `assignee` does today); `"a suspended run carries the default through resumeRule"` (wait step between assign and end; resumed result has the same `assigneePersonId`; a `SuspendedRun` JSON lacking the field resumes with `null`).
- [ ] **Step 2: Run** `bun test tests/domain/rule.test.ts tests/rule/executor.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** In `case "assign"` set `state.assigneePersonId = step.to === "human" ? (step.person ?? null) : null`. Add the field to `RunState`, `toResult`, and the suspended-run construction (find where `assignee` is copied into `SuspendedRun`), and read `suspended.assigneePersonId ?? null` in `resumeRule`.
- [ ] **Step 4: Run** same tests plus `bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(assignees): assign step names a default person`.

### Task 3: Orchestrator resolution + manual reassign

**Files:**
- Modify: `src/repo/participants.ts` (add `firstSourceAssigneePersonId`)
- Modify: `src/orchestrator.ts` (`settleRun` final path ~l.515 and spawn/suspend paths untouched; add `assignTaskToPerson`; clear on the `assignee: null` reset at ~l.1765 and on skip at ~l.1866)
- Test: `tests/repo/participants.test.ts`, `tests/orchestrator.test.ts`

**Interfaces:**
- Produces:
  - `firstSourceAssigneePersonId(db: Database, taskId: string): string | null` — first source-added participant with `role = 'assignee'` (source order = `created_at, rowid`) that resolves to an existing person; skips unresolved ones.
  - `assignTaskToPerson(deps: AppDeps, taskId: string, personId: string | null): Task` in the orchestrator. Throws `Error("task is not assigned to a human")` unless `state === "assigned_human"`; throws `RosterNotFoundError` (from `src/domain/roster`) if `personId` is non-null and unknown. Sets `assigneePersonId`, records audit `kind: "assignee_set"`, `actor: "human"`, `data: { from, to }`. Add `"assignee_set"` to the audit kind type (find where `"priority_set"` is declared).
- Consumes: `RunResult.assigneePersonId` (Task 2), `Task.assigneePersonId` (Task 1).

- [ ] **Step 1: Write failing tests.** `participants.test.ts`: `"firstSourceAssigneePersonId returns the first resolved assignee, skipping unresolved ones"`; returns `null` with no assignee rows; ignores `from`/`cc` roles and hand-added rows. `orchestrator.test.ts` (use `freshDb`/`deps`/`typeWithRule`): `"a source assignee in the roster overrides the step's person"`; `"an assignee not in the roster falls back to the step's person"`; `"a deleted default person lands as an unnamed human"` (rule step names a person id that was deleted: `assigneePersonId` null, state `assigned_human`); `"assign to ai leaves assigneePersonId null even with an assignee participant"`; `"reopening clears the named person"`; `"assignTaskToPerson sets, clears, audits, and refuses non-assigned_human tasks and unknown people"`.
- [ ] **Step 2: Run** `bun test tests/repo/participants.test.ts tests/orchestrator.test.ts` — FAIL.
- [ ] **Step 3: Implement.** In `settleRun`'s final `updateTask`, add `assigneePersonId: result.assignee === "human" ? resolveAssigneePerson(deps, task.id, result.assigneePersonId ?? null) : null`, where the private helper returns `firstSourceAssigneePersonId(...) ?? (getPerson(db, defaultId) ? defaultId : null)`. Also add `assigneePersonId: null` wherever the orchestrator sets `assignee: null` (grep `assignee: null`) and on the skip path. `assignTaskToPerson` follows the shape of `setTaskPriority` (l.304).
- [ ] **Step 4: Run** same tests, `bun test tests/orchestrator.chain.test.ts tests/orchestrator.wait.test.ts`, and `bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(assignees): resolve and persist the named assignee`.

### Task 4: API route + rule validation + builder prompt

**Files:**
- Modify: `src/api/server.ts` (new route near `/api/tasks/:id/priority`, l.209; `validateReferences` callers at l.401 and l.515)
- Modify: `src/rule/builder.ts` (`validateReferences` l.146, prompt step shape l.25 and a Rules bullet, `buildRule` call at l.250)
- Test: `tests/api/server.test.ts`, `tests/rule/builder.test.ts`

**Interfaces:**
- Produces: `POST /api/tasks/:id/assignee` body `{ personId: string | null }` → `200 { task }`; `404 { error: "unknown task" }`; `404` for unknown person; `409 { error: "task is not assigned to a human" }`; `400` if `personId` is not string/null.
- `validateReferences(definition, tools, models, chainTypes?, people?: { id: string }[])`: when `people` is provided, an assign step whose `person` is not in it pushes the problem `` `unknown person "${id}" in assign step ${step.id}` ``. When omitted, no person check (keeps existing callers and tests valid). `buildRule` input gains optional `people` and passes it through. The three production callers pass `listPeople(db)` (`src/repo/roster.ts`).
- Builder prompt: step shape `{ "id": "s4", "type": "assign", "to": "ai" | "human", "person": "<roster person id, only with human, optional>", ... }` and, in the prompt's available-context section, a list of roster people (`id`, name, org) so the agent can pick; the agent must only set `person` when the developer's description names someone.

- [ ] **Step 1: Write failing tests.** `server.test.ts`: `"POST /api/tasks/:id/assignee sets and clears a person"`, `"...returns 409 when the task is not assigned_human"`, `"...404 for unknown person"`. `builder.test.ts`: `"validateReferences flags an assign person missing from the roster"` and `"... ignores person when no roster is passed"`.
- [ ] **Step 2: Run** both files — FAIL.
- [ ] **Step 3: Implement** per Interfaces. Map thrown `Error("task is not assigned to a human")` to 409 and `RosterNotFoundError` to 404 in the route.
- [ ] **Step 4: Run** both files + `bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(assignees): reassign route and rule validation`.

### Task 5: UI

**Files:**
- Modify: `src/client/api.ts` (add `assignTask(taskId, personId)` beside `roster`, l.367)
- Modify: `src/client/StepList.tsx` (assign editor, ~l.373)
- Modify: `src/client/TaskDetail.tsx` (meta line ~l.790; assign picker beside `PriorityControl`, l.614)
- Modify: `src/client/Board.tsx` (card, near l.305)
- Modify: `src/client/roster.ts` (pure helper `assigneeLabel`)
- Test: `tests/client/roster.test.ts`

**Interfaces:**
- Produces: `assigneeLabel(roster: Roster, task: { assignee: Task["assignee"]; assigneePersonId: string | null }): string` — `"assigned to Priya (Supplier Ltd)"`, `"assigned to Priya"` when no org, `"assigned to human"` when no person, `"assigned to ai"`, `"unassigned"`. Org part uses the person's org name; if the person id is not in the roster, fall back to `"assigned to human"`.

- [ ] **Step 1: Write failing test** for `assigneeLabel` covering all five outputs above.
- [ ] **Step 2: Run** `bun test tests/client/roster.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `assigneeLabel`; `api.assignTask` posting to the new route. Step editor: when `step.to === "human"`, a `<select className="input">` "Person (optional)" listing roster people plus "Unnamed human"; a `person` id missing from the roster renders an extra disabled option "Person removed" and a `tag` warning; switching `to` to `ai` drops `person`. Drawer meta: use `assigneeLabel`; when `state === "assigned_human"` show a "Reassign" select over roster people (and "Unassigned") calling `assignTask` then `onChanged`. Board card shows the same label. Load the roster the way `TaskPeople.tsx`/`People.tsx` do (reuse their fetch pattern).
- [ ] **Step 4: Run** `bun test tests/client && bun run typecheck && bun run build` — PASS.
- [ ] **Step 5: Verify in the browser** against a throwaway db (never the repo's `jidoka.db`): add a person, edit an assign step to name them, ingest a task, confirm the card/drawer name; reassign from the drawer. Report anything not exercised.
- [ ] **Step 6: Commit** `feat(assignees): show and set named assignees in the UI`.

### Task 6: Docs

**Files:** Modify `docs/backlog.md` (#5 → done, note deferred items), `CLAUDE.md` code map (one line under `src/rule/`/`orchestrator` mention of `assignee_person_id`), `README.md` only if it documents the step catalog.

- [ ] **Step 1: Update docs.** Backlog #5 marked built; list deferred: org-only assignees, AI/free-text assignees, notifications, board filter by person.
- [ ] **Step 2: Run** `bun test && bun run typecheck` — all pass except the two known flaky tests.
- [ ] **Step 3: Commit** `docs(assignees): backlog and code map`.
