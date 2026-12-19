import { z } from "zod";

// Shared by server and client: plain TS + Zod only.

export type TokenKind = "color" | "length" | "number" | "enum" | "font" | "shadow" | "weight" | "any";

export interface TokenDef {
  kind: TokenKind;
  default: string;
  values?: string[];
}

const SYSTEM_FONT_FALLBACK = "system-ui, sans-serif";
const MAX_VALUE_LENGTH = 300;

const color = (d: string): TokenDef => ({ kind: "color", default: d });
const length = (d: string): TokenDef => ({ kind: "length", default: d });

const ramp = (prefix: string, values: string[]): Record<string, TokenDef> =>
  Object.fromEntries(values.map((v, i) => [`${prefix}-${(i + 1) * 100}`, color(v)]));

// Defaults are Modernist's current values from src/client/modernist.css.
export const TOKENS: Record<string, TokenDef> = {
  "--color-bg": color("#f3f2f2"),
  "--color-surface": color("#eae9e9"),
  "--color-text": color("#201e1d"),
  "--color-accent": color("#ec3013"),
  "--color-divider": color("color-mix(in srgb, #201e1d 40%, transparent)"),
  "--color-scrim": color("var(--color-neutral-900)"),
  ...ramp("--color-neutral", [
    "#f8f4f4", "#eae7e7", "#d7d3d3", "#bab6b6", "#9b9797", "#7d7979", "#605d5d", "#444141", "#2d2b2b",
  ]),
  ...ramp("--color-accent", [
    "#fff2ef", "#ffe0d9", "#ffc4b8", "#ff9783", "#ff563c", "#dd2b0f", "#ae1800", "#7c1405", "#4d170e",
  ]),

  "--font-heading": { kind: "font", default: '"Archivo", system-ui, sans-serif' },
  "--font-body": { kind: "font", default: '"Archivo", system-ui, sans-serif' },
  "--font-mono": { kind: "font", default: "ui-monospace, SFMono-Regular, Menlo, monospace" },
  "--weight-body": { kind: "weight", default: "400" },
  "--weight-strong": { kind: "weight", default: "800" },

  "--text-2xs": length("10px"),
  "--text-xs": length("11px"),
  "--text-sm": length("12px"),
  "--text-md": length("13px"),
  "--text-base": length("15px"),
  "--text-lg": length("20px"),
  "--text-h1": length("42px"),
  "--text-h2": length("32px"),
  "--text-h3": length("25px"),
  "--text-h4": length("20px"),
  "--text-h5": length("16px"),
  "--text-h6": length("13px"),
  "--leading-body": { kind: "number", default: "1.55" },

  "--label-transform": { kind: "enum", default: "uppercase", values: ["uppercase", "none", "capitalize", "lowercase"] },
  "--label-tracking": length("0.08em"),
  "--heading-tracking": length("-0.015em"),
  "--label-weight": { kind: "weight", default: "800" },
  "--label-font": { kind: "font", default: "var(--font-heading)" },
  "--heading-transform": { kind: "enum", default: "none", values: ["uppercase", "none", "capitalize", "lowercase"] },
  "--badge-transform": { kind: "enum", default: "uppercase", values: ["uppercase", "none", "capitalize", "lowercase"] },
  "--badge-tracking": length("0.08em"),

  "--radius-sm": length("0px"),
  "--radius-md": length("0px"),
  "--radius-lg": length("0px"),
  "--border-width": length("1px"),

  "--density": { kind: "number", default: "1" },
  "--space-1": length("calc(4px * var(--density))"),
  "--space-2": length("calc(8px * var(--density))"),
  "--space-3": length("calc(12px * var(--density))"),
  "--space-4": length("calc(16px * var(--density))"),
  "--space-5": length("calc(20px * var(--density))"),
  "--space-6": length("calc(24px * var(--density))"),
  "--space-8": length("calc(32px * var(--density))"),

  "--hover-tint": length("10%"),
  "--active-tint": length("18%"),

  "--shadow-sm": { kind: "shadow", default: "0 1px 2px color-mix(in srgb, #2d2b2b 14%, transparent)" },
  "--shadow-md": { kind: "shadow", default: "0 3px 10px color-mix(in srgb, #2d2b2b 16%, transparent)" },
  "--shadow-lg": { kind: "shadow", default: "0 12px 32px color-mix(in srgb, #2d2b2b 22%, transparent)" },
};

export const ThemeSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(60),
  version: z.literal(1),
  tokens: z.record(z.string(), z.string()),
});
export type Theme = z.infer<typeof ThemeSchema>;

const FORBIDDEN = /url\(|;|\{|\}|@import|<|\/\*/i;
const FUNC = /^(rgb|rgba|hsl|hsla|oklch|oklab|color-mix|var|calc)\(.*\)$/i;
const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NUM = "-?(?:\\d+\\.?\\d*|\\.\\d+)";
const LENGTH = new RegExp(`^${NUM}(px|em|rem|%)$`);
const NUMBER = new RegExp(`^${NUM}$`);

const validateByKind = (def: TokenDef, v: string): boolean => {
  switch (def.kind) {
    case "color":
      return HEX.test(v) || FUNC.test(v) || /^(transparent|currentColor)$/i.test(v);
    case "length":
      return v === "0" || LENGTH.test(v) || /^(calc|var)\(.*\)$/i.test(v);
    case "number":
      return NUMBER.test(v) || /^var\(.*\)$/i.test(v);
    case "enum":
      return def.values?.includes(v) ?? false;
    case "weight":
      return /^[1-9]00$/.test(v) || /^var\(.*\)$/i.test(v);
    case "font":
    case "shadow":
    case "any":
      return true;
  }
};

/**
 * Parentheses and square brackets must balance and nest properly outside quotes, and every quote
 * must close (an unclosed `(`, `[` or quote would swallow the rest of the served stylesheet).
 */
function isBalanced(v: string): boolean {
  const open: string[] = [];
  let quote: string | null = null;
  for (const ch of v) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") open.push(ch);
    else if (ch === ")" && open.pop() !== "(") return false;
    else if (ch === "]" && open.pop() !== "[") return false;
  }
  return open.length === 0 && quote === null;
}

export function validateTokenValue(name: string, value: string): boolean {
  if (!Object.hasOwn(TOKENS, name)) return false;
  if (typeof value !== "string" || value.trim() === "" || value.length > MAX_VALUE_LENGTH) return false;
  if (FORBIDDEN.test(value) || value.includes("\\") || !isBalanced(value)) return false;
  return validateByKind(TOKENS[name]!, value.trim());
}

export function sanitizeTokens(tokens: Record<string, string>): { tokens: Record<string, string>; ignored: string[] } {
  const out: Record<string, string> = {};
  const ignored: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (validateTokenValue(name, value)) out[name] = value.trim();
    else ignored.push(name);
  }
  return { tokens: out, ignored };
}

export function renderThemeCss(tokens: Record<string, string>): string {
  const decls: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (!validateTokenValue(name, value)) continue;
    const v = value.trim();
    decls.push(`${name}:${TOKENS[name]!.kind === "font" ? `${v}, ${SYSTEM_FONT_FALLBACK}` : v}`);
  }
  return `:root{${decls.join(";")}}`;
}
