import { Hono, type Context } from "hono";
import type { Database } from "bun:sqlite";
import { getTask, updateTask } from "../repo/tasks";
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

  async function readLabel(c: Context, extra?: "content"): Promise<{ label: string; content?: string } | null> {
    try {
      const body = (await c.req.json()) as { label?: unknown; content?: unknown };
      if (typeof body.label !== "string") return null;
      if (extra === "content") {
        if (typeof body.content !== "string") return null;
        return { label: body.label, content: body.content };
      }
      return { label: body.label };
    } catch {
      return null;
    }
  }

  app.put("/api/tasks/:id/handoff/draft", async (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    const input = await readLabel(c, "content");
    if (!input) return c.json({ error: "label and content are required" }, 400);

    const handoff = taskHandoff(deps.db, id) ?? [];
    const draft = findSendDraft(handoff, input.label);
    if (!draft) return c.json({ error: "no sendable draft with that label on this task" }, 404);
    if (draft.send.status === "sending" || draft.send.status === "sent") {
      return c.json({ error: `draft is ${draft.send.status}` }, 409);
    }

    draft.content = input.content!;
    draft.send.input = { ...draft.send.input, [draft.send.bodyField]: input.content };
    updateTask(deps.db, id, { context: { ...task.context, handoff } });
    return c.json({ handoff });
  });

  app.post("/api/tasks/:id/handoff/send", async (c) => {
    const id = c.req.param("id");
    const appDeps = deps.appDeps;
    if (!appDeps) return c.json({ error: "sending is not configured" }, 501);
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    // Only `label` is read: the call to run is whatever is stored on the task.
    const input = await readLabel(c);
    if (!input) return c.json({ error: "label is required" }, 400);

    const handoff = taskHandoff(deps.db, id) ?? [];
    const draft = findSendDraft(handoff, input.label);
    if (!draft) return c.json({ error: "no sendable draft with that label on this task" }, 404);
    const { send } = draft;
    if (send.status === "sending" || send.status === "sent") {
      return c.json({ error: `draft is already ${send.status}` }, 409);
    }

    const rule = send.ruleId ? getRule(deps.db, send.ruleId) : null;
    if (!rule || rule.status === "draft") {
      return c.json({ error: "the rule that prepared this call was never activated" }, 422);
    }
    const invalid = validateSendCall(send, appDeps.mcp.listTools());
    if (invalid) return c.json({ error: invalid }, 422);

    // Single-use guard: persist `sending` before the first await, so a second
    // request that arrives mid-call sees it and gets 409.
    send.status = "sending";
    delete send.error;
    updateTask(deps.db, id, { context: { ...task.context, handoff } });

    const audit = {
      actor: "human" as const,
      taskId: id,
      typeId: task.typeId,
      ruleId: send.ruleId,
      data: { server: send.server, tool: send.tool, label: draft.label },
    };

    try {
      const output = await appDeps.mcp.callTool(send.server, send.tool, send.input);
      send.status = "sent";
      send.sentAt = new Date().toISOString();
      send.output = output;
      recordAudit(deps.db, { kind: "handoff_sent", ...audit });
    } catch (error) {
      send.status = "failed";
      send.error = error instanceof Error ? error.message : String(error);
      recordAudit(deps.db, { kind: "handoff_send_failed", ...audit, data: { ...audit.data, error: send.error } });
    }

    // Re-read: the task may have changed while the call was in flight.
    const fresh = getTask(deps.db, id) ?? task;
    updateTask(deps.db, id, { context: { ...fresh.context, handoff } });

    if (send.status === "failed") return c.json({ error: send.error, handoff }, 502);

    const allSent = handoff.every((t) => t.kind !== "draft" || !t.send || t.send.status === "sent");
    const updated = allSent
      ? completeTask(appDeps, id, `sent via ${send.server}${TOOL_SEPARATOR}${send.tool}`)
      : getTask(deps.db, id);
    return c.json({ task: updated, handoff });
  });

  return app;
}
