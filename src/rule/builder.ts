import type { AiProvider, ToolSpec } from "../ai/provider";
import type { ModelOption } from "../ai/models";
import {
  RuleDefinitionSchema,
  type RuleDefinition,
  type RuleStep,
} from "../domain/rule";
import type { Hint } from "../domain/hint";
import type { TaskType } from "../domain/taskType";
import { TOOL_SEPARATOR } from "../mcp/names";
import { parseDuration, parseOffset } from "./duration";
import { validateChain, type ChainTypeInfo } from "./chain";

export const BUILDER_SYSTEM = `You turn a plain-language description of how to handle a kind of task into a rule definition.

The rule runs automatically for every task of its type. Reply with JSON only:
{ "steps": [ ... ] }

Step shapes:
- { "id": "s1", "type": "ai", "prompt": "<prompt, may use {{task.title}}, {{task.body}}, {{task.metadata.<key>}}, {{context.<key>}}>", "model": "<catalog id, or omit>", "output": "<context key>" }
- { "id": "s1b", "type": "agent", "prompt": "<what to find out and what to produce>", "tools": ["<server>__<tool>", ...], "maxIterations": 6, "model": "<catalog id, or omit>", "resumeSessionFrom": "<context key, or omit>", "output": "<context key>" }
  "tools" may be an empty list. "resumeSessionFrom" names the context key holding an earlier run's session id (an agent step's session lands at "<its output>_session"); when that key has a value, the step continues that conversation instead of starting fresh. A toolless agent step still runs a real session and leaves a conversation a human can resume from a handoff, which is what you want when no MCP tools are available.
- { "id": "s2", "type": "mcp_tool", "server": "<server>", "tool": "<tool>", "input": { ... }, "output": "<context key>" }
- { "id": "s3", "type": "branch", "on": "<context key>", "cases": { "<value>": [ ...steps ] }, "default": [ ...steps ] }
- { "id": "s4", "type": "assign", "to": "ai" | "human", "person": "<roster person id, only with \"human\", optional>", "note": "<optional note>", "open": [ ...handoff targets ] }
- { "id": "s5", "type": "wait", "who": "<who or what is waited on>", "until": { "after": "3d" } | { "deadlineOffset": "+31d" }, "endsOn": ["reply" | "human"], "note": "<optional>", "output": "<context key>" }
  A wait parks the task until the timer in "until" fires ("after" is elapsed time, "deadlineOffset" is relative to the task's deadline, e.g. "+31d" or "-2d"), a reply arrives (if "endsOn" has "reply"), or a person marks it done (if "endsOn" has "human"). The outcome lands in the output key as replied, done or timed_out; branch on it.
- { "id": "s6", "type": "spawn", "taskType": "<task type id from the chain catalogue>", "title": "<optional title for the child task, may use templates>", "brief": "<optional instructions for the child, may use templates>", "pass": ["<earlier spawn output>", ...], "output": "<context key>" }
  A spawn creates a child task of an existing task type, runs that type's own rule on it, and parks this task until the child finishes. Spawns run one after another. "title" and "brief" may use {{task.title}}, {{task.body}}, {{context.<key>}} and {{chain.<output>.note}}, the note the child of an earlier spawn left when it finished (<output> is that spawn's "output" key). "pass" lists earlier spawn outputs whose results are handed to the child. The spawn's own output key holds "done" or "skipped" once the child ends; branch on a spawn's output: done or skipped.

Handoff targets (only on an assign to "human") are what the person should have in
front of them when they pick the task up:
- { "kind": "url", "label": "The email", "url": "{{task.url}}" }
- { "kind": "draft", "label": "Suggested reply", "content": "{{context.reply}}" }
- { "kind": "draft", "label": "Suggested reply", "content": "{{context.reply}}", "send": { "server": "<server>", "tool": "<tool>", "input": { "to": "{{task.metadata.from}}" }, "bodyField": "body" } }
  A draft with "send" gets a Send button: the person edits the draft, approves the exact call, and only then does it run, once. "bodyField" names the input argument the draft text fills (do not repeat it in "input"). Use "send" only for a write someone should approve before it happens (an email reply, a comment, a payment), and only with a tool listed as available; a plain draft with no "send" is just text to copy.
- { "kind": "session", "label": "Review conversation", "sessionId": "{{context.<agent step output>_session}}" }
- { "kind": "command", "label": "Check out the PR", "command": "gh pr checkout 123" }

Rules:
- Use an "ai" step for a single self-contained judgement (summarize, classify, draft) over what the task already contains.
- Use an "agent" step when gathering context needs an unknown number of lookups — "read the related mails", "find the matching order" — and list exactly the tools it may use, or when the point is to leave a session a human will resume, in which case the tools list may be empty.
- Use an "mcp_tool" step when the exact call is known in advance.
- Set "person" on an assign-to-human step only when the description names who should get these tasks, using the id from the roster list; otherwise omit it. A person the source reports as a task's assignee takes precedence at run time.
- When assigning to a human, add handoff targets so they do not have to go hunting: the source item's URL when the task has one, any draft the rule produced, and a session target for an agent step whose conversation is worth resuming (its id is at "<that step's output>_session").
- Step ids are unique within the rule.
- A wait is a mid-flow step, never the last step: after it, branch on its output key (values replied, done, timed_out) and assign in every branch. In short, every wait must end: give it "until", or "human" in "endsOn". Each wait needs its own output key.
- Worked example, a payment-chase ladder: wait { "deadlineOffset": "+31d", "endsOn": ["reply"] }, then send or draft the chase (an mcp_tool step, or an assign draft with "send"), then wait { "deadlineOffset": "+61d", "endsOn": ["reply"] }, then branch on that wait's output (replied, timed_out), assigning to a human in every branch.
- Spawn: prefer existing types over inventing steps. Only spawn task types from the chain catalogue that have an active rule, by their exact id; if no existing type does the job, do the work in an ai, agent or mcp_tool step instead. Each spawn needs its own unique output key, and a rule with spawns must still end on an assign step in every branch.
- Worked example, quote to contract to invoice: spawn { "id": "c1", "taskType": "<Quote id>", "output": "quote" }, then spawn { "id": "c2", "taskType": "<Contract id>", "brief": "Draw up a contract from this quote: {{chain.quote.note}}", "pass": ["quote"], "output": "contract" }, then spawn { "id": "c3", "taskType": "<Invoice id>", "brief": "Invoice per the contract: {{chain.contract.note}}", "output": "invoice" }, then branch on "invoice" (done, skipped) and assign in every branch.
- Every rule ends on an assign step in every branch — a task must never finish unassigned.
- Only use mcp_tool steps for tools listed as available; use the exact server and tool names given.
- When a step branches on an AI classification, make the ai step's prompt state the exact allowed output values, and use those values as the branch case keys.
- If this type's tasks are one message in an ongoing conversation (an email thread, an issue with comments, a chat), the task can come back for a follow-up pass when the conversation moves on. Make sure the rule reads the full history before responding — use a read tool that returns the comments or prior messages, not just the single item's own fields — and give an agent step that may run again "resumeSessionFrom": "<that step's output>_session", so a follow-up pass continues the same conversation instead of drafting from scratch. On a follow-up pass "{{context.isFollowUp}}" is "true".`;

export interface BuilderPerson {
  id: string;
  name: string;
  org?: string | null;
}

export interface BuildInput {
  type: TaskType;
  description: string;
  tools: ToolSpec[];
  models: ModelOption[];
  /** Task types a `spawn` step may name; their catalogue joins the prompt and spawns are validated against them. */
  chainTypes?: ChainTypeInfo[];
  /** Roster people an assign step may name; their ids join the prompt and `person` is validated against them. */
  people?: BuilderPerson[];
  previousRule?: { definition: RuleDefinition; hints: Hint[] };
}

function toolCatalog(tools: ToolSpec[]): string {
  if (!tools.length) return "(no MCP tools are configured — do not use mcp_tool steps)";
  return tools
    .map((t) => {
      const index = t.name.indexOf(TOOL_SEPARATOR);
      const server = t.name.slice(0, index);
      const tool = t.name.slice(index + TOOL_SEPARATOR.length);
      return `- ${t.name} (server: ${server}, tool: ${tool}) — ${t.description}\n  input schema: ${JSON.stringify(t.inputSchema)}`;
    })
    .join("\n");
}

function modelCatalogText(models: ModelOption[]): string {
  return models.map((m) => `- ${m.id} — ${m.blurb}`).join("\n");
}

function chainCatalog(types: ChainTypeInfo[]): string {
  const usable = types.filter((t) => t.hasActiveRule);
  if (!usable.length) return "(no task types have an active rule — do not use spawn steps)";
  return usable.map((t) => `- id: ${t.id} | ${t.name}`).join("\n");
}

function rosterCatalog(people: BuilderPerson[]): string {
  if (!people.length) return "(the roster is empty — do not set \"person\")";
  return people.map((p) => `- id: ${p.id} | ${p.name}${p.org ? ` (${p.org})` : ""}`).join("\n");
}

function hintStepLabel(definition: RuleDefinition, stepId: string): string {
  const step = collectSteps(definition.steps).find((s) => s.id === stepId);
  if (step && (step.type === "ai" || step.type === "agent" || step.type === "mcp_tool")) {
    return `${stepId} (output: ${step.output})`;
  }
  return stepId;
}

function previousRuleSection(input: BuildInput): string {
  const { definition, hints } = input.previousRule!;
  const hintLines = hints
    .map((h) => {
      const label = hintStepLabel(definition, h.stepId);
      const excerpt = h.excerpt ? ` (excerpt: ${h.excerpt})` : "";
      return `- step ${label}: ${h.text}${excerpt}`;
    })
    .join("\n");

  return `

Previous active rule (preserve every step except what the description above says needs to change, unless a preserved step falls short of the Rules in your instructions — the rule may predate them, so bring such steps up to date):
${JSON.stringify(definition, null, 2)}

Corrections learned from reviewing past outputs of specific steps (fold whichever are still relevant into the new prompts you write for the corresponding steps):
${hintLines || "(none)"}`;
}

function userMessage(input: BuildInput): string {
  const base = `Task type: ${input.type.name}
Type description: ${input.type.description}

How the user wants these tasks handled:
${input.description}

Available MCP tools:
${toolCatalog(input.tools)}

Available models (set "model" on every "ai" and "agent" step to the best-fit id below; omit only if truly indifferent):
${modelCatalogText(input.models)}${
    input.chainTypes
      ? `

Task types a spawn step may create (use the id as "taskType"):
${chainCatalog(input.chainTypes)}`
      : ""
  }${
    input.people
      ? `

Roster people an assign step may name (use the id as "person"):
${rosterCatalog(input.people)}`
      : ""
  }`;

  if (!input.previousRule) return base;
  return base + previousRuleSection(input);
}

function collectSteps(steps: RuleStep[]): RuleStep[] {
  return steps.flatMap((step) =>
    step.type === "branch"
      ? [step, ...collectSteps([...Object.values(step.cases).flat(), ...(step.default ?? [])])]
      : [step],
  );
}

export function validateReferences(
  definition: RuleDefinition,
  tools: ToolSpec[],
  models: ModelOption[],
  chainTypes?: ChainTypeInfo[],
  people?: { id: string }[],
): string[] {
  const available = new Set(tools.map((t) => t.name));
  const availableModels = new Set(models.map((m) => m.id));
  const problems: string[] = [];
  const seen = new Set<string>();
  const waitOutputs = new Set<string>();

  for (const step of collectSteps(definition.steps)) {
    if (seen.has(step.id)) problems.push(`duplicate step id: ${step.id}`);
    seen.add(step.id);

    if (step.type === "mcp_tool") {
      const name = `${step.server}${TOOL_SEPARATOR}${step.tool}`;
      if (!available.has(name)) {
        problems.push(`unknown tool "${step.server}/${step.tool}" — it is not in the available tool list`);
      }
    }

    if (step.type === "assign") {
      if (step.person && people && !people.some((p) => p.id === step.person)) {
        problems.push(`unknown person "${step.person}" in assign step ${step.id}`);
      }
      for (const target of step.open ?? []) {
        if (target.kind === "draft" && target.send) {
          const name = `${target.send.server}${TOOL_SEPARATOR}${target.send.tool}`;
          if (!available.has(name)) {
            problems.push(`unknown tool "${target.send.server}/${target.send.tool}" in the send of draft "${target.label}" — it is not in the available tool list`);
          }
        }
      }
    }

    if (step.type === "wait") {
      if (!step.until && !step.endsOn.includes("human")) {
        problems.push(`wait step ${step.id} can never end: give it "until" or "human" in endsOn`);
      }
      if (step.until && "after" in step.until && parseDuration(step.until.after) === null) {
        problems.push(`invalid duration "${step.until.after}" in wait step ${step.id}`);
      }
      if (step.until && "deadlineOffset" in step.until && parseOffset(step.until.deadlineOffset) === null) {
        problems.push(`invalid deadlineOffset "${step.until.deadlineOffset}" in wait step ${step.id}`);
      }
      if (waitOutputs.has(step.output)) problems.push(`duplicate wait output: ${step.output}`);
      waitOutputs.add(step.output);
    }

    if (step.type === "agent") {
      for (const name of step.tools) {
        if (!available.has(name)) {
          problems.push(`unknown tool "${name}" — it is not in the available tool list`);
        }
      }
    }

    if ((step.type === "ai" || step.type === "agent") && step.model && !availableModels.has(step.model)) {
      problems.push(`unknown model "${step.model}" — it is not in the available model list`);
    }
  }

  const endsAssigned = (steps: RuleStep[]): boolean => {
    const last = steps.at(-1);
    if (!last) return false;
    if (last.type === "assign") return true;
    if (last.type === "branch") {
      const branches = [...Object.values(last.cases), last.default ?? []];
      return branches.every((branch) => endsAssigned(branch));
    }
    return false;
  };
  if (!endsAssigned(definition.steps)) {
    problems.push("the rule must end on an assign step in every branch");
  }

  if (chainTypes) problems.push(...validateChain(definition, chainTypes));

  return problems;
}

export async function buildRule(
  provider: AiProvider,
  input: BuildInput,
): Promise<RuleDefinition> {
  let feedback = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    const content = attempt === 0 ? userMessage(input) : `${userMessage(input)}

Your previous attempt was rejected: ${feedback}
Fix it and reply with corrected JSON only.`;

    const result = await provider.complete({
      system: BUILDER_SYSTEM,
      messages: [{ role: "user", content }],
      maxTokens: 8000,
    });

    const parsed = RuleDefinitionSchema.safeParse(extractJson(result.text));
    if (!parsed.success) {
      feedback = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      continue;
    }

    const problems = validateReferences(parsed.data, input.tools, input.models, input.chainTypes, input.people);
    if (problems.length) {
      feedback = problems.join("; ");
      continue;
    }

    return parsed.data;
  }

  throw new Error(`rule builder failed after a retry: ${feedback}`);
}

function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.search(/[{[]/);
  if (start === -1) throw new Error("builder returned no JSON");
  return JSON.parse(candidate.slice(start));
}
