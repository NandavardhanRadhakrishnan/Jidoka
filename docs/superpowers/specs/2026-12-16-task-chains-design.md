# Task chains — design

Backlog T-10 (spec) and T-9 (build); settles Hopback decision D-1 and feedback F-1/F-2. Status: awaiting approval. Mockups: the Claude Design canvas "Jidoka task chains" (https://claude.ai/artifact/3xZbNedCKJEUkcteyPgL66, private; five artboards: board, parent task detail, onboarding proposal, save choice, new-task chain path).

## Intent

Some work is not one task of one type. "Quote for a customer" is a quote request, then a contract draft once they accept, then an invoice filed. Each of those already exists as a type with its own rule. A **chain** runs existing types in sequence: Jidoka creates task 1, and when it is done creates task 2, and so on, passing what each step produced to the next. A chain is needed in two situations: triage sees an item that no single type fits but several existing types together would handle, and a person wants to describe a multi-step job by hand.

## Goals

- A rule can contain `spawn` steps: create one child task of an existing type, wait until it is done, carry its result forward.
- Two entry points (F-2): (1) the type onboarding page, reached only when triage found no matching type, where triage may propose a chain and the user can accept, edit, describe their own, or fall back to a new type; (2) the new-task dialog, where the user describes a chain directly.
- On save the user chooses **permanent** (the chain becomes the type's rule) or **one-off** (this task only). A one-off chain can be promoted later.
- A chain that breaks stops and asks; nothing continues on its own after a failure.
- Each step can use what earlier steps produced.
- The board shows the parent with progress and each child as an ordinary card tagged with its parent.

## Non-goals

- Parallel fan-out (legal, finance and security running at once). Chains are sequential. A later `spawn` over a list could add it.
- Rolling back finished steps when a chain is abandoned.
- Editing a running chain's definition.
- Copying files or attachments between tasks; a result carries text and links to the child's drafts.
- Chains of chains authored visually; the rule editor shows the steps as it shows any rule.

## Anti-goals

- Chains that run on triage's guess alone. A composed chain is only ever proposed.
- A second pause or suspend model. `spawn` reuses the `wait` machinery.
- A chain that quietly skips a failed step and goes on.
- Orphaned work: a later step's task must not exist until its turn.

## Constraints

- `src/orchestrator.ts` is the only module that changes task state; the executor stays free of task-state writes and returns a suspension, as for `wait`.
- All SQL in `src/repo/`; tables and columns in `src/db/migrations.ts`.
- Every LLM call goes through `AiProvider`; AI steps stay the only non-deterministic part of execution. `spawn` is deterministic.
- Tests use stub providers and an injected clock; none touches a network.
- Single user. Client changes follow `modernist.css`; check it before adding CSS. The client will move to Tauri, so nothing browser-tab specific.

## Approaches considered

- **A. Chain is a rule of `spawn` steps.** *Chosen.* One mechanism for both entry points. Permanent and one-off differ only in who owns the rule. Reuses versioning, the rule editor, the builder, branching on a child's outcome, and `wait`'s persistence.
- **B. Separate chain entity.** A `chains` table with its own runner and editor. Clear model, but a second definition format and a second pause model, which the waiting-state spec forbids.
- **C. A queue of tasks with `next` links.** Tasks point at their successor; completing one starts the next. Simple, but no place for branching, per-step wiring or the failure choices, and it cannot express "chain as a type's rule".

## Design

### The `spawn` step

Added to the `RuleDefinitionSchema` step union:

```
spawn {
  id, output,                 // output: context key under `chain` that receives the step's result
  taskType: string,           // an existing type id (the editor shows its name)
  title?: string,             // templated; default "<type name>: <parent title>"
  brief?: string,             // templated; extra instruction for this child
  pass?: string[]             // earlier `output` keys whose results go to this child; default: all earlier results
}
```

- Running a `spawn` creates the child, then suspends the parent exactly as `wait` does, with an end condition of "the child reached a final state". It reuses `task_waits`, adding `child_task_id`. The step's `who` for the board is the child's title.
- On resume the child's result is written to `context.chain[output]` and the run continues at the next step. A later step, including an `ai` step, reads it with the usual `{{chain.<output>.note}}` templates.
- A `branch` can react to a spawn's outcome (`done` or `skipped`) with no changes to `branch`.
- Only types with an **active rule** may be named. A type without a rule would drop the child to a human with nothing to run.
- The rule must still end every branch on `assign`. For a chain the last step is normally an `assign` to the parent's human or an AI no-op that closes it; the builder prompt gets a worked example.

### Children

- A child is an ordinary task: its type is fixed to the step's type, so it **skips triage and dedup** and goes straight to that type's rule. It gets its own assignee and states from that rule. A child that waits (a dunning ladder) simply keeps the parent waiting longer.
- Stored as `tasks.parent_id` (nullable) and `tasks.chain_step` (JSON: `{stepId, index, total, attempt}`). `sourceId: "chain"`, `externalId: "<parentId>:<stepId>:<attempt>"`, so a crash between creating the child and saving the wait cannot create it twice; the create and the wait row are one transaction.
- A child receives: title (templated), body (the step `brief` if given, else the parent's body), `context.parent` (parent id and step id) and `context.chain` (the results selected by `pass`). Its rule is not edited; the context and body carry what it needs.
- Reassigning a child to someone else has no effect on the chain. Only a final state counts.
- Reopening a finished child never rewinds the parent; it is audited.
- Merging a child into a duplicate repoints the link (`repointTask`) and counts as the child ending in `done` only if the target is done; otherwise the chain stops (below).

### Handoff between steps

- **Result.** When a child ends `done`, `context.chain[output]` becomes `{ status: "done", note, outputs, drafts }`: its `completionNote`, the keys its own rule steps wrote (internal keys such as `wait`, `urgency`, `priorityOverride` excluded), and links to its drafts (ids, not copies). A skipped step is `{ status: "skipped" }`.
- **Required notes.** Chain validation marks a step `needsResult` when any later step's templates or `pass` use its output. Completing a human-assigned child with `needsResult` requires a non-empty note: the complete route answers 400 without one, and the dialog says "Step 3 will use this". Otherwise the note stays optional.
- **AI children** produce their result from their step outputs, so no note is needed.
- The result is a snapshot at completion. Later edits to the child do not change it.

### Failure, skip and abandon

A child ends badly when it becomes `failed`, `dismissed`, or is deleted by a merge into a task that is not done. The wait row stays, marked stopped, and the parent moves to a new state `chain_stopped` in the **Needs you** lane, showing "Step 2 of 3 failed: Order laptop" and the reason. Three actions, each a route:

- **Retry step** creates a new child for the same step (`attempt + 1`). The failed one stays as history.
- **Skip step** resumes with outcome `skipped` and `{ status: "skipped" }` as the result. A step later chain steps need (`needsResult`) warns before skipping.
- **Abandon chain** ends the parent (state `dismissed`, audited as `chain_abandoned`). Unstarted steps are never created. Finished and in-flight children are left alone; nothing rolls back.

Completing or dismissing the parent by hand cancels the chain the same way. A parent whose run fails in its own steps goes to `failed` as today.

### Storage: permanent and one-off

- **Permanent.** The chain is the type's rule: a normal rule row, versioned, editable in the rule editor, activated by the existing path. The type is the one triage proposed (renamed as the user likes).
- **One-off.** The same rule definition is saved as a rule row with `type_id` null and a new `owner_task_id`. It never appears under any type. The parent task has `chain_rule_id`, and the executor and resume use it in place of the type's active rule. The pin-by-rule-id behavior from the waiting-state work then applies unchanged.
- **Promote.** "Save as type…" on the parent detail moves the rule to a type: create or choose a type, set `type_id`, clear `owner_task_id`, activate. The finished parent keeps its history.
- When the user picks one-off on onboarding, the type triage proposed is removed and the task has no type.

### Entry 1: onboarding proposes a chain

- Triage is unchanged for matches, ambiguity and not-relevant. When it returns `new_type`, a **second call** (`composeProposal`, through `AiProvider`) asks whether the item could be handled as a sequence of existing active types. Only `new_type` pays for it. It returns an ordered list of types with a reason each, or null. Prompt and parse live next to the triage code, not in `ai/`.
- The proposal is stored on the task (`context.chainProposal`). The task still lands in `needs_onboarding`; nothing runs.
- Step 1 of the onboarding page (type review) shows the proposal above the type fields: ordered, tickable, reorderable steps, an "add a type" row, a free-text box to describe the chain instead, and three buttons: **Use this chain**, **Review as rule**, **No, it's a new type**. Choosing "new type" drops the proposal and continues as today. With no proposal the page is exactly as it is now.
- **Use this chain** builds the rule deterministically from the ticked types (no builder agent). Typed descriptions go to the builder agent, which now knows `spawn`, and the user reviews the resulting rule before anything is saved. Then the save dialog asks permanent or just this task, then runs.
- Skip behaves as today (a human, no rule).

### Entry 2: new task, "Several steps"

- The new-task dialog gets a switch: **One task** (today's dialog, through triage) or **Several steps**. The label is a placeholder the user chose to reword; copy is not fixed by this spec.
- Several steps: title, a description box, and a proposed step list, drafted from the description by the builder agent and editable. **Review & run** shows the rule for review, then the save dialog, then creates the parent task (no triage, no type, `sourceId: "manual"`) and runs it.

### Chain safety

- **Loops.** Activating a rule or saving a one-off checks the graph of types that spawn types; a cycle is rejected with its path. A runtime depth cap of 5 nested parents is a backstop and fails the run clearly.
- **Re-triage** skips parents whose task is waiting or stopped, as for any waiting task; children have fixed types and are not re-triaged.
- **Restart.** The ticker that wakes timed waits also resumes any chain wait whose child is already in a final state, so a missed hook does not strand a parent.
- **One live step.** A parent has one live wait row, so at most one child is in flight per chain.

### Board and detail

- Parent in a running chain: the **Waiting** lane, progress bar (done, current, remaining), "waiting on <child title> · step 2 of 3", the type or "one-off chain".
- Parent in `chain_stopped`: the **Needs you** lane (`LANE_OF` gains the new state), with Retry, Skip and Abandon on the card and detail.
- Child: a normal card in whatever lane its state puts it, with a "part of <parent> · step 2 of 3" tag that links to the parent.
- Parent detail: the vertical stepper from the mockup (done, failed, not started), each step linking to its child, the stop banner, and "Save as type…" for a one-off.
- New audit kinds: `chain_started`, `chain_step_started`, `chain_step_done`, `chain_step_stopped`, `chain_step_retried`, `chain_step_skipped`, `chain_abandoned`, `chain_promoted`.

### Builder and validation

- The builder prompt learns `spawn` and the chain shape, with the quote-to-contract chain as the worked example, and tells the agent to prefer tickable existing types over inventing steps.
- Validation rejects: a `taskType` that does not exist or has no active rule, a duplicate `output`, a `pass` naming a later or unknown output, and a type cycle. A chain with no `spawn` is just a rule.

## What is left to the builder

- Exact column names, migration number, `chain_step` and cursor encoding, and the `chain_stopped` wait-row marker.
- Route shapes (`/api/chains` for entry 2, `/api/tasks/:id/chain/{retry,skip,abandon}`, promote), within the style of `src/api/server.ts`.
- The composition prompt, its parse, and where its stub lives in tests.
- Whether the one-off rule column is `owner_task_id` or a flag plus a join.
- How the rule editor lays out a `spawn` step; card and stepper CSS reuse `modernist.css` only.

## Calls made without you (check these)

- Abandon ends the parent as `dismissed`, not `failed` (it was a human choice, not an error); its label reads "not relevant" on the board, which may want a better word.
- Only types with an active rule can be chain steps.
- A second AI call for composition, only after `new_type`, rather than adding an outcome to the triage prompt.
- Reopening a finished child does not rewind the parent.
- A child's result carries its completion note, step outputs and draft ids; no files are copied.
- The chain stops on a child that is `dismissed` or merged away as well as `failed`.
- A runtime depth cap of 5.
- Merge-as-duplicate counts as done only if the target is done.

## Testing

Executor: a `spawn` suspends, resumes with the result at the right step, and works inside a `branch` case and a `call_rule`. Orchestrator: child creation is idempotent and transactional; a three-step chain runs end to end with stub providers, each step receiving earlier results; a failed child stops the parent; retry makes attempt 2; skip and abandon behave as above; a required note is enforced and an unrequired one is not; the ticker resumes a parent whose child finished while the app was down; a cycle is rejected; completing the parent cancels the chain. Triage: `composeProposal` runs only after `new_type`, a null result leaves onboarding unchanged, and nothing runs before confirmation. One-off: the rule row has no type, promotion attaches it. API and client: the new routes, the onboarding proposal block, the new-task switch, the board tags and progress bar, and the stopped-chain actions.
