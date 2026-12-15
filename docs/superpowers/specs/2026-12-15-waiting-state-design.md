# Waiting state, timed re-checks and human gates — design

Backlog T-1 (docs/backlog.md #1), settling Hopback decision D-2. Status: awaiting approval.

## Intent

Real playbooks run on time and on other people: act, wait for someone, resume on their reply or on a deadline, escalate if neither comes. Today a rule is a single pass. `assign` sets the assignee and the executor keeps running; the builder requires every branch to end on `assign`. Nothing re-evaluates a task as time passes, and a rule cannot say "do A, hand to a human to approve, then do B".

This design adds one mechanism, a rule step that **pauses a run and resumes it later**. The same mechanism covers three needs: waiting on a person's reply, waiting for a date (dunning ladders, chase-if-no-reply), and a mid-flow human gate (D-2).

## Goals

- A rule can pause at a `wait` step and later continue from the next step, with the outcome available to the steps that follow.
- A waiting task is visible: a "Waiting" column, with who is waited on and when it is due.
- A wait ends in one of three ways: a relevant reply on the source, a human clicking "done waiting", or the timer running out.
- A dunning ladder (chase at +31d, again at +61d, then hand to a human) is expressible with existing steps plus `wait`, with no new ladder syntax.
- Waits survive restarts.

## Non-goals

- Type-level SLA clocks (escalate at 25/50/75/100% of a type's SLA). A thin declarative layer that could sit on top of `wait` later. Not built here.
- The overdue-invoice ledger source (Xero/QuickBooks) and extension `config` storage. The dunning rule is a test fixture against a stub. The real source is its own task.
- Business-day or calendar-aware durations; notifications and email digests; a loop or repeat step; editing a wait's due date from the board.
- Offering "re-run this waiting task on the new rule" after a rule edit.

## Anti-goals

- A second pause model. If a later feature needs to suspend a run, it uses `wait`.
- A wait that silently never ends: every wait is bounded by a timer or by an explicit human action, and the board always shows how it ends.
- Mid-wait rule edits changing what an in-flight task does.

## Constraints

- `src/orchestrator.ts` is the only module that changes a task's state; the executor stays free of task-state writes. It returns "suspended" and the orchestrator persists it.
- All SQL lives in `src/repo/`; the table goes in `src/db/migrations.ts`.
- At execution time AI steps remain the only non-deterministic part. `wait` is deterministic.
- Tests use stub providers and an injectable clock; none touches a network or sleeps.

## Approaches considered

- **A. Wake means restart.** `waiting` state plus `wake_at`; a tick re-runs the rule from the top via the reopen path. Smallest, but rules must be safe to run twice, there is no "do A, wait, do B", and D-2 is unsolved.
- **B. Real pause and resume.** *Chosen.* A `wait` step saves a cursor and context and resumes after the step. One mechanism for gates, replies and timers. Largest change: the executor becomes resumable.
- **C. SLA clocks on the type.** Declarative thresholds firing fixed actions. Cannot express chase, wait, chase again, and is a second clock model. Possible later layer on B.

## Design

### The `wait` step

Added to the `RuleDefinitionSchema` step union:

```
wait {
  id, output,                  // output: context key that receives the outcome
  who: string,                 // label shown on the board, templated like other text, e.g. "{{customer_name}}"
  until?: { after: "3d" } | { deadlineOffset: "+31d" },
  endsOn: ("reply" | "human")[],  // may be empty: timer only
  note?: string                // shown on the card
}
```

- At least one of `until` or `endsOn` containing `human` must be present, so every wait can end.
- Durations are `<n>m|h|d` in plain elapsed time.
- `deadlineOffset` is relative to `task.deadline`. If the task has no deadline when the step runs, the run fails with a clear message (the task goes to `failed` like any rule error). It never silently becomes "wait forever" or "wake now".
- Outcome is written to `context[output]` as `replied`, `done` or `timed_out`. A `branch` on `output` reacts to it with no changes to `branch`.
- `wait` is a mid-flow step. The rule must still end every branch on `assign` after its waits; the builder's existing rule is unchanged.

### Suspension and resume

- `runSteps` returns early when it reaches a `wait`, with a **suspension**: a cursor (the path of step indices down through `branch` cases and `call_rule` bodies, plus the `call_rule` stack keys), the context so far, the step log so far, and the pinned rule version.
- The orchestrator persists it in a new table `task_waits` (one live row per task): `task_id, rule_id, cursor, context, log, who, note, wake_at (nullable), ends_on, started_at`. Then it sets task state `waiting` (new `TaskState`).
- Resume loads the pinned rule by id (not "latest"), walks the cursor, writes the outcome to context, and continues from the step after the `wait`. Steps before it never re-run. A resumed run may suspend again at a later `wait`.
- A run that finishes after resuming ends the way any run does: assignee, handoff and agent task come from its `assign` step.
- A rule edit, activation, type merge or rename while a task waits does not touch its wait. Re-triage skips `waiting` tasks until they resume.
- Rule versions are immutable and retained, so the pinned id always loads. If it cannot load, the task fails with that message.

### Ending a wait

Whatever ends it first wins; ending is an atomic claim (delete the `task_waits` row inside one transaction, and resume only if the delete removed a row), so a timer tick and a human click cannot both resume the task.

1. **Timer.** A tick in `src/main.ts` runs every 60 seconds and on startup, finds rows with `wake_at <= now`, and resumes each with `timed_out`, through the existing concurrency limit. Because waits are in the database, waits that came due while the app was down wake at the next start.
2. **Reply.** If `endsOn` includes `reply`, a source change on the task runs the existing relevance check (`assessReopenRelevance`). Relevant resumes as `replied` with the task's content refreshed; irrelevant keeps waiting. If `endsOn` lacks `reply`, source changes are recorded but do not resume or reopen the task.
3. **Human.** If `endsOn` includes `human`, `POST /api/tasks/:id/wait/resume` resumes as `done`. A person may also complete or dismiss the task outright; that deletes the wait.

A failure during resume puts the task in `failed` with the error, as for any run.

### Human gate (D-2)

A gate is `wait { endsOn: ["human"], no until }`. A draft handoff prepared by a step before the wait stays editable while the task waits, using T-2's per-draft edit and send routes. Sending a draft that completes its task also deletes the wait. A rule that wants "send, then continue" can do so with a gate whose outcome branch runs further steps.

### Audit

New audit kinds: `wait_started` (who, wake_at, endsOn), `wait_resumed` (outcome, actor: timer | source | human). A wait that is deleted by completion or dismissal records `wait_cancelled`.

### Board

- New lane "Waiting", placed between "Running itself" and "Settled" in `src/client/columns.ts` (the board is four lanes: Needs you, Running itself, Waiting, Settled).
- A card shows `waiting on <who> · due in 3d` or `waiting on <who>` for a human-only gate; a past-due wait (tick has not yet run, or the resume failed) shows as overdue.
- Task detail shows the wait: who, note, due time, what can end it, and a "Done waiting" button when `human` is allowed.

### Builder and validation

- The builder prompt learns `wait`, with the dunning ladder as a worked example and the rule that every wait must be bounded.
- Rule validation rejects a `wait` with neither `until` nor `human`, a malformed duration, a duplicate `output`, and an unknown `endsOn` value. `deadlineOffset` is always accepted at validation, because whether a task has a deadline is only known at run time (where it fails, per above).

## What is left to the builder

- Exact cursor encoding, column names and migration number.
- Tick scheduling details (single `setInterval`, overlap guard), and clock injection for tests.
- Wording of messages and card layout, within the existing Modernist CSS (check `modernist.css` before adding anything).
- Whether `call_rule` suspension needs cursor entries per rule frame; the stack keys already exist in `RunState`.

## Calls made without you (check these)

- Plain elapsed durations, not business days.
- Missing deadline for `deadlineOffset` fails the task instead of choosing a default.
- Re-triage skips waiting tasks.
- Source changes on a wait that doesn't list `reply` are ignored for resuming.
- 60-second tick; waits that came due while the app was down wake at start.
- The "Waiting" column sits before "Assigned to human".

## Testing

Executor: suspend at a top-level wait, inside a branch case, and inside a `call_rule`; resume continues at the right step; dunning ladder fixture runs end to end with an injected clock. Orchestrator: atomic claim (timer and human racing), reply relevance both ways, pinned version after a rule edit, restart recovery, cancel on complete/dismiss. API and client: resume route, board column and card, Done-waiting button. Builder: validation rejects each bad wait.
