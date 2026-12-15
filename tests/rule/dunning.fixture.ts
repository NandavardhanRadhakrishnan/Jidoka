import type { RuleDefinition } from "../../src/domain/rule";

/** Task deadline the ladder's offsets are measured from. */
export const DUNNING_DEADLINE = "2026-01-01";

/**
 * A dunning ladder with no new syntax: wait to day +31, chase once, wait to
 * +61 for a reply, then hand to a human either way (with an escalation note
 * when the customer never answered).
 */
export const dunningRule: RuleDefinition = {
  steps: [
    {
      id: "wait31",
      type: "wait",
      output: "first",
      who: "{{task.title}}",
      until: { deadlineOffset: "+31d" },
      endsOn: [],
      note: "first chase due",
    },
    {
      id: "chase",
      type: "mcp_tool",
      server: "ledger",
      tool: "send_reminder",
      input: { subject: "{{task.title}}" },
      output: "chased",
    },
    {
      id: "wait61",
      type: "wait",
      output: "second",
      who: "customer",
      until: { deadlineOffset: "+61d" },
      endsOn: ["reply"],
      note: "waiting for payment or a reply",
    },
    {
      id: "by-outcome",
      type: "branch",
      on: "second",
      cases: {
        replied: [{ id: "to-human-replied", type: "assign", to: "human", note: "Customer replied; review" }],
        timed_out: [
          {
            id: "to-human-escalated",
            type: "assign",
            to: "human",
            note: "ESCALATION: no reply 61 days after the deadline",
          },
        ],
      },
      default: [{ id: "to-human-default", type: "assign", to: "human" }],
    },
  ],
};
