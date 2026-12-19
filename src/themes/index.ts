import { ThemeSchema, type Theme } from "../domain/theme";
import modernist from "./modernist.json";
import roundedSoft from "./rounded-soft.json";
import darkDense from "./dark-dense.json";

// Static JSON imports are embedded by `bun build --compile`.
export const DEFAULT_THEME_ID = "modernist";

export const BUNDLED_THEMES: Theme[] = [modernist, roundedSoft, darkDense].map((t) => ThemeSchema.parse(t));

export function getBundledTheme(id: string): Theme | undefined {
  return BUNDLED_THEMES.find((t) => t.id === id);
}
