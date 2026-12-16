import { test, expect } from "bun:test";
import { composeProposal } from "../../src/triage/compose";
import type { AiProvider } from "../../src/ai/provider";
import type { Task } from "../../src/domain/task";

const task = { id: "t1", title: "Onboard Dana", body: "Starts Monday" } as Task;
const types = [
  { id: "a", name: "Order laptop", description: "d" },
  { id: "b", name: "Create account", description: "d" },
];

function stub(text: string): AiProvider {
  return { id: "stub", async complete() { return { text, toolCalls: [] }; } };
}

test("parses a two-step reply", async () => {
  const reply = JSON.stringify({ steps: [{ typeId: "a", reason: "r1" }, { typeId: "b", reason: "r2" }] });
  expect(await composeProposal(stub(reply), task, types)).toEqual({
    steps: [{ typeId: "a", reason: "r1" }, { typeId: "b", reason: "r2" }],
  });
});

test("null for one step", async () => {
  const reply = JSON.stringify({ steps: [{ typeId: "a", reason: "r1" }] });
  expect(await composeProposal(stub(reply), task, types)).toBeNull();
});

test("drops unknown type ids", async () => {
  const reply = JSON.stringify({ steps: [{ typeId: "a", reason: "r1" }, { typeId: "zzz", reason: "x" }] });
  expect(await composeProposal(stub(reply), task, types)).toBeNull();
  const three = JSON.stringify({
    steps: [{ typeId: "a", reason: "1" }, { typeId: "zzz", reason: "x" }, { typeId: "b", reason: "2" }],
  });
  expect((await composeProposal(stub(three), task, types))?.steps.map((s) => s.typeId)).toEqual(["a", "b"]);
});

test("null on malformed JSON, and for an empty type list without calling", async () => {
  expect(await composeProposal(stub("not json"), task, types)).toBeNull();
  let calls = 0;
  const counting: AiProvider = { id: "s", async complete() { calls++; return { text: "", toolCalls: [] }; } };
  expect(await composeProposal(counting, task, [])).toBeNull();
  expect(calls).toBe(0);
});
