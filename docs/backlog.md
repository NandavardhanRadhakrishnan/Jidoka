# Backlog

What is still unbuilt, roughly in the order to pick it up. Finished work lives in git history and in `docs/superpowers/specs/`; when an item ships, delete it here rather than marking it done.

Last updated: 2026-10-06.

Size key: **S** = a bounded build, no design questions · **M** = one focused design session, then build · **L** = a full brainstorm before anything is written.

## Next up

### 1. Waiting state, scheduled re-checks, SLAs and escalation — L — built

Built 2026-12-15: spec `docs/superpowers/specs/2026-12-15-waiting-state-design.md`, plan `docs/superpowers/plans/2026-12-15-waiting-state.md`. The original problem statement follows.

Real playbooks run on time and on other people: act, wait for someone, resume on their reply or on a deadline, escalate if neither comes. Jidoka today handles each item in a single pass.

The `wait` step covers the waiting state, timers and the dunning ladder. Not built: type-level SLA clocks (escalate at 25/50/75/100%), a layer that could sit on top of `wait`.

Evidence: `reports/Office work task types and playbooks.md`, section "Real playbooks run on clocks, approvals and other people".

### 2. Approve-then-send handoff — M — built

Built 2026-12-15: spec `docs/superpowers/specs/2026-12-15-approve-then-send-design.md`, plan `docs/superpowers/plans/2026-12-15-approve-then-send.md`. The original problem statement follows.

A draft handoff gets a **Send** button whose click executes the MCP write Jidoka prepared — per-execution approval for external sends and anything that moves money. This adds to activation-time write-tool approval; it does not replace it. Open questions: the draft must carry a ready-to-run tool call with arguments; editing the draft must update those arguments; the call needs re-validating at click time in case the thread moved on.

Evidence: draft-then-human-approves is the default across surveyed products; only 20% of executives trust agents with financial transactions (PwC).

### 3. Agentic rule regeneration + replay testing — L

- **Agentic regeneration.** Describe only what's wrong with a rule, and a tool-using agent fetches the current rule and its hints and patches just the affected steps. Spec: `docs/superpowers/specs/2026-09-25-agentic-rule-regeneration-design.md` (not built). The 2026-10-04 live GitHub test showed why: a one-shot rebuild copies the old rule nearly verbatim.
- **Replay testing.** Before activating a new rule version, replay the last N real tasks of that type and diff the outcomes against the current version. Needs a dry-run mode for the executor (stub writes; decide whether reads hit live systems). Every serious competitor gates releases this way (Intercom Fin Simulations, Decagon, Sierra, Agentforce Testing Center).

### 4. Bulk type discovery + starter types — L

Types are discovered one task at a time and the registry starts empty. Competitors cluster recent history up front (Front scans 10k conversations, Help Scout proposes 8–15 topics, UiPath shows 30 clusters) and ship template galleries. Setup cost is the biggest small-business adoption barrier in the research. Includes a starter list of common types (payment chase, quote request, status inquiry, meeting request, invoice to file). Open questions: sources only poll forward today, so history needs a backfill path in the source interface; clustering cost; reviewing ~20 proposed types at once.

### 5. Named assignees — built

The `assign` step takes an optional roster `person` (human only); a source-reported `assignee` participant on the roster overrides it; the drawer can reassign by hand. Design: `docs/superpowers/specs/2026-12-16-named-assignees-design.md`. Deferred: org-only assignees (no named person), AI or free-text assignees ("pass this to Sam" in a body), notifying the assignee, filtering the board by person, reassigning a task that is `waiting`.

### 6. Per-type stats — S build, needs a UI design first

Per-type counts (done, failed, reassigned, reopened, share handled by AI vs a human) on the type's detail screen. The audit log already records the data. Agree the UI before building.

### 7. Outcome signal back into learning — L

Human overrides, reassignments and reopens aren't fed back anywhere. Decide what counts as a signal and whether it updates hints, triage examples, or prompts a rule regeneration.

### 8. Task decomposition — decision needed (entry point (c) built as task chains)

Break one big task into several smaller ones. Three entry points, undecided:
- (a) offer "break into smaller tasks" as an alternative to skipping onboarding;
- (b) a standalone chat box where you describe how to split;
- (c) a rule step that creates child tasks with their own assignees and states — the shape real playbooks use (employee onboarding spawns IT, facilities and payroll tasks; procurement runs legal, finance and security approvals in parallel). `call_rule` is synchronous and creates no tasks today.

Built 2026-12-16 as task chains: spec `docs/superpowers/specs/2026-12-16-task-chains-design.md`. A `spawn` step creates a child of an existing type and parks the parent on it, one step at a time, reusing the `wait` machinery. Deferred (spec non-goals): parallel fan-out (the procurement approvals shape), rollback when a chain is abandoned, editing a running chain, copying files from child to parent. Entry points (a) and (b) are still undecided.

### 9. First-run setup — M

Jidoka has no first-run flow. "Onboarding" in the code means *type* onboarding; this item is the app's own setup on first launch. Requirements collected so far:

- **Your org.** The user names their org and adds its email domains. The roster creates a home org ("My org") at startup as a fallback, and setup should fill it in rather than create a second org. The home-org flag never moves: it is the future multiplayer workspace.
- **Who you are.** The user sets their display name on the "Me" person and confirms its identities (`email:…`, `github:…`). Identities resolved from connected extensions (`getIdentity`) are added to "Me" automatically; setup shows them and lets the user add any that no extension reports.
- **Domain suggestion.** When "Me" has an email identity on a non-public domain, offer to add that domain to the home org, one click and never automatic.
- **Sample data.** A sample-data extension replaces the removed sample-folder source, so a fresh install has tasks to try without credentials (the `samples/` folder holds its data).

Source: the roster brainstorm (spec to follow under `docs/superpowers/specs/`).

## Small follow-ups — S

- **Task chain polish** (from the final reviews; none corrupts data):
  - Skipping or abandoning a chain has no confirm step beyond `window.confirm`, and a skip that returns a warning shows nothing.
  - Saving a chain as a type: retrying after a write-tool acknowledgement error creates extra rule versions, and the typed description is ignored when clicking *Use this chain*.
  - A spawn inside a called rule can miss the required-note check; compose prompts interpolate the task text undelimited and uncapped.
  - The chain editor does not hint when no steps are ticked, shows `(unknown type)` if the type list fails to load, and has no component tests.
- **Task chains: deferred** (from the whole-branch review, after the fix wave):
  - M3: after Abandon, a later reply on the thread can re-run the chain (a dismissed task is re-triaged on change).
  - M6: the chain stepper shows the active rule version, not the pinned one (and its `kind` for a one-off whose type also has a chain).
  - M8: merging or deleting a type does not follow or validate `spawn.taskType` references in other types' rules.
  - M9: progress `total` counts spawn steps in every branch case, not just the path taken.
  - A follow-up reply on a DONE chain parent re-runs every step as new attempts (product decision needed).
  - A child stuck in `processing`/`assigned_ai` after a crash strands its parent; there is no startup recovery.
  - A one-off chain parent with no type drops source changes (the reopen flow needs a type).
  - Skip awaits the resumed run, so a long agent step holds the HTTP request open.
  - Chain confirms (Skip warning, Abandon) use `window.confirm`; replace when the client moves to Tauri.
  - The typed description is ignored by *Use this chain*.
  - SpawnFields has no nested-output (`pass` of a sub-key) support yet.
  - Redrafting a chain overwrites the person's edits without warning.

- **Real overdue-invoice ledger source.** The dunning ladder is only a test fixture against a stub; the Xero/QuickBooks source and extension `config` storage (per-install thresholds like days overdue) are still unbuilt.
- **Waiting-state edge cases** (from the final review of the `wait` step; none corrupts data, all are narrow):
  - `skipOnboarding`, `reopenTask`, `confirmTaskType` and `resolveDuplicate(false)` can move a waiting task without cancelling its wait; the UI doesn't offer them in that state, only the API does. Call `cancelWait` or reject.
  - A relevant reply that arrives while a draft is being sent, or while another ender is claiming the wait, is not acted on or audited; the wait then ends by timer or by a person.
  - `settleRun` should stand down if the task is no longer `processing` (a person completing a task during a resumed run is overwritten; a resumed run that re-suspends can revive a wait on a completed task).
  - A crash mid-resume leaves the task in `processing` with no wait row; there is no startup recovery for `processing` tasks.
  - A bad `task.deadline` or a huge duration fails with a bare `RangeError`; throw a clear message (`src/rule/duration.ts`).
  - Wait outputs that collide with other steps' outputs or reserved context keys (`wait`, `handoff`, `ruleLog`, `error`) are not flagged by `validateReferences`.
  - `wakeDueWaits` resumes due waits one at a time; resume in parallel up to the agent concurrency limit.
  - The rule editor gives no inline hint when a `wait` can never end (the server rejects it at save); `insertWait` stamps `started_at` from the wall clock, not `deps.now`.
- **Sort lanes by priority.** Lanes are ordered newest first; priority doesn't affect order.
- **Audit log viewer.** `GET /api/audit?taskId=` exists; there is no screen for it.
- **Un-dismiss.** A wrongly dismissed task has no "re-triage" button; it only comes back if its source item changes.
- **Rule editing UI.** Types can be merged from the UI, but a rule can only be changed by rebuilding it from a description or editing steps one by one in the step list.
- **`agentTask` authoring.** An assign-to-AI step's `agentTask` can't be produced by the rule builder or the step editor; it has to be posted to the rules API by hand.
- **Settings "restart" message.** Shown after every save, but the audit retention field takes effect without a restart.
- **AI worker gaps.** Reopening a task doesn't re-trigger the `assigned_ai` worker; no mid-run cancellation; no retry policy.

## Platform and hygiene

- **Tauri packaging.** The client is expected to move to a Tauri desktop shell; keep "open in a new window" behind one helper.
- **API-key execution path** is unit-tested only, never run live (deliberately deferred).
- **Agent sessions inherit Jidoka's working directory.** The Agent SDK takes a `cwd`; set it per task so a review session doesn't see this repo.
- **cwd-relative paths.** `dbPath` and `extensionsDir` resolve against the launch directory, not the executable's location. Startup logs the resolved paths; a real fix is deferred.

## Extension system

- **`config` has no storage.** The manifest schema validates `config`, but nothing persists per-install values. Needed by item 1's ledger source.
- **Authors can't import Jidoka's types.** `ExtensionSourceDeps` is exported from `src/sources/types.ts`, but a third-party `source.ts` can't import it; needs a type entry point plus docs for the `createSource` / `getIdentity` contract.
- **No pruning.** Deleting an extension folder by hand leaves its DB row behind.
- **`expectedMcpServer` matching** against configured MCP servers is unbuilt; installing an MCP server from inside Jidoka is a separate quality-of-life item.
- **Abandoned drafts leak.** The generator's pending-drafts registry has no TTL; an abandoned draft keeps its temp dir and reserves its id.
- **No timeout on generate/fix.** A long generation has no client- or server-side timeout.
- **Generated code runs before review.** `createSource()` and top-level statements run in-process during the generator's shape check, before the draft is shown.
- **Minor:** invalid extensions show a blank name; the API key input isn't masked; a credential whose auth mode no longer matches the manifest is only detected by `getToken()`; the `jidoka-ext-cache` temp dir is never swept; the PKCE pending-connect map has no TTL.

## Theming follow-ups

- **Visual theme editor.** Appearance edits tokens as text; color pickers and live previews would be friendlier.
- **Web font loading.** Only Archivo is bundled; a theme naming another font family renders it only if installed. Loading web fonts needs a policy (bundled, or fetched).
- **Dark-mode auto-switch.** Follow the OS `prefers-color-scheme` by picking a light or dark theme automatically.
- **Tauri persistence.** The active theme lives in the server settings; decide how the desktop shell stores and applies it.
- **Theme sharing.** Import and export are file-based; a shared gallery is an open idea.
- **No visual pass on all screens.** The three themes were never checked on every screen; needs a manual pass or browser automation.
- **Modernist primary button contrast.** The primary-button pair (bg text on the red accent) is 3.76:1, under the 4.5:1 target for normal text.
- **className lint blind spot.** `themeLint` does not catch undefined classNames built from non-literal parts mixed with literals.
- **Other lint blind spots.** Fixed line-heights, fixed label-column widths and the focus ring `outline: 2px` are not flagged.
- **Unsaved edits are lost** when switching themes in Appearance.
- **`refreshThemeCss` failures are silent.** A failed reload of the theme CSS gives the user no message.
- **`DEFAULT_ID` is duplicated** in `Appearance.tsx` instead of shared with the server-side default.
- **Focus ring invisible on the active theme option.** `.theme-option.active:focus-visible` draws an accent inset ring on an accent background (modernist.css ~851); fix: `outline-color: var(--color-bg)`. Seen in Chrome, Modernist and Rounded Soft.
- **Long unbroken text is clipped.** The radius sweep added `overflow: hidden` to `.artifact`, `.out-list` and `.task-card`; long URLs or paths are no longer reachable. Fix: `overflow-wrap: anywhere` on `.artifact .content`, `.out-row-body`, `.task-card .title-btn`.
- **A slow or blocked theme.css is never retried.** If the first-paint link is dropped after 3s, the session stays on Modernist until the user switches theme; `refreshThemeCss` also lets an older success win over a newer failure.
- **README and spec drift.** README says defaults are the `:root` block (now `:where(:root)`) and omits `[` `]` from the balance check and the 400 for bad or over-64 KB bodies; the spec still says the server inlines tokens into the HTML (the build uses a render-blocking `document.write` link). The inline first-paint script needs a CSP hash or nonce under Tauri.
- **Hover tints changed meaning.** Row and nav hovers were 4-8% and are now a uniform 10%; consider a `--hover-tint-subtle` token, and a percent kind for the tint tokens (a `10px` value validates and kills hovers).
- **Settings and schema nits.** `PATCH /api/settings` accepts any `activeThemeId`; `ThemeSchema.id` has no `.min(1)`; Duplicate pins the full token map (use `diffFromDefaults`); export via `<a download>` is fragile in Tauri; the name isn't trimmed after a save; no delete confirmation for a custom theme; the body cap applies after buffering.
- **More lint blind spots.** Named colors, `rgb()`/`hsl()` literals and `border: <n>px` are not flagged; longhand-only borders, outline boxes and inset box-shadow borders escape the missing-radius rule; small filled squares (`.rail-closed-dot`, `.chain-progress .seg`) stay square in Rounded Soft; `.panes`/`.pane-row` CSS is dead.
