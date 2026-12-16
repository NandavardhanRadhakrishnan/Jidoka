import { Hono, type Context } from "hono";
import { modelCatalog } from "../ai/models";
import { RuleDefinitionSchema } from "../domain/rule";
import { isPriority, type Priority } from "../domain/priority";
import { validateReferences } from "../rule/builder";
import { computeWriteTools } from "../rule/writeTools";
import { findTaskBySource, getTask, insertTask, listTasks } from "../repo/tasks";
import { getTaskType, listTaskTypes, mergeTaskType, updateTaskType } from "../repo/taskTypes";
import { getActiveRule, getRule, insertRule, listRules } from "../repo/rules";
import { deleteHint, insertHint, listHintsForRule, listHintsForStep } from "../repo/hints";
import { listAudit, recordAudit } from "../repo/audit";
import { getWait } from "../repo/taskWaits";
import {
  activateTypeRule,
  completeTask,
  confirmTaskType,
  reopenTask,
  resumeWait,
  onboardType,
  onTaskIngested,
  skipOnboarding,
  resolveDuplicate,
  markDuplicate,
  rerunStep,
  getDependents,
  retriageOpenTasksForType,
  setTaskPriority,
  refreshPriorityForType,
  waitHasSendInFlight,
  ruleForTask,
  type AppDeps,
} from "../orchestrator";

const SEND_IN_FLIGHT = "a draft is being sent; try again when it finishes";

/** Parsed body, or null when the client sent something that is not JSON. */
async function readJson<T>(c: Context): Promise<T | null> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return null;
  }
}

export function createServer(deps: AppDeps, extraRoutes?: Hono): Hono {
  const app = new Hono();
  if (extraRoutes) app.route("/", extraRoutes);

  app.get("/api/tasks", (c) => c.json({ tasks: listTasks(deps.db) }));

  app.get("/api/audit", (c) => {
    const taskId = c.req.query("taskId");
    const limit = Number(c.req.query("limit") ?? 500);
    return c.json({
      entries: listAudit(deps.db, {
        ...(taskId ? { taskId } : {}),
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 5000) : 500,
      }),
    });
  });

  app.get("/api/models", (c) =>
    c.json({ provider: deps.modelProvider, models: modelCatalog(deps.modelProvider) }),
  );

  // Inject a task by hand: the quickest way to exercise triage and rules
  // without waiting for a real source to poll.
  app.post("/api/tasks", async (c) => {
    const input = await readJson<{
      title?: string;
      body?: string;
      url?: string;
      sourceId?: string;
      externalId?: string;
      metadata?: Record<string, unknown>;
    }>(c);

    if (!input) return c.json({ error: "body must be valid JSON" }, 400);
    if (!input.title?.trim()) return c.json({ error: "title is required" }, 400);

    const sourceId = input.sourceId?.trim() || "manual";
    const externalId = input.externalId?.trim() || crypto.randomUUID();
    if (findTaskBySource(deps.db, sourceId, externalId)) {
      return c.json({ error: "a task with that source and external id already exists" }, 409);
    }

    const task = insertTask(deps.db, {
      sourceId,
      externalId,
      url: input.url ?? null,
      title: input.title,
      body: input.body ?? "",
      metadata: input.metadata ?? {},
    });

    // Triage can run for seconds (a real AI call), and an agent-step rule for
    // minutes — far longer than this request should be held open. Respond as
    // soon as the task is stored and let the board poll for "triage running…"
    // to resolve, the same way a polled source's ingestion already works.
    void onTaskIngested(deps, task).catch((error) => {
      console.error(`[api] triage for task ${task.id} failed:`, error);
    });

    return c.json({ task }, 201);
  });

  app.get("/api/types", (c) =>
    c.json({
      types: listTaskTypes(deps.db).map((type) => ({
        ...type,
        activeRuleId: getActiveRule(deps.db, type.id)?.id ?? null,
        rules: listRules(deps.db, type.id).map((p) => ({
          id: p.id,
          version: p.version,
          status: p.status,
        })),
      })),
    }),
  );

  app.get("/api/rules/:id", (c) => {
    const rule = getRule(deps.db, c.req.param("id"));
    return rule ? c.json({ rule }) : c.json({ error: "unknown rule" }, 404);
  });

  app.post("/api/tasks/:id/type", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const input = await readJson<{ typeId?: string }>(c);
    if (!input?.typeId) return c.json({ error: "typeId is required" }, 400);
    const typeId = input.typeId;
    if (!getTaskType(deps.db, typeId)) return c.json({ error: "unknown type" }, 404);
    return c.json({ task: await confirmTaskType(deps, id, typeId) });
  });

  app.post("/api/tasks/:id/complete", async (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    if (task.state === "done") return c.json({ task });

    const input = await readJson<{ note?: string }>(c);
    return c.json({ task: completeTask(deps, id, input?.note) });
  });

  app.post("/api/tasks/:id/reopen", (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    return c.json({ task: reopenTask(deps, id) });
  });

  app.get("/api/tasks/:id/wait", (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const wait = getWait(deps.db, id);
    return c.json({
      wait: wait
        ? { who: wait.who, note: wait.note, wakeAt: wait.wakeAt, endsOn: wait.endsOn, startedAt: wait.startedAt }
        : null,
    });
  });

  app.post("/api/tasks/:id/wait/resume", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const wait = getWait(deps.db, id);
    if (!wait) return c.json({ error: "task is not waiting" }, 409);
    if (!wait.endsOn.includes("human")) {
      return c.json({ error: "this wait can only end by reply or time" }, 409);
    }
    if (waitHasSendInFlight(deps, id)) return c.json({ error: SEND_IN_FLIGHT }, 409);
    const task = await resumeWait(deps, id, "done", "human");
    if (!task) {
      // A send started, or another resume (a reply, the timer) claimed the
      // wait, between the checks above and here.
      if (waitHasSendInFlight(deps, id)) return c.json({ error: SEND_IN_FLIGHT }, 409);
      return c.json({ error: "task is not waiting" }, 409);
    }
    return c.json({ task });
  });

  app.post("/api/tasks/:id/priority", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const input = await readJson<{ priority?: string }>(c);
    const priority = input?.priority;
    if (priority !== "auto" && !isPriority(priority)) {
      return c.json({ error: "priority must be low, normal, high, urgent or auto" }, 400);
    }
    return c.json({ task: setTaskPriority(deps, id, priority) });
  });

  app.post("/api/tasks/:id/skip-onboarding", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    return c.json({ task: await skipOnboarding(deps, id) });
  });

  app.post("/api/tasks/:id/dedup", async (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    const input = await readJson<{ isDuplicate?: boolean }>(c);
    if (typeof input?.isDuplicate !== "boolean") return c.json({ error: "isDuplicate is required" }, 400);
    if (input.isDuplicate && !task.dedupCandidateId) {
      return c.json({ error: "this task has no pending duplicate candidate" }, 400);
    }

    try {
      const result = await resolveDuplicate(deps, id, input.isDuplicate);
      return input.isDuplicate
        ? c.json({ merged: true, intoTaskId: task.dedupCandidateId })
        : c.json({ task: result });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.post("/api/tasks/:id/mark-duplicate", async (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const input = await readJson<{ ofTaskId?: string }>(c);
    if (!input?.ofTaskId) return c.json({ error: "ofTaskId is required" }, 400);
    if (input.ofTaskId === id) return c.json({ error: "a task cannot be a duplicate of itself" }, 400);
    if (!getTask(deps.db, input.ofTaskId)) return c.json({ error: "unknown target task" }, 404);

    try {
      markDuplicate(deps, id, input.ofTaskId);
      return c.json({ merged: true, intoTaskId: input.ofTaskId });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.patch("/api/types/:id", async (c) => {
    const id = c.req.param("id");
    const current = getTaskType(deps.db, id);
    if (!current) return c.json({ error: "unknown type" }, 404);
    const patch = await readJson<{
      name?: string;
      description?: string;
      mergeInto?: string;
      defaultPriority?: string;
    }>(c);
    if (!patch) return c.json({ error: "body must be valid JSON" }, 400);
    if (patch.defaultPriority !== undefined && !isPriority(patch.defaultPriority)) {
      return c.json({ error: "defaultPriority must be low, normal, high or urgent" }, 400);
    }
    if (patch.mergeInto) {
      if (!getTaskType(deps.db, patch.mergeInto)) return c.json({ error: "unknown target" }, 404);
      mergeTaskType(deps.db, id, patch.mergeInto);
      recordAudit(deps.db, {
        kind: "type_updated",
        actor: "human",
        typeId: id,
        data: { mergedInto: patch.mergeInto, name: current.name },
      });
      // Merged-in tasks now sit under the target's default, not their old type's.
      refreshPriorityForType(deps, patch.mergeInto);
      return c.json({ merged: true });
    }

    // Only an actual description edit changes what triage classifies
    // against — a pure rename doesn't affect any task's classification, so
    // it never triggers a re-triage pass. See docs/superpowers/specs/
    // 2026-09-27-retriage-on-type-change-design.md.
    const descriptionChanged =
      typeof patch.description === "string" && patch.description !== current.description;
    const updated = updateTaskType(deps.db, id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.defaultPriority !== undefined ? { defaultPriority: patch.defaultPriority as Priority } : {}),
    });
    if (updated.defaultPriority !== current.defaultPriority) refreshPriorityForType(deps, id);
    const changes = Object.fromEntries(
      (["name", "description", "defaultPriority"] as const)
        .filter((field) => updated[field] !== current[field])
        .map((field) => [field, { from: current[field], to: updated[field] }]),
    );
    if (Object.keys(changes).length) {
      recordAudit(deps.db, { kind: "type_updated", actor: "human", typeId: id, data: { changes } });
    }
    if (descriptionChanged) {
      // Can take seconds per open task (a real AI call each) — respond now
      // and let the board poll for tasks moving, same as ingestion.
      void retriageOpenTasksForType(deps, id).catch((error) => {
        console.error(`[api] re-triage for type ${id} failed:`, error);
      });
    }
    return c.json({ type: updated });
  });

  app.post("/api/types/:id/onboard", async (c) => {
    const id = c.req.param("id");
    if (!getTaskType(deps.db, id)) return c.json({ error: "unknown type" }, 404);
    const input = await readJson<{ description?: string }>(c);
    if (!input?.description?.trim()) return c.json({ error: "description is required" }, 400);
    const description = input.description;
    try {
      return c.json({ rule: await onboardType(deps, id, description) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  app.post("/api/rules/:id/activate", async (c) => {
    const id = c.req.param("id");
    const rule = getRule(deps.db, id);
    if (!rule) return c.json({ error: "unknown rule" }, 404);

    // Write-tool grants are approved once, here, at activation — not per call
    // at runtime — so this is the one place that must be impossible to route
    // around, from the UI or any other caller.
    const required = computeWriteTools(rule.definition, deps.mcp.listTools());
    if (required.length > 0) {
      const input = await readJson<{ acknowledgedWriteTools?: string[] }>(c);
      const acknowledged = input?.acknowledgedWriteTools ?? [];
      const acknowledgedSet = new Set(acknowledged);
      const requiredSet = new Set(required);
      const missing = required.filter((tool) => !acknowledgedSet.has(tool));
      const extra = acknowledged.filter((tool) => !requiredSet.has(tool));
      if (missing.length || extra.length) {
        return c.json(
          {
            error:
              "acknowledgedWriteTools must exactly match this rule's write tools before it can be activated",
            required,
            ...(missing.length ? { missing } : {}),
            ...(extra.length ? { extra } : {}),
          },
          400,
        );
      }
    }

    // Waiting tasks are processed after the response; the board shows them move.
    return c.json({
      rule: await activateTypeRule(deps, id, { background: true, acknowledgedWriteTools: required }),
    });
  });

  app.get("/api/mcp/tools", (c) => c.json({ tools: deps.mcp.listTools() }));

  app.post("/api/types/:id/rules", async (c) => {
    const id = c.req.param("id");
    if (!getTaskType(deps.db, id)) return c.json({ error: "unknown type" }, 404);
    const input = await readJson<{ definition?: unknown }>(c);
    if (!input?.definition) return c.json({ error: "definition is required" }, 400);

    const parsed = RuleDefinitionSchema.safeParse(input.definition);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        400,
      );
    }

    const problems = validateReferences(parsed.data, deps.mcp.listTools(), modelCatalog(deps.modelProvider));
    if (problems.length) {
      return c.json({ error: problems.join("; ") }, 400);
    }

    return c.json({ rule: insertRule(deps.db, { typeId: id, definition: parsed.data }) });
  });

  app.get("/api/rules/:id/hints", (c) => {
    const id = c.req.param("id");
    if (!getRule(deps.db, id)) return c.json({ error: "unknown rule" }, 404);
    return c.json({ hints: listHintsForRule(deps.db, id) });
  });

  app.post("/api/rules/:id/hints", async (c) => {
    const id = c.req.param("id");
    if (!getRule(deps.db, id)) return c.json({ error: "unknown rule" }, 404);
    const input = await readJson<{ stepId?: string; text?: string; excerpt?: string }>(c);
    if (!input?.stepId?.trim() || !input.text?.trim()) {
      return c.json({ error: "stepId and text are required" }, 400);
    }
    return c.json({
      hint: insertHint(deps.db, {
        ruleId: id,
        stepId: input.stepId.trim(),
        text: input.text.trim(),
        excerpt: input.excerpt,
      }),
    });
  });

  app.post("/api/tasks/:id/hints", async (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    if (!task.typeId && !task.chainRuleId) return c.json({ error: "task has no type" }, 400);
    const active = ruleForTask(deps, task);
    if (!active) return c.json({ error: "no active rule" }, 404);
    const input = await readJson<{ stepId?: string; text?: string; excerpt?: string }>(c);
    if (!input?.stepId?.trim() || !input.text?.trim()) {
      return c.json({ error: "stepId and text are required" }, 400);
    }
    return c.json({
      hint: insertHint(deps.db, {
        ruleId: active.id,
        stepId: input.stepId.trim(),
        text: input.text.trim(),
        excerpt: input.excerpt,
      }),
    });
  });

  app.delete("/api/hints/:id", (c) => {
    deleteHint(deps.db, c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/api/tasks/:id/hints", (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    const stepId = c.req.query("stepId");
    if (!stepId?.trim()) return c.json({ error: "stepId is required" }, 400);
    if (!task.typeId && !task.chainRuleId) return c.json({ error: "task has no type" }, 400);
    const active = ruleForTask(deps, task);
    if (!active) return c.json({ error: "no active rule" }, 404);
    return c.json({ hints: listHintsForStep(deps.db, active.id, stepId.trim()) });
  });

  app.post("/api/tasks/:id/rerun-step", async (c) => {
    const id = c.req.param("id");
    const task = getTask(deps.db, id);
    if (!task) return c.json({ error: "unknown task" }, 404);
    if (task.state === "done") return c.json({ error: "task is done" }, 409);
    const input = await readJson<{ stepId?: string }>(c);
    if (!input?.stepId?.trim()) return c.json({ error: "stepId is required" }, 400);
    try {
      const task = await rerunStep(deps, id, input.stepId.trim());
      return c.json({ task });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.get("/api/tasks/:id/dependents", (c) => {
    const id = c.req.param("id");
    if (!getTask(deps.db, id)) return c.json({ error: "unknown task" }, 404);
    const stepId = c.req.query("stepId");
    if (!stepId?.trim()) return c.json({ error: "stepId is required" }, 400);
    try {
      return c.json(getDependents(deps, id, stepId.trim()));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  return app;
}
