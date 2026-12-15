import { test, expect } from "bun:test";
import { parseDuration, parseOffset, computeWakeAt } from "../../src/rule/duration";

test("parseDuration reads <n>m|h|d", () => {
  expect(parseDuration("3d")).toBe(259_200_000);
  expect(parseDuration("90m")).toBe(5_400_000);
  expect(parseDuration("2h")).toBe(7_200_000);
  for (const bad of ["3w", "d", "", "-1d"]) expect(parseDuration(bad)).toBeNull();
});

test("parseOffset reads a signed duration", () => {
  expect(parseOffset("+31d")).toBe(31 * 86_400_000);
  expect(parseOffset("-2h")).toBe(-7_200_000);
  expect(parseOffset("31d")).toBeNull();
});

test("computeWakeAt", () => {
  expect(computeWakeAt({ after: "3d" }, 0, null)).toBe("1970-01-04T00:00:00.000Z");
  expect(computeWakeAt({ deadlineOffset: "+31d" }, 0, "2026-01-01")).toBe("2026-02-01T00:00:00.000Z");
  expect(() => computeWakeAt({ deadlineOffset: "+31d" }, 0, null)).toThrow(
    "wait step needs a task deadline for deadlineOffset",
  );
  expect(() => computeWakeAt({ after: "soon" }, 0, null)).toThrow("invalid duration");
  expect(computeWakeAt(undefined, 0, null)).toBeNull();
});
