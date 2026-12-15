# Approve-then-send handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A draft handoff target can carry a prepared MCP write that a human edits, confirms and sends once; a successful send completes the task.

**Architecture:** The `draft` target gains an optional `send` block (`{server, tool, input, bodyField}`) that the executor renders but never calls. Two new routes on the existing handoff router edit the draft and send it. The send re-validates against the live tool list, flips a `sending` flag synchronously before the await (single-use guard), calls `callTool`, records the result on the stored target and completes the task via `completeTask`.

**Tech Stack:** Bun, TypeScript, Hono, bun:sqlite, Zod 4, React; `bun test`, `bun run typecheck`.

**Spec:** `docs/superpowers/specs/2026-12-15-approve-then-send-design.md`

## Global Constraints

- Bun is the only runtime; no new dependencies (there is no JSON-schema validator installed — do not add one).
- All SQL stays in `src/repo/`; only `src/orchestrator.ts` changes a task's state (use `completeTask`, never set `state: "done"` elsewhere).
- Tests use stub `callTool`/`listTools`; no network.
- The server never accepts a tool call from the client; it runs only the `send` stored on the task's own handoff, found by draft `label` (same rule as `run-command`).
- Tool names are `${server}${TOOL_SEPARATOR}${tool}` (`src/mcp/names`).
- `bun run typecheck` must stay clean.
- CSS: reuse `src/client/modernist.css` tokens/classes; check the design-system source memory before adding any new CSS.

## Review Focus

- Two simultaneous POSTs to send: exactly one `callTool`, the other gets 409.
- A draft whose rendered content is empty is dropped by `resolveHandoff`; its `send` must disappear with it (no orphan send).
- Edit refused after `sent`/`sending`; edit of a draft with no `send` block is refused (404/400), not silently stored.
- Send on a task whose rule is still `draft` (never activated) is refused.
- Failed send stays retryable and leaves the task open; success with two `send` drafts closes only when both are sent.

---

### Task 1: Schema, executor resolution, write-tool collection

**Files:**
- Modify: `src/domain/rule.ts:52-62` (HandoffTargetSchema)
- Modify: `src/rule/executor.ts:80-124` (ResolvedHandoffTarget, resolveHandoff), `:318` (assign call site)
- Modify: `src/rule/writeTools.ts:12-30` (collectToolNames)
- Test: `tests/rule/handoff.test.ts`, `tests/rule/writeTools.test.ts`

**Interfaces:**
- Produces (domain/rule.ts): `ToolCallSchema = z.object({server: z.string(), tool: z.string(), input: z.record(z.string(), z.unknown())})`, `type ToolCall`. The draft schema gains `send: ToolCallSchema.extend({bodyField: z.string()}).optional()`.
- Produces (executor.ts): `ResolvedSend = ToolCall & { bodyField: string; ruleId: string | null; status: "ready" | "sending" | "sent" | "failed"; sentAt?: string; output?: string; error?: string }`; `ResolvedHandoffTarget` draft variant becomes `{kind:"draft"; label; content; send?: ResolvedSend}`; `resolveHandoff(targets, scope, resumeCommand?, ruleId?: string)`.

- [ ] **Step 1: Write failing tests.** In `tests/rule/handoff.test.ts`: `"a draft with send renders its input and injects the draft text at bodyField"` (template `{{task.metadata.to}}` in `input.to`, content `Hi {{context.name}}`; expect `send` = `{server, tool, input:{to:"a@b.c", body:"Hi Sam"}, bodyField:"body", ruleId:"r1", status:"ready"}`; assert `callTool` stub never called during `execute`); `"a draft with empty content is dropped together with its send"`; `"a draft without send resolves exactly as before"` (no `send` key). In `tests/rule/writeTools.test.ts`: `"collects the send tool of an assign draft, including inside a branch"` (expects `["gmail__reply"]` when that tool lacks `readOnlyHint`, and `[]` when it has `readOnlyHint: true`).
- [ ] **Step 2: Run** `bun test tests/rule/handoff.test.ts tests/rule/writeTools.test.ts` — Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the schema change, `ResolvedSend`, `resolveHandoff` (render `send.input` with `renderInput`; set `input[bodyField] = content`; carry `ruleId`; status `"ready"`), pass `deps.self?.ruleId` at the assign call site, and make `collectToolNames` add `${server}${TOOL_SEPARATOR}${tool}` for each assign `open` draft with `send` (recursion into branches already exists).
- [ ] **Step 4: Run** the same command plus `bun run typecheck` — Expected: PASS, typecheck clean.
- [ ] **Step 5: Commit** `feat(handoff): draft targets can carry a prepared tool call`

### Task 2: Edit and send routes

**Files:**
- Modify: `src/api/handoff.ts` (extend `HandoffDeps`, add two routes)
- Modify: `src/domain/audit.ts` (add audit kinds `"handoff_sent"` and `"handoff_send_failed"` to the kind union; match how it is declared)
- Modify: `src/main.ts:104-108` (pass the new deps)
- Test: `tests/api/handoff.test.ts`

**Interfaces:**
- Consumes: `ResolvedSend`/`ResolvedHandoffTarget` (Task 1); `getRule`, `recordAudit`, `getTask`, `updateTask`, `completeTask(deps: AppDeps, taskId, note?)`, `computeWriteTools`.
- Extends `HandoffDeps` with `appDeps?: AppDeps` (supplies `mcp.listTools`, `mcp.callTool`, `db` for `completeTask`). Send/edit routes return 501 when it is absent.
- Produces: `PUT /api/tasks/:id/handoff/draft` body `{label: string, content: string}` → `{handoff: ResolvedHandoffTarget[]}`; `POST /api/tasks/:id/handoff/send` body `{label: string}` → `{task, handoff}`. Errors: 400 bad body, 404 unknown task/label or draft without `send`, 409 already sending/sent, 422 failed validation (body `{error}`), 502 tool call failed (target stored as `failed`).
- Produces: `validateSendCall(call: ToolCall, tools: ToolSpec[]): string | null` exported from `src/api/handoff.ts` — returns an error message or null; checks the tool `${server}__${tool}` exists in `tools` and every name in `inputSchema.required` is present and not `undefined`/`""` in `call.input` (required-keys only; no full JSON-schema validation).

- [ ] **Step 1: Write failing tests** in `tests/api/handoff.test.ts` (helper builds a task in `assigned_human` with `context.handoff` containing a draft with `send` and `ruleId` of an inserted active rule; stub `listTools`/`callTool` recording calls):
  - `"editing a draft rewrites the body argument and keeps the rest"`
  - `"edit is refused once the draft is sent or sending, and for a draft with no send"`
  - `"send calls the stored tool once with the stored input, marks sent, completes the task"` (assert `callTool` args equal the stored input; task `state === "done"`; completion note contains `gmail__reply`)
  - `"a second send is refused with 409 and the tool is not called again"`
  - `"two simultaneous sends call the tool exactly once"` (`Promise.all` of two requests, `callTool` stub awaits a tick)
  - `"send refuses an unknown tool, a missing required argument, and a rule that was never activated (status draft)"` → 422 each, `callTool` never called, target stays `ready`
  - `"a failing tool leaves the draft failed, the task open, and a retry succeeds"`
  - `"with two send drafts the task closes only after both are sent"`
  - `"a client cannot supply its own call"` (extra `server`/`tool`/`input` in the body are ignored; only `label` is read)
- [ ] **Step 2: Run** `bun test tests/api/handoff.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the routes. Order inside send: find task and draft-with-`send` by `label` → reject if `status` is `sending`/`sent` → `validateSendCall` and rule-not-`draft` check (load via `getRule(db, send.ruleId)`; null `ruleId` or missing rule → 422) → set `status:"sending"` and persist with `updateTask` **before any `await`** (this is the single-use guard; JS is single-threaded) → `await callTool` → persist `sent` (`sentAt`, `output`) or `failed` (`error`) and `recordAudit` (actor `"human"`, `taskId`, `typeId`, `ruleId`, data `{server, tool, label}`) → on success, if no other draft in the handoff has `send.status !== "sent"`, call `completeTask(appDeps, id, "sent via <server>__<tool>")`. Edit route rewrites `content` and `send.input[bodyField]`.
- [ ] **Step 4: Wire** `main.ts` to pass `appDeps: deps`. Run `bun test tests/api/handoff.test.ts && bun run typecheck` — Expected: PASS, clean.
- [ ] **Step 5: Commit** `feat(handoff): edit and send a prepared draft call`

### Task 3: Board UI

**Files:**
- Modify: `src/client/api.ts:58-61` (HandoffTarget draft variant gains `send?: {server; tool; input; bodyField; status; sentAt?; error?}`), add `editDraft(taskId, label, content)` and `sendDraft(taskId, label)` returning the route payloads
- Modify: `src/client/Handoff.tsx`
- Modify: `src/client/modernist.css` only if existing classes cannot express the confirmation panel

**Interfaces:**
- Consumes: the two routes from Task 2. `Handoff` gains optional prop `onTaskChanged?: () => void`, called after a successful send so the caller can refresh the board (find the caller of `<Handoff` and pass its existing refresh function).

- [ ] **Step 1: Implement.** A draft with `send` renders an editable textarea (saves via `editDraft` on blur when changed), a **Send** button, and a confirmation panel listing `server__tool` and the JSON `input` that will go out with **Confirm send** / **Cancel**. States: `ready` (editable), `sending` (disabled, "sending…"), `sent` (read-only, "sent <time>"), `failed` (shows error, Send re-enabled). A draft without `send` keeps the current copy-only row.
- [ ] **Step 2: Verify** `bun run typecheck`; then `bun run dev` and exercise it with the `run` skill/browser tools against a rule whose assign has a draft with `send` and a stub MCP tool (or note plainly if no MCP server is available to drive it). Expected: edit persists across reload, confirm shows the edited body, send marks the task done, double-click sends once.
- [ ] **Step 3: Commit** `feat(client): edit, confirm and send a prepared draft`

### Task 4: Builder prompt, docs and full check

**Files:**
- Modify: `src/rule/builder.ts:~28` (handoff target list) and Rules bullets
- Modify: `docs/backlog.md` (#2: mark built, link spec) and `README.md` only if it documents handoff targets
- Test: `tests/rule/builder.test.ts` if a prompt-content test exists (match its style); otherwise none

- [ ] **Step 1: Add to the builder prompt** the target shape `{ "kind": "draft", "label": "...", "content": "{{context.reply}}", "send": { "server": "<server>", "tool": "<tool>", "input": { ... }, "bodyField": "<argument the draft text fills>" } }` and the rule: use `send` only for a write the human should approve before it runs, and the tool must be one listed as available.
- [ ] **Step 2: Run** `bun test && bun run typecheck && bun run build` — Expected: all pass, executable builds.
- [ ] **Step 3: Update the backlog entry, commit** `feat(rule): builder can prepare approve-then-send drafts`
