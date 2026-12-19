import { expect, test } from "bun:test";
import { ThemeSchema, renderThemeCss, sanitizeTokens, validateTokenValue } from "../../src/domain/theme";

test("a partial theme with only --color-accent is valid", () => {
  const theme = { id: "x", name: "X", version: 1, tokens: { "--color-accent": "#00f" } };
  expect(ThemeSchema.parse(theme).tokens).toEqual({ "--color-accent": "#00f" });
  expect(sanitizeTokens(theme.tokens)).toEqual({ tokens: { "--color-accent": "#00f" }, ignored: [] });
});

test("hostile values are rejected", () => {
  for (const bad of ["red; } body{display:none", "url(http://x)", "@import 'x'", "red}"]) {
    expect(validateTokenValue("--color-accent", bad)).toBe(false);
  }
  expect(validateTokenValue("--color-accent", "color-mix(in srgb, #000 40%, transparent)")).toBe(true);
  expect(validateTokenValue("--color-accent", "var(--color-neutral-500)")).toBe(true);
});

test("backslashes, unbalanced parens and unbalanced quotes are rejected for every kind", () => {
  expect(validateTokenValue("--font-body", '"Inter')).toBe(false);
  expect(validateTokenValue("--font-body", "'Inter")).toBe(false);
  expect(validateTokenValue("--font-body", "Inter)")).toBe(false);
  expect(validateTokenValue("--color-accent", "var(--x")).toBe(false);
  expect(validateTokenValue("--color-accent", "\\75 rl(http://x)")).toBe(false);
  expect(validateTokenValue("--shadow-sm", "0 0 1px red\\")).toBe(false);
  expect(validateTokenValue("--font-body", '"Inter", system-ui')).toBe(true);
  expect(validateTokenValue("--font-body", `"It's", system-ui`)).toBe(true);
  expect(validateTokenValue("--radius-md", "calc(1px + (2px * 3))")).toBe(true);
  expect(validateTokenValue("--color-accent", "color-mix(in srgb, #000 40%, transparent)")).toBe(true);
  const css = renderThemeCss({ "--font-body": '"Inter', "--color-accent": "var(--x", "--radius-md": "4px" });
  expect(css).toBe(":root{--radius-md:4px}");
});

test("square brackets must balance and nest with parentheses", () => {
  expect(validateTokenValue("--font-body", "a[")).toBe(false);
  expect(validateTokenValue("--font-body", "a]")).toBe(false);
  expect(validateTokenValue("--shadow-sm", "0 0 1px red [")).toBe(false);
  expect(validateTokenValue("--font-body", "a([)]")).toBe(false);
  expect(validateTokenValue("--font-body", "a[(])")).toBe(false);
  expect(validateTokenValue("--font-body", "[a]")).toBe(true);
  expect(validateTokenValue("--font-body", "a([b])")).toBe(true);
  expect(validateTokenValue("--font-body", '"a[", system-ui')).toBe(true); // quoted brackets are inert
  expect(renderThemeCss({ "--font-heading": "a[", "--radius-md": "4px" })).toBe(":root{--radius-md:4px}");
});

test("unknown tokens are ignored, not rejected", () => {
  expect(sanitizeTokens({ "--nope": "1", "--radius-md": "6px" })).toEqual({
    tokens: { "--radius-md": "6px" },
    ignored: ["--nope"],
  });
});

test("enum tokens only accept listed values", () => {
  for (const ok of ["uppercase", "none", "capitalize", "lowercase"]) {
    expect(validateTokenValue("--label-transform", ok)).toBe(true);
  }
  expect(validateTokenValue("--label-transform", "banana")).toBe(false);
});

test("renderThemeCss never emits a rejected value", () => {
  const css = renderThemeCss({ "--color-accent": "red;}x{" });
  expect(css).not.toContain("x{");
  expect(css).not.toContain("--color-accent");
});

test("font tokens get the system fallback", () => {
  expect(renderThemeCss({ "--font-body": '"Inter"' })).toContain("system-ui");
});

test("style-breakout and comment openers are rejected for every kind", () => {
  for (const [name, bad] of [
    ["--font-body", "Inter</style><script>x</script>"],
    ["--shadow-sm", "0 0 1px red /* open"],
    ["--color-accent", "red/*"],
  ] as const) {
    expect(validateTokenValue(name, bad)).toBe(false);
    expect(renderThemeCss({ [name]: bad })).toBe(":root{}");
  }
});

test("sanitizeTokens stores the trimmed value that was validated", () => {
  expect(sanitizeTokens({ "--radius-md": "  6px " }).tokens).toEqual({ "--radius-md": "6px" });
});

test("kind validation and length cap", () => {
  expect(validateTokenValue("--radius-md", "6px")).toBe(true);
  expect(validateTokenValue("--radius-md", "calc(1px + 2px)")).toBe(true);
  expect(validateTokenValue("--radius-md", "six")).toBe(false);
  expect(validateTokenValue("--density", "1.2")).toBe(true);
  expect(validateTokenValue("--density", "a")).toBe(false);
  expect(validateTokenValue("--weight-strong", "700")).toBe(true);
  expect(validateTokenValue("--weight-strong", "750")).toBe(false);
  expect(validateTokenValue("--color-bg", "#" + "a".repeat(300))).toBe(false);
});
