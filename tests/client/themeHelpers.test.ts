import { describe, expect, test } from "bun:test";
import { TOKENS } from "../../src/domain/theme";
import { diffFromDefaults, exportTheme, parseImportedTheme } from "../../src/client/themeHelpers";

describe("themeHelpers", () => {
  test("exportTheme omits the id and round-trips through parseImportedTheme", () => {
    const text = exportTheme({ id: "abc", name: "Mine", version: 1, tokens: { "--radius-md": "8px" } });
    expect(text).not.toContain("abc");
    expect(JSON.parse(text)).toEqual({ name: "Mine", version: 1, tokens: { "--radius-md": "8px" } });
    expect(parseImportedTheme(text)).toEqual({ name: "Mine", tokens: { "--radius-md": "8px" } });
  });

  test("parseImportedTheme rejects non-JSON and non-objects", () => {
    expect("error" in parseImportedTheme("not json")).toBe(true);
    expect("error" in parseImportedTheme("[]")).toBe(true);
    expect("error" in parseImportedTheme('{"name":"x"}')).toBe(true);
    expect("error" in parseImportedTheme('{"name":"","tokens":{}}')).toBe(true);
  });

  test("diffFromDefaults drops entries equal to the registry default", () => {
    expect(
      diffFromDefaults({ "--radius-md": TOKENS["--radius-md"]!.default, "--radius-sm": "4px", "--nope": "1" }),
    ).toEqual({ "--radius-sm": "4px", "--nope": "1" });
  });
});
