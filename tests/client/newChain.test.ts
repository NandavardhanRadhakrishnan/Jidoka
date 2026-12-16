import { test, expect, describe } from "bun:test";
import { chainSaveFor, SEVERAL_LABEL } from "../../src/client/chain";

describe("chainSaveFor", () => {
  test("just this task is a one-off", () => {
    expect(chainSaveFor("one_off", "ignored", "ignored")).toEqual({ kind: "one_off" });
  });
  test("permanent trims name and description", () => {
    expect(chainSaveFor("type", "  Onboard  ", " desc ")).toEqual({ kind: "type", name: "Onboard", description: "desc" });
  });
  test("permanent needs a name", () => {
    expect(chainSaveFor("type", "   ", "d")).toBeNull();
  });
  test("the second mode label is one constant", () => {
    expect(SEVERAL_LABEL).toBe("Several steps");
  });
});

test("permanent needs a description too, as the server requires", () => {
  expect(chainSaveFor("type", "Name", "  ")).toBeNull();
});
