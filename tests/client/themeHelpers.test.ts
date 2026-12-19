import { describe, expect, test } from "bun:test";
import { TOKENS, validateTokenValue } from "../../src/domain/theme";
import { applyTokensLive, clearTokensLive, diffFromDefaults, exportTheme, parseImportedTheme } from "../../src/client/themeHelpers";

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

  test("parseImportedTheme rejects scalar, null and array input", () => {
    for (const t of ["5", "null", '"x"', "[]", '{"name":"x","tokens":[]}', '{"name":"x","tokens":null}']) {
      expect("error" in parseImportedTheme(t)).toBe(true);
    }
  });

  test("parseImportedTheme drops non-string tokens, trims and truncates the name", () => {
    const long = "n".repeat(80);
    const r = parseImportedTheme(JSON.stringify({ name: `  ${long}  `, tokens: { "--a": "1px", "--b": 2, "--c": null } }));
    expect(r).toEqual({ name: "n".repeat(60), tokens: { "--a": "1px" } });
  });

  test("a hostile token value survives parse but the validator rejects it", () => {
    const r = parseImportedTheme(JSON.stringify({ name: "x", tokens: { "--color-bg": "url(http://evil)" } }));
    if ("error" in r) throw new Error("unexpected");
    expect(r.tokens["--color-bg"]).toBe("url(http://evil)");
    expect(validateTokenValue("--color-bg", r.tokens["--color-bg"]!)).toBe(false);
  });

  test("applyTokensLive sets and clearTokensLive removes custom properties", () => {
    const props = new Map<string, string>();
    const el = { style: { setProperty: (k: string, v: string) => props.set(k, v), removeProperty: (k: string) => props.delete(k) } } as unknown as HTMLElement;
    applyTokensLive({ "--radius-md": "8px", "--radius-sm": "2px" }, el);
    expect(props.get("--radius-md")).toBe("8px");
    clearTokensLive(["--radius-md", "--radius-sm"], el);
    expect(props.size).toBe(0);
  });

  test("diffFromDefaults drops entries equal to the registry default", () => {
    expect(
      diffFromDefaults({ "--radius-md": TOKENS["--radius-md"]!.default, "--radius-sm": "4px", "--nope": "1" }),
    ).toEqual({ "--radius-sm": "4px", "--nope": "1" });
  });
});
