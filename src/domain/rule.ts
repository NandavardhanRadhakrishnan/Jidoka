import { z } from "zod";

export type RuleStatus = "draft" | "active" | "superseded";

const AiStep = z.object({
  id: z.string(),
  type: z.literal("ai"),
  prompt: z.string(),
  /** Catalog id from src/ai/models.ts. Unset falls back to config.ai.model. */
  model: z.string().optional(),
  output: z.string(),
});

const AgentStep = z.object({
  id: z.string(),
  type: z.literal("agent"),
  prompt: z.string(),
  /**
   * Tools the step may use. May be empty: a toolless agent step is still a real
   * session — it reasons over the task and leaves a conversation a human can
   * resume from a handoff, which is the only option when no MCP server is
   * configured.
   */
  tools: z.array(z.string()).default([]),
  maxIterations: z.number().int().min(1).max(20).default(6),
  /** Catalog id from src/ai/models.ts. Unset falls back to config.agent.model. */
  model: z.string().optional(),
  /**
   * Context key holding a prior run's session id. When set and that key holds
   * a value, this step resumes that Agent SDK session instead of starting a
   * fresh one — the mechanism a follow-up pass uses to continue the same
   * conversation a first pass started.
   */
  resumeSessionFrom: z.string().optional(),
  output: z.string(),
});

const McpToolStep = z.object({
  id: z.string(),
  type: z.literal("mcp_tool"),
  server: z.string(),
  tool: z.string(),
  input: z.record(z.string(), z.unknown()).default({}),
  output: z.string(),
});

/**
 * What a human should have open when they pick the task up: the source item, a
 * prepared draft, or a command that resumes the agent session the rule
 * already ran. Every field is templated like the rest of a rule.
 */
/** A prepared MCP call: plain data, so a later mid-flow human gate can reuse it. */
export const ToolCallSchema = z.object({
  server: z.string(),
  tool: z.string(),
  input: z.record(z.string(), z.unknown()),
});

export type ToolCall = z.infer<typeof ToolCallSchema>;

export const HandoffTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), label: z.string(), url: z.string() }),
  z.object({
    kind: z.literal("draft"),
    label: z.string(),
    content: z.string(),
    /**
     * A write Jidoka prepares but never runs itself: the human edits the draft,
     * confirms, and sends. `bodyField` names the input argument the draft text fills.
     */
    send: ToolCallSchema.extend({ bodyField: z.string() }).optional(),
  }),
  z.object({ kind: z.literal("command"), label: z.string(), command: z.string() }),
  z.object({
    kind: z.literal("session"),
    label: z.string(),
    /** Context key holding the session id an agent step produced. */
    sessionId: z.string(),
  }),
]);

export type HandoffTarget = z.infer<typeof HandoffTargetSchema>;

/**
 * What the AI should do to complete a task assigned to it. Deliberately not
 * `AgentStep` reused verbatim: an assign step's AI work is terminal (nothing
 * downstream in the rule reads its output), so it only needs the fields that
 * actually transfer to that machinery — not `id`/`output`/`resumeSessionFrom`,
 * which exist for a step other steps can address mid-rule.
 */
const AgentTaskSpec = z.object({
  prompt: z.string(),
  tools: z.array(z.string()).default([]),
  maxIterations: z.number().int().min(1).max(20).default(6),
  /** Catalog id from src/ai/models.ts. Unset falls back to config.agent.model. */
  model: z.string().optional(),
});

export type AgentTaskSpec = z.infer<typeof AgentTaskSpec>;

const AssignStep = z.object({
  id: z.string(),
  type: z.literal("assign"),
  to: z.enum(["ai", "human"]),
  note: z.string().optional(),
  /** Handoff targets; only meaningful when assigning to a human. */
  open: z.array(HandoffTargetSchema).optional(),
  /**
   * What the AI should do; only meaningful when `to === "ai"`. Unset falls
   * back to a default: the task's title and body as the prompt, no tools,
   * a low iteration cap.
   */
  agentTask: AgentTaskSpec.optional(),
  /**
   * Roster person this task goes to by default; only with `to: "human"`. A
   * person the source reports as the item's assignee takes precedence.
   */
  person: z.string().optional(),
}).refine((step) => step.person === undefined || step.to === "human", {
  message: "person can only be set when assigning to a human",
  path: ["person"],
});

const CallRuleStep = z.object({
  id: z.string(),
  type: z.literal("call_rule"),
  typeId: z.string(),
  version: z.number().int().positive(),
});

export type WaitOutcome = "replied" | "done" | "timed_out";
export type WaitEnd = "reply" | "human";

const WaitUntilSchema = z.union([z.object({ after: z.string() }), z.object({ deadlineOffset: z.string() })]);
export type WaitUntil = z.infer<typeof WaitUntilSchema>;

/**
 * Parks the task in `waiting` until a timer, a reply, or a human ends it. Needs
 * `until` or an `endsOn` containing "human" (checked at run time, not here).
 */
const WaitStep = z.object({
  id: z.string(),
  type: z.literal("wait"),
  output: z.string(),
  who: z.string(),
  until: WaitUntilSchema.optional(),
  endsOn: z.array(z.enum(["reply", "human"])).default([]),
  note: z.string().optional(),
});

/** Spawns a child task of another type; the chain runner waits on it. */
const SpawnStep = z.object({
  id: z.string(),
  type: z.literal("spawn"),
  output: z.string(),
  taskType: z.string(),
  title: z.string().optional(),
  brief: z.string().optional(),
  pass: z.array(z.string()).optional(),
});

export type RuleStep =
  | z.infer<typeof AiStep>
  | z.infer<typeof AgentStep>
  | z.infer<typeof McpToolStep>
  | z.infer<typeof AssignStep>
  | z.infer<typeof CallRuleStep>
  | z.infer<typeof WaitStep>
  | z.infer<typeof SpawnStep>
  | { id: string; type: "branch"; on: string; cases: Record<string, RuleStep[]>; default?: RuleStep[] };

export const RuleStepSchema: z.ZodType<RuleStep> = z.lazy(() =>
  z.discriminatedUnion("type", [
    AiStep,
    AgentStep,
    McpToolStep,
    AssignStep,
    CallRuleStep,
    WaitStep,
    SpawnStep,
    z.object({
      id: z.string(),
      type: z.literal("branch"),
      on: z.string(),
      cases: z.record(z.string(), z.array(RuleStepSchema)),
      default: z.array(RuleStepSchema).optional(),
    }),
  ]),
);

export const RuleDefinitionSchema = z.object({
  steps: z.array(RuleStepSchema).min(1),
});

export type RuleDefinition = z.infer<typeof RuleDefinitionSchema>;

export interface Rule {
  id: string;
  /** Null for a one-off rule owned by a single task. */
  typeId: string | null;
  ownerTaskId: string | null;
  version: number;
  status: RuleStatus;
  definition: RuleDefinition;
  createdAt: string;
}

export interface NewRule {
  typeId: string | null;
  ownerTaskId?: string | null;
  definition: RuleDefinition;
}
