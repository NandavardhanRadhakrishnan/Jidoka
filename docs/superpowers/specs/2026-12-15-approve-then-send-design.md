# Approve-then-send handoff (T-2) — design

Status: awaiting approval. Backlog: `docs/backlog.md` #2. Related: D-2 (mid-flow human gate).

## Intent

A rule can prepare an MCP write (reply to an email, post a comment, move money) but not run it. The draft lands in the human's handoff with a **Send** button. The human reviews and optionally edits the draft, confirms, and Jidoka runs the call once. This is per-execution approval, in addition to the activation-time write-tool approval, not a replacement for it.

Why: draft-then-human-approves is the default trust model for external sends and anything that moves money.

## Goals

- A `draft` handoff target can carry a ready-to-run tool call.
- Editing the draft updates the call's arguments, so draft and call cannot drift.
- The call is re-validated at click time and runs at most once on success.
- The stored call is plain data (`{server, tool, input}`) that a later mid-flow gate (D-2) can reuse unchanged.

## Non-goals

- Mid-flow pause/resume (D-2). Scope is terminal approval: the task is already assigned to a human at the end of the rule.
- Any check that the source item changed since the draft was made. Decided: skipped. Send runs once approved.
- Several calls per draft, or a call not tied to a draft.
- Changing activation-time approval.

## Approaches considered

- **A. Separate `action` target** next to the draft. Cleanest payload, but draft text and call arguments live in two places and need wiring to stay in sync.
- **B. Optional `send` block on the existing `draft` target. (Chosen.)** Send appears on the draft; editing the draft rewrites one argument. Fits one-draft-one-call, which is the T-2 scope. Drafts without `send` behave exactly as today.
- **C. AI emits the whole call at runtime.** Makes the call's shape non-deterministic; rejected.

## Design

**Rule schema** (`src/domain/rule.ts`): the `draft` handoff target gains optional
`send: { server, tool, input, bodyField }`. `input` is a templated object (rendered like `mcp_tool` input via `renderInput`). `bodyField` names the argument the draft text fills. A shared `ToolCall = {server, tool, input}` type is exported so D-2 can reuse it.

**Executor** (`src/rule/executor.ts`): `resolveHandoff` renders `send.input`, sets `input[bodyField] = rendered content`, and stores on the resolved draft target: `send: {server, tool, input, bodyField, status: "ready"}`. Nothing is called during the run.

**Write-tool approval** (`src/rule/writeTools.ts`): `collectToolNames` also collects `assign` steps' draft `send` tools, including inside branches, so activation approval covers them. Same client/server shared computation.

**API** (`src/api/handoff.ts`; gets `mcp` deps injected: `listTools`, `callTool`):
- `PUT /api/tasks/:id/handoff/draft` `{label, content}`: updates the draft text and rewrites `input[bodyField]`. Refused once sent or while sending.
- `POST /api/tasks/:id/handoff/send` `{label}`: looks up the draft by label on that task (never accepts a call from the client, same rule as `run-command`). Re-validates: the tool exists in `listTools()`; the arguments satisfy its input schema; the tool is in the write-tool set acknowledged when the task's rule was activated. Then sets `status: "sending"` in the DB before the call (single-use guard), calls the tool, and records `status: "sent"` with `sentAt` and the output, or `status: "failed"` with the error. A failed send can be retried; a sent or sending one cannot.
- Each attempt is written to the task's audit log. When a send succeeds and no other `send` draft on the task is unsent, the task is completed via `completeTask`.

**UI** (`src/client/Handoff.tsx`): a draft with `send` is editable in place. **Send** opens a confirmation showing server, tool and the exact arguments that will go out. After confirm it shows sending / sent (time) / failed (error, retry). A sent draft becomes read-only.

**Builder** (`src/rule/builder.ts`): the prompt teaches `send` on a draft and says to use it only for a write the human should approve before it runs.

**Tests**: stub `callTool` and `listTools`, no network. Cover resolve (args rendered, body injected), edit rewrites the argument, write-tool collection incl. branches, send happy path, double-send refused, unknown or unapproved tool refused, schema-invalid args refused, failed send retryable.

## Calls I made (check these)

- A successful send completes the task (user decision): the send route calls `completeTask` with a note like "sent via <server>__<tool>", once every `send` draft on the task is sent. Url/command targets don't block closing. A failed send leaves the task open. Reopen is the undo.
- A failed send is retryable. A send that errors after the remote side acted could be sent twice on retry; the error stays visible and the human decides.
- The confirmation is a UI step; the server trusts the stored call, not anything the client sends.
- Argument schema validation uses the MCP tool's `inputSchema` from `listTools()`; the builder picks the validator.

## Left to the builder

- Exact validator for tool input schemas.
- How to find the task's rule and its acknowledged write-tool list at click time.
- Shape of the audit-log entry and the confirmation dialog styling (reuse `modernist.css`; check the design-system source before adding CSS).
