import type { RuleDefinition } from "../../src/domain/rule";

/**
 * Quote -> contract -> invoice as a chain of three spawns, the worked example
 * in the rule builder's prompt (src/rule/builder.ts, BUILDER_SYSTEM). The type
 * ids are passed in because they are generated per database.
 */
export function quoteChainRule(ids: { quote: string; contract: string; invoice: string }): RuleDefinition {
  return {
    steps: [
      { id: "c1", type: "spawn", taskType: ids.quote, output: "quote" },
      {
        id: "c2",
        type: "spawn",
        taskType: ids.contract,
        brief: "Draw up a contract from this quote: {{chain.quote.note}}",
        pass: ["quote"],
        output: "contract",
      },
      {
        id: "c3",
        type: "spawn",
        taskType: ids.invoice,
        brief: "Invoice per the contract: {{chain.contract.note}}",
        output: "invoice",
      },
      {
        id: "by-invoice",
        type: "branch",
        on: "invoice",
        cases: {
          done: [{ id: "to-human-done", type: "assign", to: "human", note: "Chain finished; review" }],
          skipped: [{ id: "to-human-skipped", type: "assign", to: "human", note: "Invoice step skipped" }],
        },
        default: [{ id: "to-human-default", type: "assign", to: "human" }],
      },
    ],
  };
}
