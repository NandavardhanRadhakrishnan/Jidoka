# Task Chains Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A rule can contain `spawn` steps that create a child task of an existing type, wait for it, and carry its result forward; chains are proposed at onboarding and authored in the new-task dialog, and a broken chain stops and asks.

**Architecture:** `spawn` is a rule step whose run returns a suspension (like `wait`) carrying a spawn request; the orchestrator creates the child and the wait row in one transaction, and resumes the parent when the child reaches a final state. Children are ordinary tasks with `parent_id`/`chain_step` that skip triage. One-off chains are rule rows with no type, owned by the parent task. Triage gains a second, proposal-only AI call after `new_type`.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, Hono, Zod, React (client), `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-16-task-chains-design.md` (mockups: https://claude.ai/artifact/3xZbNedCKJEUkcteyPgL66)

## Global Constraints

- `src/orchestrator.ts` is the only module that changes task state; the executor returns suspensions and never writes tasks.
- All SQL in `src/repo/`; tables/columns only in `src/db/migrations.ts` (plus the one code-level rebuild in Task 1).
- Every LLM call goes through `AiProvider`; `spawn` is deterministic; the composition call lives in `src/triage/`, not `src/ai/`.
- Tests use stub providers and the injected `deps.now`; no network. Follow the helpers in `tests/orchestrator.wait.test.ts` and `tests/rule/wait.test.ts`.
- `bun run typecheck` stays clean and `bun test` passes after every task. Two tests are flaky and pre-existing: `tests/triage/reopenRelevance` and `tests/api/extensions` "namespaced identity"; re-run them before treating a failure as yours.
- Chain steps are sequential; a parent has one live wait row; only types with an **active rule** may be named by `spawn`; runtime nesting cap is 5 (the executor's existing `MAX_DEPTH`, applied to parent depth in Task 4).
- Client CSS reuses `src/client/modernist.css` only; check it before adding any class. Nothing browser-tab specific (Tauri later).
- Never run the dev server or any test against the repo's `jidoka.db`.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A child that is a duplicate-merged away, deleted, or reopened after finishing: parent must stop (merge into non-done target) or be unaffected (reopen), never hang or double-resume.
2. App restart between "child created" and "parent resumed": the ticker resumes the parent; a crash between child insert and wait insert creates no second child (one transaction + idempotent `externalId`).
3. Two resumes racing (ticker and the child's completion hook): exactly one claims the wait (`claimWait`); the other is a no-op.
4. A stale child (attempt 1, failed, then Retry made attempt 2) finishing late must not touch the parent.
5. `spawn` nested inside a `branch` case and a called rule: cursor round-trips through suspend/resume.

---

### Task 1: Schema, domain types and repos

**Files:**
- Modify: `src/db/migrations.ts` (append), `src/db/index.ts`
- Modify: `src/domain/task.ts`, `src/domain/rule.ts`, `src/domain/audit.ts`
- Modify: `src/repo/tasks.ts`, `src/repo/rules.ts`, `src/repo/taskWaits.ts`
- Test: `tests/db/migrations.test.ts`, `tests/repo/tasks.test.ts`, `tests/repo/rules.test.ts`, `tests/repo/taskWaits.test.ts`, `tests/domain/rule.test.ts`

**Interfaces:**
- Produces (domain/task.ts): `TaskState` gains `"chain_stopped"`; `export interface ChainStep { stepId: string; index: number; total: number; attempt: number; needsResult: boolean }`; `Task` gains `parentId: string | null`, `chainStep: ChainStep | null`, `chainRuleId: string | null`; `NewTask` gains optional `typeId`, `parentId`, `chainStep`, `context`, `state` (defaults stay `ingested`/null); `TaskPatch` gains `chainRuleId`.
- Produces (domain/rule.ts): `SpawnStep` in the `RuleStep` union and `RuleStepSchema`: `{ id, type: "spawn", output: string, taskType: string, title?: string, brief?: string, pass?: string[] }`. `Rule.typeId` becomes `string | null`; `Rule` gains `ownerTaskId: string | null`; `NewRule` gains optional `ownerTaskId` and `typeId` is `string | null`.
- Produces (domain/audit.ts): kinds `chain_started`, `chain_step_started`, `chain_step_done`, `chain_step_stopped`, `chain_step_retried`, `chain_step_skipped`, `chain_abandoned`, `chain_promoted`.
- Produces (repo/tasks.ts): `listChildren(db, parentId): Task[]` ordered by `created_at`; `insertTask` honors the new `NewTask` fields.
- Produces (repo/rules.ts): `insertRule` accepts a null `typeId` + `ownerTaskId` (version 1, status `active` for one-off); `getOwnedRule(db, taskId): Rule | null`; `attachRuleToType(db, ruleId, typeId): Rule` (sets `type_id`, clears `owner_task_id`, version = max for that type + 1).
- Produces (repo/taskWaits.ts): `TaskWait` gains `childTaskId: string | null`, `attempt: number`, `stoppedReason: string | null`; `insertWait` input gains optional `childTaskId`, `attempt`; `markWaitStopped(db, taskId, reason): void`; `restartWait(db, taskId, childTaskId, attempt): void` (clears stopped); `findWaitByChild(db, childTaskId): TaskWait | null`; `listWaitsWithChildren(db): TaskWait[]`.

- [ ] **Step 1: Failing tests.** Migration test: a db migrated twice has `tasks.parent_id/chain_step/chain_rule_id`, `task_waits.child_task_id/attempt/stopped_reason`, `rules.owner_task_id`, and `rules.type_id` is nullable; a db holding an old-shape `rules` row keeps it (typeId preserved, ownerTaskId null) after `migrate`. Repo tests: one-off rule round-trips with null `typeId`; `attachRuleToType` assigns the next version; `listChildren` returns only that parent's children; wait row with `childTaskId` round-trips; `markWaitStopped` then `findWaitByChild` shows the reason; `restartWait` clears it and sets `attempt`. Domain test: `RuleDefinitionSchema` accepts a `spawn` step with only `id,output,taskType`, rejects one missing `taskType`.
- [ ] **Step 2: Run** `bun test tests/db tests/repo tests/domain` — expect FAIL.
- [ ] **Step 3: Implement.** Append idempotent `ALTER TABLE ... ADD COLUMN` statements to `MIGRATIONS` (tasks: `parent_id TEXT`, `chain_step TEXT`, `chain_rule_id TEXT`; task_waits: `child_task_id TEXT`, `attempt INTEGER NOT NULL DEFAULT 1`, `stopped_reason TEXT`) plus `CREATE INDEX IF NOT EXISTS tasks_parent ON tasks (parent_id)` and `task_waits_child ON task_waits (child_task_id)`. SQLite cannot drop `NOT NULL`, and `MIGRATIONS` re-runs every start, so add `rebuildRulesForChains(db)` in `src/db/index.ts`, called at the end of `migrate`: if `PRAGMA table_info(rules)` lacks `owner_task_id`, in one transaction create `rules_new` (same columns, `type_id TEXT REFERENCES task_types(id) ON DELETE CASCADE` nullable, `owner_task_id TEXT`, `UNIQUE (type_id, version)`), copy rows, drop `rules`, rename. Update row mappers and `NewTask`/`insertTask` in repo/tasks.ts (the `UNIQUE (source_id, external_id)` stays). Fix every `typeId: string` ripple the typecheck reports for `Rule` (see Task 5 for the orchestrator sites; here only repos/domain).
- [ ] **Step 4: Run** `bun run typecheck && bun test` — typecheck errors in `src/orchestrator.ts`, `src/api/server.ts`, `src/rule/executor.ts` from `Rule.typeId` being nullable are fixed minimally here (null-coalesce or guard; behavior unchanged) so the suite is green.
- [ ] **Step 5: Commit** `feat(chains): schema, spawn step type, nullable rule type`.

---

### Task 2: Chain helpers and validation

**Files:**
- Create: `src/rule/chain.ts`
- Test: `tests/rule/chain.test.ts`

**Interfaces:**
- Consumes: `RuleDefinition`, `RuleStep` (Task 1).
- Produces:
  - `listSpawnSteps(def: RuleDefinition): Extract<RuleStep,{type:"spawn"}>[]` — depth-first through branch cases/default, in document order.
  - `needsResult(def: RuleDefinition, stepId: string): boolean` — true when a later spawn's `pass` names this step's `output`, or any later step's string fields (`prompt`, `brief`, `title`, `note`, mcp `input`, handoff text) contain `chain.<output>` in a `{{…}}` template.
  - `type ChainTypeInfo = { id: string; name: string; hasActiveRule: boolean }`
  - `validateChain(def, types: ChainTypeInfo[]): string[]` — problems: unknown `taskType`; `taskType` without an active rule; duplicate spawn `output`; `pass` naming an unknown or later output.
  - `findChainCycle(def, ownerTypeId: string | null, activeDefinitionOf: (typeId: string) => RuleDefinition | null): string[] | null` — the type path of a cycle (owner → … → owner), or null; a one-off (`ownerTypeId` null) can only cycle through types that cycle among themselves.
  - `buildChainDefinition(steps: { typeId: string; typeName: string; brief?: string }[], closing: "human" | "ai"): RuleDefinition` — one `spawn` per entry (`id` `chain1…`, `output` `step1…`, `pass` omitted) then a final `assign` (`to: "human"`, note "Chain finished", or AI with the default task).

- [ ] **Step 1: Failing tests** for each function: spawn inside a branch case is found in order; `needsResult` true for a `{{chain.step1.note}}` in a later `ai` prompt and for `pass:["step1"]`, false when unused and for the last step; `validateChain` reports each problem once, with the type name in the message; `findChainCycle` returns `["A","B","A"]` for A→B→A, null for A→B; `buildChainDefinition` output parses with `RuleDefinitionSchema` and ends on `assign`.
- [ ] **Step 2: Run** `bun test tests/rule/chain.test.ts` — FAIL.
- [ ] **Step 3: Implement** the five exports in `src/rule/chain.ts` (pure, no db access).
- [ ] **Step 4: Run** the file — PASS; `bun run typecheck`.
- [ ] **Step 5: Commit** `feat(chains): chain helpers and validation`.

---

### Task 3: Executor — `spawn` suspends and resumes

**Files:**
- Modify: `src/rule/executor.ts`
- Test: `tests/rule/spawn.test.ts`

**Interfaces:**
- Consumes: `SpawnStep` (Task 1).
- Produces (executor.ts):
  - `export interface ChainResult { status: "done" | "skipped"; note?: string; outputs?: Record<string, unknown>; drafts?: { taskId: string; label: string }[] }`
  - `SuspendedRun` gains `spawn?: { stepId: string; output: string; taskType: string; title: string | null; brief: string | null; chain: Record<string, ChainResult> }` (templates rendered; `chain` = the results selected by `pass`, default all of `context.chain`). For a spawn suspension, `who` is the rendered title or `""` (the orchestrator fills the default title), `endsOn` is `[]`, `wakeAt` is `null`.
  - `resumeRule(deps, definition, task, suspended, outcome, chainResult?: ChainResult)` — when the cursor's last frame is a `spawn` step, writes `context[step.output] = chainResult.status` (so a `branch` on it works unchanged) and `context.chain = { ...context.chain, [step.output]: chainResult }`, logs the step, and continues. Passing no `chainResult` for a spawn frame throws.

- [ ] **Step 1: Failing tests** (stub `loadRule`/provider as in `tests/rule/wait.test.ts`): a rule `[spawn s1, ai prompt using {{context.chain.s1.note}}, assign human]` returns `suspended.spawn` with the rendered title/brief and no AI call yet; resuming with `{status:"done", note:"hello"}` runs the AI step and the prompt contains `hello`; a `branch` on the spawn's output `skipped` takes the `skipped` case after resuming with `{status:"skipped"}`; the same inside a `branch` case and inside a `call_rule` resumes at the right step; `pass:["a"]` limits `suspended.spawn.chain` to `a`; resuming a spawn frame with no result throws; a run with `wait` still resumes as before (existing tests stay green).
- [ ] **Step 2: Run** `bun test tests/rule` — FAIL.
- [ ] **Step 3: Implement** a `case "spawn"` in `runSteps` setting `state.suspended` like `wait`; extend `ResumePoint` with `chain?: ChainResult` and the last-frame branch of `resumeAt` to accept `spawn`; thread the new `resumeRule` parameter.
- [ ] **Step 4: Run** `bun test tests/rule && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): spawn step in the executor`.

---

### Task 4: Orchestrator — create the child and park the parent

**Files:**
- Modify: `src/orchestrator.ts` (`settleRun`, `runRuleForTask`, `processTask`, `executorDepsForRule`)
- Test: `tests/orchestrator.chain.test.ts` (create)

**Interfaces:**
- Consumes: Task 1 repos, Task 2 `listSpawnSteps`/`needsResult`, Task 3 `SuspendedRun.spawn`.
- Produces:
  - `ruleForTask(deps, task): Rule | null` (private) — `getRule(task.chainRuleId)` when set, else the type's active rule; used by `processTask`, `runRuleForTask`, `rerunStep`, `getDependents`, and the two hint routes in `src/api/server.ts`. `runRuleForTask` accepts a task with no `typeId` when `chainRuleId` is set. The executor `self.typeId` for a one-off rule is `` `task:${ownerTaskId}` ``.
  - `settleRun` handles `suspension.spawn`: in **one `db.transaction`** it (a) inserts the child via `insertTask` with `sourceId: "chain"`, `externalId: "<parentId>:<stepId>:<attempt>"` (reusing the existing task if that key exists, so a retry of the transaction never makes a second), `typeId: spawn.taskType`, `parentId`, `chainStep {stepId,index,total,attempt,needsResult}` (index/total from `listSpawnSteps` of the rule definition; `needsResult` from `needsResult`), title (`spawn.title ?? "<type name>: <parent title>"`), body (`spawn.brief ?? parent.body`), `context {parent:{id,stepId}, chain: spawn.chain}`; (b) inserts the wait row with `childTaskId` and `attempt`; (c) parks the parent in `waiting` with `context.wait = { who: child title, note: null, wakeAt: null, endsOn: [], chain: { index, total, childTaskId, stepId } }`. After commit it records `chain_started` (first spawn only) / `chain_step_started` and starts the child's rule in the background through a new `runInBackground(promise)` that registers in the same set as `backgroundDrains` so `settleBackgroundDrains` waits for it. Children skip triage and dedup: the background job calls `runRuleForTask(deps, child)` directly.
  - Depth cap: before creating a child, walk `parentId` links; at 5 ancestors the parent goes `failed` with "chain nesting deeper than 5".

- [ ] **Step 1: Failing tests** (`tests/orchestrator.chain.test.ts`; copy `freshDb`, deps and stub provider setup from `tests/orchestrator.wait.test.ts`): two types each with an active rule that assigns to human; a parent type whose rule is `[spawn → type A, assign human]`; `runRuleForTask(parent)` leaves the parent `waiting`, with exactly one child of type A in `assigned_human`, `child.parentId === parent.id`, `sourceId === "chain"`, `chainStep.index === 1`, `chainStep.total === 1`, a `task_waits` row with `childTaskId === child.id`, and `context.parent.id` on the child; running settle twice (call `settleRun` path again via resuming a duplicate) yields still one child; a title default of `"<type name>: <parent title>"`; `brief` becomes the child body; a one-off parent (no `typeId`, `chainRuleId` set) runs; depth 6 fails the parent with the nesting message.
- [ ] **Step 2: Run** `bun test tests/orchestrator.chain.test.ts` — FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): orchestrator creates children and parks the parent`.

---

### Task 5: Orchestrator — child finishes, parent resumes or stops

**Files:**
- Modify: `src/orchestrator.ts` (`completeTask`, `completeAiAssignedTask`, `settleRun` catch, `resumeWait`, `mergeTasks`, `wakeDueWaits`), `src/waitTicker.ts` (no signature change)
- Test: `tests/orchestrator.chain.test.ts`, `tests/waitTicker.test.ts`

**Interfaces:**
- Consumes: Task 4.
- Produces:
  - `onChildSettled(deps, child: Task, mergedInto?: Task): void` (private, sync) — no-op unless `child.parentId` and `findWaitByChild(child.id)` exists and is not stopped. `done` → build `ChainResult` and resume the parent in the background via `resumeWait(deps, parentId, "done", "system", chainResult)`, audit `chain_step_done`. `failed`/`dismissed` (or merged into a non-done target) → `markWaitStopped(reason)`, parent to `chain_stopped`, `context.chainStop = { stepId, index, total, title, reason }` (reason = child's `context.error` or "dismissed"/"merged into a task that is not done"), audit `chain_step_stopped`. A merge into a done target resumes with the target's result.
  - `buildChainResult(child: Task): ChainResult` — `status "done"`, `note` = `completionNote`, `outputs` = values of `context[output]` for `ruleLog` entries of type `ai|agent|mcp_tool|wait` (nothing else, so `wait`/`urgency`/`priorityOverride` never appear), `drafts` = `{taskId, label}` for each draft in `context.handoff`.
  - `resumeWait(deps, taskId, outcome, actor, chainResult?)` — passes `chainResult` to `resumeRule`; accepts `actor "system"`; a stopped wait is never claimed by it.
  - `completeTask(deps, id, note?)` throws `ChainNoteRequired` (exported class, message "Step N will use this: write what you found") when the task's `chainStep.needsResult` is true, its assignee is human, and `note` is blank. `completeAiAssignedTask` needs none.
  - `wakeDueWaits` additionally scans `listWaitsWithChildren` and runs the same settle logic for any non-stopped wait whose child is already `done`/`failed`/`dismissed`, or missing (deleted), counting resumed parents; `onChildSettled` is called from every site that makes a task `done`/`failed`/`dismissed` or deletes it (list in step 3).

- [ ] **Step 1: Failing tests:** a three-step chain (A, B, C) with stub providers where B's `ai` step prompt uses `{{context.chain.step1.note}}` runs end to end: complete A's child with note "x" → parent resumes and spawns B with the prompt rendered "x"; after C the parent is `assigned_human`; an AI-assigned child that finishes `done` resumes the parent without a note; `completeTask` on a human child with `needsResult` and no note throws `ChainNoteRequired`, and with `needsResult` false completes with no note; a failed child (rule throws) leaves the parent `chain_stopped` with `context.chainStop.reason` set and a stopped wait row; merging a child into a not-done task stops the chain, into a done task resumes it with that task's note; a stale child (its id no longer the wait's `childTaskId`) finishing changes nothing; completing a child while `resumeWait` is already claimed resumes once only; ticker test: create the chain, finish the child while no hook runs (update state directly), call `wakeDueWaits` — parent resumed; result `outputs` excludes `wait`, `urgency` keys.
- [ ] **Step 2: Run** `bun test tests/orchestrator.chain.test.ts tests/waitTicker.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Call `onChildSettled` after: `completeTask`; `completeAiAssignedTask` (both done and failed); the `settleRun` catch's `failed` update; `resumeWait`'s rule-vanished `failed` update; `mergeTasks` (pass the target, call before `deleteTask` using the duplicate's snapshot); `applyTriageOutcome` `not_relevant` (cheap, for completeness). `resumeWait`'s `task.state !== "waiting"` guard also lets a `chain_stopped` parent through only for the retry/skip paths in Task 6 (add an internal option rather than loosening it for others).
- [ ] **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): child completion resumes or stops the parent`.

---

### Task 6: Retry, skip, abandon, and parent cancellation

**Files:**
- Modify: `src/orchestrator.ts`
- Test: `tests/orchestrator.chain.test.ts`

**Interfaces:**
- Produces (exported):
  - `retryChainStep(deps, parentId): Promise<Task>` — requires a stopped wait; creates the child for the same step with `attempt + 1` (reusing Task 4's creation helper, same transaction rules), `restartWait`, parent back to `waiting` (clears `context.chainStop`), audit `chain_step_retried`.
  - `skipChainStep(deps, parentId): Promise<Task>` — requires a stopped wait; resumes with `{status:"skipped"}` (audit `chain_step_skipped`).
  - `abandonChain(deps, parentId): Task` — requires a stopped wait; deletes the wait, parent `dismissed`, audit `chain_abandoned`; no child is created or touched.
  - Each throws `Error("task has no stopped chain step")` otherwise. `completeTask` on a waiting/stopped parent already deletes the wait via `cancelWait`, which must also clear `context.chainStop`; the audit reason stays `completed`.

- [ ] **Step 1: Failing tests:** after a failed child 1, `retryChainStep` creates a second child with `chainStep.attempt === 2` and externalId ending `:2`, the first child stays `failed`, parent is `waiting` with the new `childTaskId`; completing the attempt-2 child resumes the parent; `skipChainStep` resumes with `context.chain.step1.status === "skipped"` and a rule `branch` on `step1` takes the `skipped` case; `abandonChain` ends the parent `dismissed`, spawns nothing, leaves finished children as they are; retry/skip/abandon on a non-stopped parent throw; `completeTask` on a stopped parent deletes the wait and `chainStop`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): retry, skip and abandon a stopped chain`.

---

### Task 7: One-off chains, promotion, cycle check, and the start-a-chain entry

**Files:**
- Modify: `src/orchestrator.ts`
- Test: `tests/orchestrator.chain.test.ts`

**Interfaces:**
- Consumes: Task 2 `validateChain`/`findChainCycle`, Task 1 repos.
- Produces (exported):
  - `chainTypeInfo(deps): ChainTypeInfo[]` — all types with whether each has an active rule.
  - `assertChainValid(deps, def, ownerTypeId: string | null): void` — throws `Error` whose message lists `validateChain` problems and a cycle path (`"chain cycle: A -> B -> A"`).
  - `saveOneOffChain(deps, taskId, def): Promise<Task>` — validates; inserts the one-off rule (`ownerTaskId = taskId`, status active); sets `task.chainRuleId`; if the task's current type has no rules, no other tasks, and `needs_onboarding` state (the proposed type), deletes that type and sets `typeId = null`; audit `chain_started`; runs the rule (`runRuleForTask`).
  - `startChain(deps, input: { title: string; body: string; definition: RuleDefinition; save: { kind: "one_off" } | { kind: "type"; name: string; description: string } }): Promise<Task>` — creates the parent (`sourceId "manual"`, random externalId, no triage); `one_off` → `saveOneOffChain`; `type` → creates the type, inserts the rule, activates it (`activateTypeRule` without background), sets the task's `typeId`, runs it.
  - `promoteChain(deps, taskId, target: { typeId: string } | { name: string; description: string }): Promise<Rule>` — requires `chainRuleId` on an own one-off rule; creates the type when given a name, `attachRuleToType`, `activateTypeRule`, sets the task's `typeId`, audit `chain_promoted`.
  - `activateTypeRule` additionally calls `assertChainValid(def, rule.typeId)` before activating.

- [ ] **Step 1: Failing tests:** `saveOneOffChain` leaves the rule row with `typeId === null` and `ownerTaskId === taskId`, the parent with `chainRuleId`, and the proposed type deleted; it appears under no `listRules(typeId)`; invalid chains (unknown type, type with no active rule, duplicate output, cycle A→B→A) throw with the problem text; `startChain` one-off runs and parks the parent; `startChain` with `kind: "type"` creates an active type; `promoteChain` gives the rule a `typeId`, clears owner, activates it, and a new task triaged to that type runs the chain; `activateTypeRule` rejects a cycle.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): one-off chains, promotion and cycle checks`.

---

### Task 8: Triage proposes a chain; builder learns `spawn`

**Files:**
- Create: `src/triage/compose.ts`
- Modify: `src/triage/prompt.ts` (only if the shared type catalogue text is reused), `src/orchestrator.ts` (`applyTriageOutcome` `new_type` branch), `src/rule/builder.ts`
- Test: `tests/triage/compose.test.ts`, `tests/orchestrator.chain.test.ts`, `tests/rule/builder.test.ts`

**Interfaces:**
- Produces:
  - `composeProposal(provider: AiProvider, task: Task, types: { id: string; name: string; description: string }[]): Promise<{ steps: { typeId: string; reason: string }[] } | null>` — uses `completeJson` with a zod schema; returns null for an empty list or fewer than 2 steps; drops unknown type ids; never throws on a bad reply (returns null).
  - `applyTriageOutcome` `new_type` branch: when at least two types have an active rule, calls `composeProposal` with only those types and stores `context.chainProposal = { steps }` on the task; a thrown call is logged and ignored. Nothing runs. `task.state` stays `needs_onboarding`.
  - `BuildInput.chainTypes?: ChainTypeInfo[]`; `buildRule` adds a catalogue of those types to the user message; `BUILDER_SYSTEM` documents `spawn` (shape, `context.chain.<output>` templates, "branch on a spawn's output: done or skipped", "prefer existing types over inventing steps") with the quote → contract → invoice example; `validateReferences(definition, tools, models, chainTypes?)` adds `validateChain` problems when `chainTypes` is given. `onboardType` passes `chainTypes: chainTypeInfo(deps)`.
  - `draftChainRule(deps, input: { title: string; description: string }): Promise<RuleDefinition>` (orchestrator, exported) — `buildRule` with a synthetic type `{ id: "", name: input.title, description: input.description, … }`.

- [ ] **Step 1: Failing tests:** `composeProposal` parses a two-step reply, returns null for one step, ignores an unknown id, returns null on malformed JSON; triage with a stub provider returning `new_type` calls the compose stub exactly once and only when two active types exist, stores `chainProposal`, and leaves the task `needs_onboarding`; a `matched` or `ambiguous` outcome never calls compose (assert call count); a compose throw leaves onboarding as today; builder test: a stub reply with a `spawn` step passes `buildRule` when its type is in `chainTypes` and is retried (feedback contains the type name) when not; `BUILDER_SYSTEM` contains `"spawn"`.
- [ ] **Step 2: Run** `bun test tests/triage tests/rule tests/orchestrator.chain.test.ts` — FAIL. **Step 3: Implement.** **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): triage proposes chains, builder writes spawn steps`.

---

### Task 9: API routes

**Files:**
- Modify: `src/api/server.ts`
- Test: `tests/api/chains.test.ts` (create; style of `tests/api/wait.test.ts`)

**Interfaces:**
- Produces routes (all JSON; 404 unknown task, 409 wrong state, 400 bad input):
  - `GET /api/tasks/:id/chain` → `{ steps: { stepId, index, taskType, taskTypeName, status: "done"|"current"|"stopped"|"pending"|"skipped", childTaskId: string | null, attempts: number }[], stop: { stepId, reason } | null, kind: "type" | "one_off" | null, children: Task[] }` built from the parent's rule (`ruleForTask`), its children, and wait row.
  - `POST /api/tasks/:id/chain/{retry,skip,abandon}` → `{ task }` via Task 6; skip returns `{ warn: true }` with 409 unless `{ confirm: true }` when a later step `needsResult`.
  - `POST /api/tasks/:id/chain/one-off` `{ definition }` → `saveOneOffChain`; `POST /api/tasks/:id/chain/promote` `{ typeId } | { name, description }`.
  - `POST /api/tasks/:id/chain/compose` `{ steps: { typeId, brief? }[], closing? }` → `{ definition }` from `buildChainDefinition` (nothing saved); `POST /api/chains/draft` `{ title, description }` → `{ definition }` (502 on builder failure); `POST /api/chains` `{ title, body, definition, save }` → `{ task }` via `startChain`.
  - `POST /api/tasks/:id/complete` answers 400 with `{ error }` when `completeTask` throws `ChainNoteRequired`.
  - `POST /api/types/:id/rules` and the new definition routes also run `assertChainValid` (400 with the message).
  - The existing `GET /api/tasks/:id/wait` includes `chain` (from `context.wait.chain`) so the client needs no second call for the board.

- [ ] **Step 1: Failing tests** for each route's happy path and its 404/409/400, using stub providers; the chain GET shows `done, current, pending` for a 3-step chain mid-run and `stopped` with a reason after a failed child; complete-without-note returns 400 and the message names the step.
- [ ] **Step 2: Run** `bun test tests/api` — FAIL. **Step 3: Implement.** **Step 4: Run** `bun test && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): chain API routes`.

---

### Task 10: Client — board states, tags and progress

**Files:**
- Modify: `src/client/columns.ts`, `src/client/api.ts`, `src/client/Board.tsx`
- Test: `tests/client/columns.test.ts`

**Interfaces:**
- Produces (columns.ts): `LANE_OF.chain_stopped = "needs"`; `STATE_LABEL.chain_stopped = "chain stopped"`; `readChainProgress(context): { index: number; total: number; childTaskId: string } | null` (from `context.wait.chain`); `readChainStop(context): { stepId; index; total; title; reason } | null`; `chainTag(task, tasks): { label: string; parentId: string } | null` — `"part of <parent title> · step i of n"` for a task with `parentId` whose parent is in the list.
- api.ts: `getChain(taskId)`, `chainRetry/chainSkip/chainAbandon(taskId, opts?)`, `saveOneOff(taskId, definition)`, `promoteChain(taskId, target)`, `composeChain(taskId, input)`, `draftChain(input)`, `startChain(input)`, matching Task 9.

- [ ] **Step 1: Failing tests** for the three helpers (`readChainProgress` null on malformed, `chainTag` null when parent missing, `LANE_OF` covers every `TaskState` — extend the existing exhaustive test).
- [ ] **Step 2: Run** `bun test tests/client` — FAIL. **Step 3: Implement** the helpers and api calls; in `Board.tsx` draw a done/current/remaining progress bar on a waiting parent's card ("waiting on <child title> · step 2 of 3"), the tag on children (clicking opens the parent), and for `chain_stopped` the "Step 2 of 3 failed: …" line with Retry, Skip, Abandon buttons (Skip asks to confirm when the API answers `warn`). Reuse existing card, badge and button classes from `modernist.css`.
- [ ] **Step 4: Run** `bun test tests/client && bun run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(chains): board progress, child tags and stopped-chain actions`.

---

### Task 11: Client — parent detail, rule editor support, required-note dialog

**Files:**
- Modify: `src/client/TaskDetail.tsx`, `src/client/StepList.tsx`, `src/client/RuleFlow.tsx`
- Test: `tests/client/columns.test.ts` (any pure helper added); typecheck

- [ ] **Step 1:** `StepList.tsx`: add `"spawn"` to `STEP_TYPES` and `newStep` (`{ id, type: "spawn", output: "", taskType: "" }`), a `SpawnFields` editor (type picker listing only types with an active rule, title, brief, `pass` multi-select of earlier outputs), mirroring `WaitFields`. `RuleFlow.tsx`: a spawn node reads "Run <type name>" and shows its output key.
- [ ] **Step 2:** `TaskDetail.tsx`: for a task with `chainRuleId` or a waiting/stopped chain, render the vertical stepper from `api.getChain` (done, failed, current, not started; each step links to its child), the stop banner with Retry/Skip/Abandon, and "Save as type…" (choose an existing type or name a new one → `promoteChain`) for a one-off. For a child, a "part of …" link to the parent. When completing a human child whose `chainStep.needsResult` is true, the note field is required and labelled "Step N will use this".
- [ ] **Step 3: Verify** `bun run typecheck && bun test`. For the UI run the app against a throwaway db (`DATABASE_PATH=<scratchpad>/chain-check.db bun run dev`, see `README.md` for the variable name) with a stub-free walk: create two simple types with human rules via the board, make a one-off chain from Task 12/13 once available, and check stepper and note requirement render. Say plainly in the report which parts were exercised in a browser.
- [ ] **Step 4: Commit** `feat(chains): chain stepper, spawn editor and required notes`.

---

### Task 12: Client — onboarding chain proposal

**Files:**
- Modify: `src/client/Onboarding.tsx`, `src/client/RuleEditor.tsx` (only to open with a preset definition and to offer the permanent/one-off save choice)
- Create: `src/client/ChainProposal.tsx`, `src/client/SaveChoice.tsx`

- [ ] **Step 1:** `ChainProposal.tsx`: shown above the type fields in step 1 only when `task.context.chainProposal` exists: ordered, tickable, reorderable steps with their reasons; an "add a type" row; a textarea "describe the chain instead"; buttons **Use this chain** (→ `api.composeChain` → open the definition in `RuleEditor` for review), **Review as rule** (same, without auto-advancing), **No, it's a new type** (hides the block for this visit; the proposal is cleared server-side when the type is saved or onboarding finishes). Typed description → `api.draftChain`-style call is not used here: it posts the text to the existing `/api/types/:id/onboard` (builder now knows `spawn`).
- [ ] **Step 2:** `SaveChoice.tsx` dialog: "Make this the rule for <type name>" (permanent; existing save + activate path) or "Just this task" (`api.saveOneOff`); wired into `RuleEditor`'s save when the definition contains a `spawn` step.
- [ ] **Step 3: Verify** typecheck, `bun test`, and the throwaway-db browser walk from Task 11 step 3 for the onboarding page with a hand-inserted `chainProposal` (insert through `sqlite3`/a small bun script against the throwaway db only). Report what was and was not exercised.
- [ ] **Step 4: Commit** `feat(chains): onboarding chain proposal and save choice`.

---

### Task 13: Client — "Several steps" in the new-task dialog

**Files:**
- Modify: `src/client/NewTask.tsx`

- [ ] **Step 1:** Add the One task / Several steps switch (label is the placeholder from the spec; keep it a single constant `SEVERAL_LABEL` so the developer can reword it). Several steps: title, description, "Draft the steps" → `api.draftChain` → editable step list (reusing `StepList`) → **Review & run** shows `RuleFlow`, then `SaveChoice`, then `api.startChain` and closes. Errors from the builder (502) show inline; the one-task path is untouched.
- [ ] **Step 2: Verify** typecheck, `bun test`, browser walk on the throwaway db.
- [ ] **Step 3: Commit** `feat(chains): several-steps path in the new-task dialog`.

---

### Task 14: Docs and wrap-up

**Files:**
- Modify: `CLAUDE.md` (code map: `wait`, `spawn`, `src/rule/chain.ts`, `src/triage/compose.ts`), `docs/backlog.md` (mark chains built; note the deferred items from the spec's non-goals), `README.md` if it lists step types.
- Create: `tests/rule/chain.fixture.ts` — the quote → contract → invoice rule used as the builder prompt example, reused by one end-to-end test in `tests/orchestrator.chain.test.ts`.

- [ ] **Step 1:** Add the fixture and one end-to-end test (three types, stub providers, human children completed with notes, parent ends `assigned_human`).
- [ ] **Step 2:** Update docs; keep the existing uncommitted `CLAUDE.md` edit by the user intact (read the diff first, add only the chain lines).
- [ ] **Step 3: Verify** `bun run typecheck && bun test` (re-run the two known flaky tests on failure).
- [ ] **Step 4: Commit** `docs(chains): code map and backlog`; then record the result with `hopback task update T-9 --status completed` only after the developer has looked at it.
