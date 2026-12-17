# Named assignees

**Status:** short design, awaiting approval. Backlog item 5 (T-5). Builds on `2026-10-06-roster-design.md`.

## Intent

`assign` only says `ai` or `human`. In a small firm "human" means a specific person or outside party (the accountant, a VA). The roster shipped; this connects it to assignment.

## Decisions (the developer's)

- A rule step names a **fixed roster person** as the type's default assignee.
- A task can **override** that default when it already says who: a source-reported participant with role `assignee` (e.g. a GitHub issue assigned to `github:sam`) that resolves to a roster person wins over the rule's default. Structured data only; no AI reading free text.

## Approaches considered

1. **`assignee_person_id` column on tasks (chosen).** `assignee` stays `ai|human`, so the state machine, chains, board columns and handoff are untouched.
2. Participants only: no new column, but ownership becomes a join on every read, and source rows can't be removed so a hand override can't replace them.
3. Make `assignee` a richer value (`person:<id>`): uniform, but touches ~30 comparisons against `"human"`. Too risky for this size.

## Design

- **Schema:** `ALTER TABLE tasks ADD COLUMN assignee_person_id TEXT REFERENCES people(id) ON DELETE SET NULL`. `Task` gains `assigneePersonId: string | null`.
- **Rule:** `AssignStep` gains `person?: string` (roster person id), valid only with `to: "human"`; rejected with `to: "ai"`. The rule builder prompt and validation learn the field. A step whose person no longer exists is flagged as a warning on the rule (not a hard failure at run time).
- **Resolution** (in the executor's `assign` case, result carried out through the existing `RunResult`): for `to: "human"`, pick the first source `assignee` participant (source order) whose identity resolves to a roster person; else `step.person` if it still exists; else null (unnamed human, as today). An `assignee` participant not in the roster is ignored, so the default applies, and the drawer offers the existing "Add to roster".
- **Persistence:** only `src/orchestrator.ts` writes it, together with `state`/`assignee`, in the same `updateTask`. Re-runs and chain resumes recompute it; a manual choice (below) is not overwritten by a later resume of the same run.
- **Manual override (new):** `POST /api/tasks/:id/assignee {personId | null}` via an orchestrator method, only for tasks in `assigned_human` (not `waiting`: a resumed run would recompute and overwrite it). Audited like other state changes.
- **UI:** board card and drawer show the person's name (org in the drawer); the drawer gets an "Assign to…" picker over the roster; the assign step editor gets a person picker (human only). Follows `modernist.css` conventions; no new CSS invented.
- **Chains:** a spawned child runs its own rule, so it resolves its own assignee. The parent's assignee is not inherited.

## Non-goals

- AI-picked or free-text assignees; "whoever sent it" lookups; org-level (rather than person) assignees; waiting-on-a-person (separate spec).
- Notifying the assignee, or filtering the board by person.

## Left to the builder

Exact warning surface for a deleted default person; picker component reuse from the People screen; test layout. Tests use stub providers and in-memory DB per project convention.

## Open question for the developer

The backlog says "a specific person or org". This design names **a person**, who belongs to an org. Naming an org with no person is not supported. Say if you need that.
