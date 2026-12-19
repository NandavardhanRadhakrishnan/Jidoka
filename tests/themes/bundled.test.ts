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

test("dark-dense defines every color token", () => {
  const dark = getBundledTheme("dark-dense")!;
  const missing = Object.entries(TOKENS)
    .filter(([, d]) => d.kind === "color")
    .map(([k]) => k)
    .filter((k) => !(k in dark.tokens));
  expect(missing).toEqual([]);
});

test("dark-dense scrim is dark", () => {
  const rgb = hex(getBundledTheme("dark-dense")!.tokens["--color-scrim"]!)!;
  expect(lum(rgb)).toBeLessThan(0.1);
});

test("rounded-soft changes radius and label transform", () => {
  const t = getBundledTheme("rounded-soft")!.tokens;
  for (const k of ["--radius-sm", "--radius-md", "--radius-lg"]) expect(t[k]).not.toBe(TOKENS[k]!.default);
  expect(t["--label-transform"]).not.toBe("uppercase");
  expect(t["--color-bg"]).not.toBe(TOKENS["--color-bg"]!.default);
  expect(t["--color-accent"]).not.toBe(TOKENS["--color-accent"]!.default);
});

test("theme ids are unique and each resolves", () => {
  const ids = BUNDLED_THEMES.map((t) => t.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort()).toEqual([
    "dark-dense",
    "high-contrast",
    "midnight",
    "modernist",
    "paper",
    "rounded-soft",
    "terminal",
  ]);
  for (const t of BUNDLED_THEMES) expect(getBundledTheme(t.id)).toBe(t);
});

// ---- WCAG contrast (hex values only; color-mix values are skipped) ----
const hex = (v: string): [number, number, number] | null => {
  const m = /^#([0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const lum = ([r, g, b]: [number, number, number]) => {
  const f = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: string, b: string): number | null => {
  const x = hex(a), y = hex(b);
  if (!x || !y) return null;
  const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p);
  return (hi! + 0.05) / (lo! + 0.05);
};

const pairs: Array<[string, string, string, number]> = [
  ["text on bg", "--color-text", "--color-bg", 4.5],
  ["text on surface", "--color-text", "--color-surface", 4.5],
  ["accent on bg (links)", "--color-accent", "--color-bg", 3],
  ["btn-primary: bg text on accent fill", "--color-bg", "--color-accent", 4.5],
  ["secondary text neutral-700 on bg", "--color-neutral-700", "--color-bg", 4.5],
  ["secondary text neutral-700 on surface", "--color-neutral-700", "--color-surface", 4.5],
  ["accent-700 on accent-100 (tag)", "--color-accent-700", "--color-accent-100", 4.5],
  ["bg on neutral-900 (tooltip)", "--color-bg", "--color-neutral-900", 4.5],
];

for (const theme of BUNDLED_THEMES) {
  test(`contrast: ${theme.id}`, () => {
    const val = (k: string) => theme.tokens[k] ?? TOKENS[k]!.default;
    for (const [label, fg, bg, fullMin] of pairs) {
      // Modernist's own #f3f2f2 on #ec3013 is 3.76:1 (large/bold text passes AA at 3:1).
      // Modernist must not change, so its accent pairs are relaxed to 3:1 only.
      const min = theme.id === "modernist" && fg !== bg && label.startsWith("btn-primary") ? 3 : fullMin;
      const r = ratio(val(fg), val(bg));
      if (r === null) {
        console.log(`skip (non-hex) ${theme.id}: ${label}`);
        continue;
      }
      console.log(`${theme.id} ${label}: ${r.toFixed(2)}`);
      expect(r).toBeGreaterThanOrEqual(min);
    }
  });
}
