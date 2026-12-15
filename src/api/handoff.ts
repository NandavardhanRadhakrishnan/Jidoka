import { Hono, type Context } from "hono";
import type { Database } from "bun:sqlite";
import { getTask, listTasks, updateTask } from "../repo/tasks";
import type { ResolvedHandoffTarget, ResolvedSend } from "../rule/executor";
import type { ToolCall } from "../domain/rule";
import type { ToolSpec } from "../ai/provider";
import { TOOL_SEPARATOR } from "../mcp/names";
import { getRule } from "../repo/rules";
import { recordAudit } from "../repo/audit";
import { completeTask, type AppDeps } from "../orchestrator";

export interface HandoffDeps {
  db: Database;
  /**
   * How to open a terminal, with {{command}} substituted. Unset means the UI can
   * only offer the command for copying — nothing is ever launched.
   */
  terminalCommand?: string;
  spawn?: (argv: string[]) => void;
  /** Supplies the MCP tools and `completeTask` for approve-then-send; those routes answer 501 without it. */
  appDeps?: AppDeps;
}

/**
 * Returns why a prepared call cannot run, or null. Checks only that the tool
 * is still offered and that its `required` arguments are present and non-empty;
 * it is not a full JSON-schema validation.
 */
export function validateSendCall(call: ToolCall, tools: ToolSpec[]): string | null {
  const name = `${call.server}${TOOL_SEPARATOR}${call.tool}`;
  const spec = tools.find((t) => t.name === name);
  if (!spec) return `tool ${name} is not available`;
  const required = Array.isArray(spec.inputSchema.required) ? (spec.inputSchema.required as string[]) : [];
  const missing = required.filter((key) => {
    const value = call.input[key];
    return value === undefined || value === null || value === "";
  });
  return missing.length ? `missing required argument(s): ${missing.join(", ")}` : null;
}

/** JSON with object keys sorted, so two equal inputs compare equal whatever their key order. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A send left in `sending` by a server that stopped mid-call can never finish.
 * Marks each such draft failed with an unknown outcome, so the person sees it
 * and decides whether to retry. Returns how many it recovered.
 */
export function recoverInterruptedSends(db: Database): number {
  let recovered = 0;
  for (const task of listTasks(db)) {
    const handoff = task.context.handoff;
    if (!Array.isArray(handoff)) continue;
    let changed = false;
    for (const target of handoff as ResolvedHandoffTarget[]) {
      if (target.kind === "draft" && target.send?.status === "sending") {
        target.send.status = "failed";
        target.send.error = "outcome unknown: the server stopped while sending; check the destination before retrying";
        changed = true;
        recovered++;
      }
    }
    if (changed) updateTask(db, task.id, { context: { ...task.context, handoff } });
  }
  return recovered;
}

type DraftWithSend = Extract<ResolvedHandoffTarget, { kind: "draft" }> & { send: ResolvedSend };

function findSendDraft(handoff: ResolvedHandoffTarget[], label: string): DraftWithSend | undefined {
  return handoff.find(
    (t): t is DraftWithSend => t.kind === "draft" && t.label === label && t.send !== undefined,
  );
}

function defaultSpawn(argv: string[]): void {
  const [command, ...args] = argv;
  if (!command) throw new Error("empty terminal command");
  Bun.spawn([command, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

/** Splits a configured launcher on spaces, respecting "quoted segments". */
export function parseLauncher(template: string, command: string): string[] {
  const parts = template.match(/"[^"]*"|\S+/g) ?? [];
  return parts.map((part) => {
    const unquoted = part.startsWith('"') && part.endsWith('"') ? part.slice(1, -1) : part;
    return unquoted.replace("{{command}}", command);
  });
}

export function taskHandoff(db: Database, taskId: string): ResolvedHandoffTarget[] | null {
  const task = getTask(db, taskId);
  if (!task) return null;
  const handoff = task.context.handoff;
  return Array.isArray(handoff) ? (handoff as ResolvedHandoffTarget[]) : [];
}

/**
 * Handoff: what a human should have open when they pick a task up.
 *
 * `run-command` deliberately takes a label, not a command string. Rules are
 * written by a model from task content, so the command text is untrusted input;
 * the server only ever launches something already stored on that task's own
 * handoff, and only in a visible terminal.
 */
export function createHandoffRoutes(deps: HandoffDeps): Hono {
  const app = new Hono();
  const spawn = deps.spawn ?? defaultSpawn;

  app.post("/api/tasks/:id/pick-up", (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);

    const updated = updateTask(deps.db, id, {
      context: { ...task.context, pickedUpAt: new Date().toISOString() },
    });

    return c.json({
      task: updated,
      handoff: taskHandoff(deps.db, id) ?? [],
      canLaunchTerminal: Boolean(deps.terminalCommand),
    });
  });

  app.post("/api/tasks/:id/run-command", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    if (!deps.terminalCommand) {
      return c.json({ error: "no terminal is configured; set JIDOKA_TERMINAL" }, 409);
    }

    let label: unknown;
    try {
      label = ((await c.req.json()) as { label?: unknown }).label;
    } catch {
      return c.json({ error: "body must be valid JSON" }, 400);
    }
    if (typeof label !== "string") return c.json({ error: "label is required" }, 400);

    const target = (taskHandoff(deps.db, id) ?? []).find(
      (entry) => entry.kind === "command" && entry.label === label,
    );
    if (!target || target.kind !== "command") {
      return c.json({ error: "no command with that label on this task" }, 404);
    }

    try {
      spawn(parseLauncher(deps.terminalCommand, target.command));
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        502,
      );
    }

    return c.json({ launched: target.command });
  });

  async function readBody(c: Context): Promise<Record<string, unknown> | null> {
    try {
      const body = (await c.req.json()) as unknown;
      return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads the task fresh, applies `change` to the draft with this label, and
   * writes back only that change onto the current context. There is no await
   * between the read and the write, so edits and sends of other drafts that
   * landed in the meantime are never overwritten with a stale copy.
   */
  function mutateDraft(
    id: string,
    label: string,
    change: (draft: DraftWithSend) => boolean | void,
  ): { handoff: ResolvedHandoffTarget[]; draft: DraftWithSend } | null {
    const task = getTask(deps.db, id);
    if (!task) return null;
    const handoff = taskHandoff(deps.db, id) ?? [];
    const draft = findSendDraft(handoff, label);
    if (!draft) return null;
    if (change(draft) === false) return null;
    updateTask(deps.db, id, { context: { ...task.context, handoff } });
    return { handoff, draft };
  }

  app.put("/api/tasks/:id/handoff/draft", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const body = await readBody(c);
    if (!body || typeof body.label !== "string" || typeof body.content !== "string") {
      return c.json({ error: "label and content are required" }, 400);
    }
    const { label, content } = body;
    if (!content.trim()) return c.json({ error: "a draft cannot be empty" }, 400);

    const current = findSendDraft(taskHandoff(deps.db, id) ?? [], label);
    if (!current) return c.json({ error: "no sendable draft with that label on this task" }, 404);
    if (current.send.status === "sending" || current.send.status === "sent") {
      return c.json({ error: `draft is ${current.send.status}` }, 409);
    }

    const result = mutateDraft(id, label, (draft) => {
      draft.content = content;
      draft.send.input = { ...draft.send.input, [draft.send.bodyField]: content };
    });
    return result ? c.json({ handoff: result.handoff }) : c.json({ error: "draft changed, try again" }, 409);
  });

  app.post("/api/tasks/:id/handoff/send", async (c) => {
    const id = c.req.param("id");
    const appDeps = deps.appDeps;
    if (!appDeps) return c.json({ error: "sending is not configured" }, 501);
    // Only `label` picks the draft, and `input` is compared, never run: the call
    // that executes is whatever is stored on the task.
    const body = await readBody(c);
    if (!body || typeof body.label !== "string") return c.json({ error: "label is required" }, 400);
    if (!body.input || typeof body.input !== "object" || Array.isArray(body.input)) {
      return c.json({ error: "input is required: the arguments the person reviewed" }, 400);
    }
    const label = body.label;

    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    if (task.state !== "assigned_human" && task.state !== "waiting") {
      return c.json({ error: `task is ${task.state}, not waiting on a person` }, 409);
    }

    const draft = findSendDraft(taskHandoff(deps.db, id) ?? [], label);
    if (!draft) return c.json({ error: "no sendable draft with that label on this task" }, 404);
    const send = draft.send;
    if (send.status === "sending" || send.status === "sent") {
      return c.json({ error: `draft is already ${send.status}` }, 409);
    }

    const rule = send.ruleId ? getRule(deps.db, send.ruleId) : null;
    if (!rule || rule.status === "draft") {
      return c.json({ error: "the rule that prepared this call was never activated" }, 422);
    }
    const invalid = validateSendCall(send, appDeps.mcp.listTools());
    if (invalid) return c.json({ error: invalid }, 422);
    if (stableStringify(body.input) !== stableStringify(send.input)) {
      return c.json({ error: "the draft changed since you reviewed it; review it again" }, 409);
    }

    // Single-use guard: persist `sending` before the first await, so a second
    // request that arrives mid-call sees it and gets 409.
    const call: ToolCall = { server: send.server, tool: send.tool, input: send.input };
    mutateDraft(id, label, (d) => {
      d.send.status = "sending";
      delete d.send.error;
    });

    const audit = {
      actor: "human" as const,
      taskId: id,
      typeId: task.typeId,
      ruleId: send.ruleId,
      data: { server: call.server, tool: call.tool, label },
    };

    let outcome: { ok: true; output: string } | { ok: false; error: string };
    try {
      outcome = { ok: true, output: await appDeps.mcp.callTool(call.server, call.tool, call.input) };
      recordAudit(deps.db, { kind: "handoff_sent", ...audit });
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
      recordAudit(deps.db, { kind: "handoff_send_failed", ...audit, data: { ...audit.data, error: outcome.error } });
    }

    // Record the result only if this very send is still the draft on the task:
    // a rule re-run may have replaced it while the call was in flight, and a
    // new pass must not be overwritten, nor closed, by an old send.
    const applied = mutateDraft(id, label, (d) => {
      if (d.send.status !== "sending") return false;
      if (outcome.ok) {
        d.send.status = "sent";
        d.send.sentAt = new Date().toISOString();
        d.send.output = outcome.output;
      } else {
        d.send.status = "failed";
        d.send.error = outcome.error;
      }
    });

    if (!outcome.ok) {
      return c.json({ error: outcome.error, ...(applied ? { handoff: applied.handoff } : {}) }, 502);
    }

    const fresh = getTask(deps.db, id);
    const handoff = taskHandoff(deps.db, id) ?? [];
    const allSent = handoff.every((t) => t.kind !== "draft" || !t.send || t.send.status === "sent");
    const result =
      applied && allSent && (fresh?.state === "assigned_human" || fresh?.state === "waiting")
        ? completeTask(appDeps, id, `sent via ${call.server}${TOOL_SEPARATOR}${call.tool}`)
        : fresh;
    return c.json({ task: result, handoff });
  });

  return app;
}
