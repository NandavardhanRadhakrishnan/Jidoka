import { TOKENS, type Theme } from "../domain/theme";

/** Sets the tokens as inline custom properties for an instant preview. */
export function applyTokensLive(tokens: Record<string, string>, el: HTMLElement = document.documentElement): void {
  for (const [name, value] of Object.entries(tokens)) el.style.setProperty(name, value);
}

/** Removes inline preview properties previously set by applyTokensLive. */
export function clearTokensLive(names: string[], el: HTMLElement = document.documentElement): void {
  for (const name of names) el.style.removeProperty(name);
}

/** Only entries that differ from the registry default. */
export function diffFromDefaults(tokens: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(tokens).filter(([name, value]) => TOKENS[name]?.default !== value));
}

export function exportTheme(theme: Theme): string {
  return JSON.stringify({ name: theme.name, version: 1, tokens: diffFromDefaults(theme.tokens) }, null, 2);
}

export function parseImportedTheme(text: string): { name: string; tokens: Record<string, string> } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: "Not valid JSON." };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { error: "Expected a theme object." };
  const { name, tokens } = data as { name?: unknown; tokens?: unknown };
  if (typeof name !== "string" || !name.trim()) return { error: "Theme needs a name." };
  if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens)) return { error: "Theme needs a tokens object." };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokens)) if (typeof v === "string") out[k] = v;
  return { name: name.trim().slice(0, 60), tokens: out };
}
