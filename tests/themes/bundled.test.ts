import { test, expect } from "bun:test";
import { BUNDLED_THEMES, getBundledTheme, DEFAULT_THEME_ID } from "../../src/themes";
import { ThemeSchema, TOKENS, sanitizeTokens } from "../../src/domain/theme";
import modernist from "../../src/themes/modernist.json";

test("every bundled theme passes the schema and sanitizes with nothing ignored", () => {
  expect(BUNDLED_THEMES.length).toBeGreaterThan(0);
  for (const t of BUNDLED_THEMES) {
    expect(ThemeSchema.safeParse(t).success).toBe(true);
    expect(sanitizeTokens(t.tokens).ignored).toEqual([]);
  }
  expect(getBundledTheme(DEFAULT_THEME_ID)?.id).toBe("modernist");
  expect(getBundledTheme("nope")).toBeUndefined();
});

test("modernist.json equals the registry defaults", () => {
  const expected = Object.fromEntries(Object.entries(TOKENS).map(([k, d]) => [k, d.default]));
  expect(modernist.tokens as Record<string, string>).toEqual(expected);
});
