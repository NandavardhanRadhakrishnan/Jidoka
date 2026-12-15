import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { insertTask, getTask, updateTask } from "../src/repo/tasks";
import { insertTaskType } from "../src/repo/taskTypes";
import { insertRule, activateRule } from "../src/repo/rules";
import { getWait } from "../src/repo/taskWaits";
import { listAudit } from "../src/repo/audit";
import { fileIngested } from "../src/repo/sourceItems";
import type { RuleDefinition, RuleStep } from "../src/domain/rule";
import type { Task } from "../src/domain/task";
import type { AiProvider } from "../src/ai/provider";
import type { SourceItem } from "../src/sources/types";
import { dunningRule, DUNNING_DEADLINE } from "./rule/dunning.fixture";
import {
  runRuleForTask,
  resumeWait,
  wakeDueWaits,
  onTaskChanged,
  completeTask,
  mergeTasks,
  retriageOpenTasksForType,
  settleBackgroundDrains,
  setTaskPriority,
  waitHasSendInFlight,
  type AppDeps,
} from "../src/orchestrator";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

type Db = ReturnType<typeof freshDb>;

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const DAY = 86_400_000;
const WAKE_AT = new Date(T0 + 3 * DAY).toISOString();
const LATE = T0 + 3 * DAY;

const RELEVANT = JSON.stringify({ relevant: true });
const IRRELEVANT = JSON.stringify({ relevant: false });

const sample = { sourceId: "outlook", externalId: "m1", title: "Invoice 42 overdue", body: "Please pay" };

interface ToolCall {
  server: string;
  tool: string;
  input: Record<string, unknown>;
}

/** A stub provider (strings or callbacks, in order), a recording MCP stub, and a fixed clock. */
function harness(db: Db, replies: (string | (() => string | Promise<string>))[], opts: { failTool?: string } = {}) {
  let i = 0;
  let providerCalls = 0;
  const calls: ToolCall[] = [];
  const provider: AiProvider = {
    id: "stub",
    async complete() {
      providerCalls += 1;
      const next = replies[i++];
      const text = typeof next === "function" ? await next() : (next ?? "");
      return { text, toolCalls: [] };
    },
  };
  const app: AppDeps = {
    db,
    provider,
    modelProvider: "anthropic",
    mcp: {
      listTools: () => [],
      callTool: async (server, tool, input) => {
        calls.push({ server, tool, input });
        if (tool === opts.failTool) throw new Error("mail server down");
        return `${tool} ok`;
      },
    },
    now: () => T0,
  };
  return { app, calls, providerCalls: () => providerCalls };
}

type WaitStepInput = Partial<Extract<RuleStep, { type: "wait" }>>;

/** prep (ai) → wait → post (mcp_tool reporting the outcome and body) → assign human. */
function waitRule(opts: { wait?: WaitStepInput; postTool?: string; before?: RuleStep[]; after?: RuleStep[] } = {}): RuleDefinition {
  return {
    steps: [
      { id: "prep", type: "ai", prompt: "Draft a chase for {{task.title}}", output: "draft" },
      ...(opts.before ?? []),
      {
        id: "w",
        type: "wait",
        output: "outcome",
        who: "customer",
        until: { after: "3d" },
        endsOn: ["reply", "human"],
        note: "waiting for payment",
        ...opts.wait,
      },
      {
        id: "post",
        type: "mcp_tool",
        server: "mail",
        tool: opts.postTool ?? "chase",
        input: { outcome: "{{context.outcome}}", body: "{{task.body}}", draft: "{{context.draft}}" },
        output: "chased",
      },
      ...(opts.after ?? []),
      { id: "done", type: "assign", to: "human" },
    ],
  };
}

function setup(db: Db, definition: RuleDefinition) {
  const type = insertTaskType(db, { name: "Overdue invoice", description: "d" });
  const rule = activateRule(db, insertRule(db, { typeId: type.id, definition }).id);
  const task = updateTask(db, insertTask(db, sample).id, { typeId: type.id });
  return { type, rule, task };
}

/** Runs the rule until it suspends. */
async function suspended(db: Db, definition: RuleDefinition = waitRule(), replies: (string | (() => string))[] = ["drafted"]) {
  const h = harness(db, replies);
  const { type, rule, task } = setup(db, definition);
  const result = await runRuleForTask(h.app, task);
  return { ...h, type, rule, task, result };
}

function auditKinds(db: Db, taskId: string): string[] {
  return listAudit(db, { taskId }).reverse().map((e) => e.kind);
}

function audits(db: Db, taskId: string, kind: string) {
  return listAudit(db, { taskId }).filter((e) => e.kind === kind);
}

function newItem(key: string, over: Partial<SourceItem> = {}): SourceItem {
  return { key, occurredAt: "2026-12-02T00:00:00.000Z", title: "Re: Invoice 42", body: "Paid yesterday", ...over };
}

test("a rule that hits a wait parks the task in waiting with its wait row and pre-wait context", async () => {
  const db = freshDb();
  const { result, task, rule, calls } = await suspended(db);

  expect(result.state).toBe("waiting");
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(result.context.draft).toBe("drafted");
  expect(result.context.wait).toEqual({
    who: "customer",
    note: "waiting for payment",
    wakeAt: WAKE_AT,
    endsOn: ["reply", "human"],
  });
  expect(calls).toHaveLength(0);

  const wait = getWait(db, task.id);
  expect(wait).not.toBeNull();
  expect(wait!.ruleId).toBe(rule.id);
  expect(wait!.wakeAt).toBe(WAKE_AT);
  expect(wait!.suspended.context.draft).toBe("drafted");

  const kinds = auditKinds(db, task.id).filter((k) => k === "rule_ran" || k === "wait_started");
  expect(kinds).toEqual(["rule_ran", "wait_started"]);
  const started = audits(db, task.id, "wait_started")[0]!;
  expect(started.data).toEqual({ who: "customer", wakeAt: WAKE_AT, endsOn: ["reply", "human"] });
});

test("wakeDueWaits resumes nothing before wakeAt and resumes once, timed_out, at it", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db);

  expect(await wakeDueWaits(app, LATE - 1)).toBe(0);
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(calls).toHaveLength(0);

  expect(await wakeDueWaits(app, LATE)).toBe(1);
  const after = getTask(db, task.id)!;
  expect(after.state).toBe("assigned_human");
  expect(after.assignee).toBe("human");
  expect(after.context.outcome).toBe("timed_out");
  expect(after.context.wait).toBeUndefined();
  expect(getWait(db, task.id)).toBeNull();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.input.outcome).toBe("timed_out");
  expect(calls[0]!.input.draft).toBe("drafted");

  const resumed = audits(db, task.id, "wait_resumed");
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.actor).toBe("system");
  expect(resumed[0]!.data.outcome).toBe("timed_out");
  expect(resumed[0]!.data.actor).toBe("timer");

  expect(await wakeDueWaits(app, LATE + DAY)).toBe(0);
  expect(calls).toHaveLength(1);
});

test("a wakeDueWaits defaults to the deps clock", async () => {
  const db = freshDb();
  const { app, task } = await suspended(db);

  expect(await wakeDueWaits(app)).toBe(0);
  app.now = () => LATE;
  expect(await wakeDueWaits(app)).toBe(1);
  expect(getTask(db, task.id)?.state).toBe("assigned_human");
});

test("two timer ticks and a human click racing resume the wait exactly once", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db);

  const [a, b, c] = await Promise.all([
    wakeDueWaits(app, LATE),
    wakeDueWaits(app, LATE),
    resumeWait(app, task.id, "done", "human"),
  ]);

  expect(calls).toHaveLength(1);
  expect(a + b + (c ? 1 : 0)).toBe(1);
  expect(audits(db, task.id, "wait_resumed")).toHaveLength(1);
  expect(getTask(db, task.id)?.state).toBe("assigned_human");
});

test("a human gate resumes with done when a human ends it, and the timer never wakes it", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db, waitRule({ wait: { until: undefined, endsOn: ["human"] } }));

  expect(getWait(db, task.id)?.wakeAt).toBeNull();
  expect(await wakeDueWaits(app, LATE + 365 * DAY)).toBe(0);

  const resumed = await resumeWait(app, task.id, "done", "human");
  expect(resumed?.state).toBe("assigned_human");
  expect(resumed?.context.outcome).toBe("done");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.input.outcome).toBe("done");
  const entry = audits(db, task.id, "wait_resumed")[0]!;
  expect(entry.actor).toBe("human");
  expect(entry.data).toEqual({ outcome: "done", actor: "human" });
});

test("resumeWait on a task with no wait returns null and changes nothing", async () => {
  const db = freshDb();
  const h = harness(db, []);
  const task = insertTask(db, sample);

  expect(await resumeWait(h.app, task.id, "done", "human")).toBeNull();
  expect(await resumeWait(h.app, "no-such-task", "done", "human")).toBeNull();
  expect(getTask(db, task.id)?.state).toBe(task.state);
});

test("a resume runs the pinned rule version, not one activated while the task waited", async () => {
  const db = freshDb();
  const { app, task, type, calls } = await suspended(db);

  activateRule(db, insertRule(db, { typeId: type.id, definition: waitRule({ postTool: "v2-step" }) }).id);
  await wakeDueWaits(app, LATE);

  expect(calls.map((c) => c.tool)).toEqual(["chase"]);
  const ran = audits(db, task.id, "rule_ran");
  expect(ran[0]!.data.version).toBe(1);
});

test("a relevant reply on the source ends a reply wait as replied, with the refreshed body", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db, waitRule(), ["drafted", RELEVANT]);
  // The poller rebuilds the task from its items before calling onTaskChanged.
  updateTask(db, task.id, { body: "Paid yesterday" });

  const after = await onTaskChanged(app, getTask(db, task.id)!, [newItem("m2")]);

  expect(after.state).toBe("assigned_human");
  expect(after.context.outcome).toBe("replied");
  expect(getWait(db, task.id)).toBeNull();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.input).toEqual({ outcome: "replied", body: "Paid yesterday", draft: "drafted" });
  expect(audits(db, task.id, "wait_resumed")[0]!.data).toEqual({ outcome: "replied", actor: "source" });
});

test("an irrelevant reply keeps the task waiting", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db, waitRule(), ["drafted", IRRELEVANT]);

  const after = await onTaskChanged(app, getTask(db, task.id)!, [newItem("m2")]);

  expect(after.state).toBe("waiting");
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();
  expect(audits(db, task.id, "reopen_skipped")).toHaveLength(1);
  expect(calls).toHaveLength(0);
});

test("a source change on a wait that does not end on reply stays waiting without calling the provider", async () => {
  const db = freshDb();
  const { app, task, calls, providerCalls } = await suspended(db, waitRule({ wait: { endsOn: ["human"] } }));
  const before = providerCalls();

  const after = await onTaskChanged(app, getTask(db, task.id)!, [newItem("m2")]);

  expect(after.state).toBe("waiting");
  expect(providerCalls()).toBe(before);
  expect(getWait(db, task.id)).not.toBeNull();
  expect(calls).toHaveLength(0);
});

test("a reply that arrived while the pre-wait steps ran ends the wait once the task parks", async () => {
  const db = freshDb();
  const { type: _type, task } = setup(db, waitRule());
  const reply = newItem("m2");
  fileIngested(db, task.sourceId, reply, task.id);
  const h = harness(db, [
    async () => {
      // The poller sees the reply while the rule is still running.
      await onTaskChanged(h.app, getTask(db, task.id)!, [reply]);
      return "drafted";
    },
    RELEVANT,
  ]);

  const result = await runRuleForTask(h.app, task);

  expect(result.state).toBe("assigned_human");
  expect(result.context.outcome).toBe("replied");
  expect(result.context.pendingChange).toBeUndefined();
  expect(getWait(db, task.id)).toBeNull();
  expect(h.calls).toHaveLength(1);
});

test("completing a waiting task cancels its wait", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db);

  const done = completeTask(app, task.id, "paid by phone");
  await settleBackgroundDrains();

  expect(done.state).toBe("done");
  expect(done.context.wait).toBeUndefined();
  expect(getWait(db, task.id)).toBeNull();
  expect(await wakeDueWaits(app, LATE)).toBe(0);
  expect(calls).toHaveLength(0);
  const cancelled = audits(db, task.id, "wait_cancelled");
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]!.actor).toBe("human");
});

test("completing a task that is not waiting writes no wait_cancelled", async () => {
  const db = freshDb();
  const h = harness(db, []);
  const task = insertTask(db, sample);

  completeTask(h.app, task.id);
  await settleBackgroundDrains();

  expect(audits(db, task.id, "wait_cancelled")).toHaveLength(0);
});

test("merging a waiting duplicate away cancels its wait", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db);
  const target = insertTask(db, { ...sample, externalId: "m0" });

  mergeTasks(app, task.id, target.id);
  await settleBackgroundDrains();

  expect(getTask(db, task.id)).toBeNull();
  expect(getWait(db, task.id)).toBeNull();
  expect(await wakeDueWaits(app, LATE)).toBe(0);
  expect(calls).toHaveLength(0);
  expect(audits(db, task.id, "wait_cancelled")).toHaveLength(1);
});

test("merging into a waiting task keeps its wait and the merge record survives the resume", async () => {
  const db = freshDb();
  const { app, task } = await suspended(db);
  const dup = insertTask(db, { ...sample, externalId: "m9" });

  mergeTasks(app, dup.id, task.id);
  await settleBackgroundDrains();
  expect(getWait(db, task.id)).not.toBeNull();

  await wakeDueWaits(app, LATE);
  const after = getTask(db, task.id)!;
  expect(after.state).toBe("assigned_human");
  expect(after.context.mergedFrom as unknown[]).toHaveLength(1);
});

test("re-triage of a type skips its waiting tasks", async () => {
  const db = freshDb();
  const { app, task, type, providerCalls } = await suspended(db);
  const before = providerCalls();

  await retriageOpenTasksForType(app, type.id);

  expect(providerCalls()).toBe(before);
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();
});

test("a resume whose step throws fails the task, and the wait is already gone", async () => {
  const db = freshDb();
  const h = harness(db, ["drafted"], { failTool: "chase" });
  const { task } = setup(db, waitRule());
  await runRuleForTask(h.app, task);

  const after = await resumeWait(h.app, task.id, "timed_out", "timer");

  expect(after?.state).toBe("failed");
  expect(after?.context.error).toContain("mail server down");
  expect(getTask(db, task.id)?.state).toBe("failed");
  expect(getWait(db, task.id)).toBeNull();
});

test("a resume whose pinned rule is gone fails the task with that message", async () => {
  const db = freshDb();
  const { app, task, rule } = await suspended(db);
  db.query("DELETE FROM rules WHERE id = ?").run(rule.id);

  const after = await resumeWait(app, task.id, "done", "human");

  expect(after?.state).toBe("failed");
  expect(String(after?.context.error)).toContain(rule.id);
  expect(getWait(db, task.id)).toBeNull();
});

test("waits survive a restart: fresh deps over the same db wake them", async () => {
  const db = freshDb();
  const { task } = await suspended(db);

  const restarted = harness(db, []);
  expect(await wakeDueWaits(restarted.app, LATE)).toBe(1);

  expect(getTask(db, task.id)?.state).toBe("assigned_human");
  expect(restarted.calls).toHaveLength(1);
  expect(restarted.calls[0]!.input.draft).toBe("drafted");
});

test("a draft edited while the task waits survives the resume", async () => {
  const db = freshDb();
  const gate = waitRule({
    wait: { until: undefined, endsOn: ["human"] },
    before: [
      {
        id: "review",
        type: "assign",
        to: "human",
        open: [{ kind: "draft", label: "Reply", content: "{{context.draft}}" }],
      },
    ],
  });
  const { app, task } = await suspended(db, gate);
  const waiting = getTask(db, task.id)!;
  expect(waiting.assignee).toBe("human");
  expect(waiting.context.handoff).toEqual([{ kind: "draft", label: "Reply", content: "drafted" }]);

  // What the per-draft edit route does while the task waits.
  updateTask(db, task.id, {
    context: { ...waiting.context, handoff: [{ kind: "draft", label: "Reply", content: "edited by hand" }] },
  });

  const after = await resumeWait(app, task.id, "done", "human");

  expect(after?.state).toBe("assigned_human");
  expect(after?.context.handoff).toEqual([{ kind: "draft", label: "Reply", content: "edited by hand" }]);
  expect(getTask(db, task.id)?.context.handoff).toEqual([{ kind: "draft", label: "Reply", content: "edited by hand" }]);
});

/** Puts one send-backed draft with the given status on a waiting task, as the send route would. */
function setDraftSendStatus(db: Db, taskId: string, status: "ready" | "sending" | "sent" | "failed") {
  const current = getTask(db, taskId)!;
  updateTask(db, taskId, {
    context: {
      ...current.context,
      handoff: [
        {
          kind: "draft",
          label: "Reply",
          content: "drafted",
          send: { server: "mail", tool: "reply", input: { body: "drafted" }, bodyField: "body", ruleId: null, status },
        },
      ],
    },
  });
}

test("a resume is refused while a draft is being sent: the wait row and waiting state stay", async () => {
  const db = freshDb();
  const { app, task, calls } = await suspended(db);
  setDraftSendStatus(db, task.id, "sending");

  expect(waitHasSendInFlight(app, task.id)).toBe(true);
  expect(await resumeWait(app, task.id, "done", "human")).toBeNull();
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();
  expect(audits(db, task.id, "wait_resumed")).toHaveLength(0);

  // The timer skips it without crashing, and the row is there for the next tick.
  expect(await wakeDueWaits(app, LATE)).toBe(0);
  expect(await wakeDueWaits(app, LATE + 1)).toBe(0);
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(getWait(db, task.id)).not.toBeNull();
  expect(calls).toHaveLength(0);
});

for (const settled of ["sent", "failed", "ready"] as const) {
  test(`a resume goes through once the draft's send is ${settled}`, async () => {
    const db = freshDb();
    const { app, task, calls } = await suspended(db);
    setDraftSendStatus(db, task.id, "sending");
    expect(await wakeDueWaits(app, LATE)).toBe(0);

    setDraftSendStatus(db, task.id, settled);
    expect(waitHasSendInFlight(app, task.id)).toBe(false);
    expect(await wakeDueWaits(app, LATE)).toBe(1);
    const after = getTask(db, task.id)!;
    expect(after.state).toBe("assigned_human");
    expect(getWait(db, task.id)).toBeNull();
    expect(calls).toHaveLength(1);
    expect((after.context.handoff as { send: { status: string } }[])[0]!.send.status).toBe(settled);
  });
}

test("a priority un-pinned while the task waits is not pinned again by the resume", async () => {
  const db = freshDb();
  const h = harness(db, ["drafted"]);
  const { task } = setup(db, waitRule());
  setTaskPriority(h.app, task.id, "urgent");
  const waiting = await runRuleForTask(h.app, getTask(db, task.id)!);
  expect(waiting.state).toBe("waiting");
  expect(getWait(db, task.id)!.suspended.context.priorityOverride).toBe(true);

  setTaskPriority(h.app, task.id, "auto");
  expect(getTask(db, task.id)!.context.priorityOverride).toBeUndefined();

  const after = await resumeWait(h.app, task.id, "done", "human");
  expect(after?.state).toBe("assigned_human");
  expect(after?.context.priorityOverride).toBeUndefined();
  expect(getTask(db, task.id)!.context.priorityOverride).toBeUndefined();
});

test("an assign to AI before a wait does not start the AI completion while the task waits", async () => {
  const db = freshDb();
  const h = harness(db, ["drafted"]);
  let agentRuns = 0;
  h.app.runAgent = {
    id: "stub-agent",
    async run() {
      agentRuns += 1;
      return { text: "done", toolCalls: [] };
    },
  };
  const { task } = setup(db, waitRule({ before: [{ id: "to-ai", type: "assign", to: "ai" }] }));

  const result = await runRuleForTask(h.app, task);
  await Bun.sleep(0);

  expect(result.state).toBe("waiting");
  expect(result.assignee).toBe("ai");
  expect(agentRuns).toBe(0);
});

test("a resumed run may suspend again at a later wait", async () => {
  const db = freshDb();
  const ladder = waitRule({
    after: [
      {
        id: "w2",
        type: "wait",
        output: "outcome2",
        who: "customer",
        until: { after: "30d" },
        endsOn: [],
      },
    ],
  });
  const { app, task } = await suspended(db, ladder);

  await wakeDueWaits(app, LATE);
  const again: Task = getTask(db, task.id)!;
  expect(again.state).toBe("waiting");
  expect(getWait(db, task.id)?.suspended.stepId).toBe("w2");
  expect(again.context.outcome).toBe("timed_out");
});

// --- dunning ladder, end to end on an injected clock ---

const D0 = Date.parse(`${DUNNING_DEADLINE}T00:00:00.000Z`);

function dunningTask(db: Db) {
  const h = harness(db, [RELEVANT]);
  const type = insertTaskType(db, { name: "Overdue invoice", description: "d" });
  activateRule(db, insertRule(db, { typeId: type.id, definition: dunningRule }).id);
  const task = updateTask(db, insertTask(db, sample).id, { typeId: type.id, deadline: DUNNING_DEADLINE });
  h.app.now = () => D0;
  return { ...h, task };
}

test("dunning ladder: chase at +31d, reply before +61d resumes as replied, chase called once", async () => {
  const db = freshDb();
  const { app, task, calls } = dunningTask(db);

  const started = await runRuleForTask(app, task);
  expect(started.state).toBe("waiting");
  expect(getWait(db, task.id)?.wakeAt).toBe(new Date(D0 + 31 * DAY).toISOString());

  expect(await wakeDueWaits(app, D0 + 31 * DAY - 1)).toBe(0);
  expect(calls).toHaveLength(0);

  app.now = () => D0 + 31 * DAY;
  expect(await wakeDueWaits(app, D0 + 31 * DAY)).toBe(1);
  expect(calls.map((c) => c.tool)).toEqual(["send_reminder"]);
  expect(getTask(db, task.id)?.state).toBe("waiting");
  expect(getWait(db, task.id)?.wakeAt).toBe(new Date(D0 + 61 * DAY).toISOString());

  // Nothing between the two rungs.
  expect(await wakeDueWaits(app, D0 + 61 * DAY - 1)).toBe(0);

  app.now = () => D0 + 40 * DAY;
  updateTask(db, task.id, { body: "Paid yesterday" });
  const replied = await onTaskChanged(app, getTask(db, task.id)!, [newItem("m2")]);

  expect(replied.state).toBe("assigned_human");
  expect(replied.context.second).toBe("replied");
  expect(replied.assignee).toBe("human");
  expect(getWait(db, task.id)).toBeNull();
  expect(await wakeDueWaits(app, D0 + 90 * DAY)).toBe(0);
  expect(calls).toHaveLength(1);
});

test("dunning ladder: no reply by +61d resumes as timed_out with the escalation, chase called once", async () => {
  const db = freshDb();
  const { app, task, calls } = dunningTask(db);

  await runRuleForTask(app, task);
  expect(await wakeDueWaits(app, D0 + 31 * DAY - 1)).toBe(0);
  expect(await wakeDueWaits(app, D0 + 31 * DAY)).toBe(1);
  expect(getTask(db, task.id)?.state).toBe("waiting");

  expect(await wakeDueWaits(app, D0 + 61 * DAY - 1)).toBe(0);
  expect(await wakeDueWaits(app, D0 + 61 * DAY)).toBe(1);

  const after = getTask(db, task.id)!;
  expect(after.state).toBe("assigned_human");
  expect(after.assignee).toBe("human");
  expect(after.context.first).toBe("timed_out");
  expect(after.context.second).toBe("timed_out");
  expect(JSON.stringify(after.context)).toContain("ESCALATION");
  expect(getWait(db, task.id)).toBeNull();
  expect(calls).toHaveLength(1);
  expect(audits(db, task.id, "wait_resumed").map((e) => e.data.outcome)).toEqual(["timed_out", "timed_out"]);
});
