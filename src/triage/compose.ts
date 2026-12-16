import { z } from "zod";
import { completeJson, type AiProvider } from "../ai/provider";
import type { Task } from "../domain/task";

export interface ChainProposal {
  steps: { typeId: string; reason: string }[];
}

const responseSchema = z.object({
  steps: z.array(z.object({ typeId: z.string(), reason: z.string() })),
});

export const COMPOSE_SYSTEM = `You decide whether a work item is best handled as a chain of existing task types, run one after another, each as its own task.

Propose a chain only when the item clearly consists of two or more pieces of work that existing types already know how to do (for example a new hire: order a laptop, create an account). Use only the type ids you are given, in the order they should run. Do not invent steps. If the item is a single piece of work or no existing types fit, return no steps.

Reply with JSON only:
{ "steps": [ { "typeId": "<id from the list>", "reason": "<why this step is needed>" } ] }`;

/**
 * Asks the model whether `task` decomposes into a chain of the given types
 * (which should be types that can run). Null when there is no chain: fewer
 * than two known steps, or an unusable reply. Never throws on a bad reply.
 */
export async function composeProposal(
  provider: AiProvider,
  task: Task,
  types: { id: string; name: string; description: string }[],
): Promise<ChainProposal | null> {
  if (types.length === 0) return null;
  const catalogue = types.map((t) => `- id: ${t.id} | ${t.name} — ${t.description}`).join("\n");
  const content = `Task title: ${task.title}
Task body:
${task.body}

Available task types:
${catalogue}`;

  let response: z.infer<typeof responseSchema>;
  try {
    response = await completeJson(
      provider,
      { system: COMPOSE_SYSTEM, messages: [{ role: "user", content }], maxTokens: 1500 },
      responseSchema,
    );
  } catch {
    return null;
  }

  const known = new Set(types.map((t) => t.id));
  const steps = response.steps.filter((s) => known.has(s.typeId));
  return steps.length >= 2 ? { steps } : null;
}
