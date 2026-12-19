import { Hono, type Context } from "hono";
import type { Database } from "bun:sqlite";
import { renderThemeCss, sanitizeTokens, type Theme } from "../domain/theme";
import { deleteUserTheme, getUserTheme, listUserThemes, saveUserTheme } from "../repo/themes";
import { getSettings, saveSettings } from "../repo/settings";
import { BUNDLED_THEMES, DEFAULT_THEME_ID, getBundledTheme } from "../themes";

export interface ThemeRoutesDeps {
  db: Database;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_NAME = 60;

/** The parsed JSON object body, or null for invalid JSON, a non-object, or an oversized body. */
async function readObject(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readName(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.trim().length <= MAX_NAME ? value.trim() : null;
}

/** Tokens must be a plain object of strings; non-string values are dropped as ignored. */
function readTokens(value: unknown): { tokens: Record<string, string>; ignored: string[] } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const strings: Record<string, string> = {};
  const nonStrings: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") strings[k] = v;
    else nonStrings.push(k);
  }
  const result = sanitizeTokens(strings);
  return { tokens: result.tokens, ignored: [...result.ignored, ...nonStrings] };
}

function findTheme(db: Database, id: string): Theme | undefined {
  return getBundledTheme(id) ?? getUserTheme(db, id) ?? undefined;
}

export function createThemeRoutes(deps: ThemeRoutesDeps): Hono {
  const { db } = deps;
  const app = new Hono();

  const activeId = () => getSettings(db).activeThemeId ?? DEFAULT_THEME_ID;

  app.get("/api/themes", (c) =>
    c.json({
      activeId: activeId(),
      themes: [
        ...BUNDLED_THEMES.map((t) => ({ ...t, bundled: true })),
        ...listUserThemes(db).map((t) => ({ ...t, bundled: false })),
      ],
    }),
  );

  app.get("/api/theme.css", (c) => {
    const theme = findTheme(db, activeId()) ?? getBundledTheme(DEFAULT_THEME_ID);
    return c.body(renderThemeCss(theme?.tokens ?? {}), 200, {
      "content-type": "text/css; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  // Registered before /api/themes/:id so "active" is not read as an id.
  app.put("/api/themes/active", async (c) => {
    const body = await readObject(c);
    const id = body?.id;
    if (typeof id !== "string") return c.json({ error: "id is required" }, 400);
    if (!findTheme(db, id)) return c.json({ error: "no such theme" }, 404);
    saveSettings(db, { activeThemeId: id });
    return c.json({ activeId: id });
  });

  app.post("/api/themes", async (c) => {
    const body = await readObject(c);
    if (!body) return c.json({ error: "body must be a JSON object under 64 KB" }, 400);
    const name = readName(body.name);
    const parsed = readTokens(body.tokens);
    if (!name) return c.json({ error: `name is required (up to ${MAX_NAME} characters)` }, 400);
    if (!parsed) return c.json({ error: "tokens must be an object" }, 400);
    const theme = saveUserTheme(db, { id: crypto.randomUUID(), name, version: 1, tokens: parsed.tokens });
    return c.json({ theme, ignored: parsed.ignored }, 201);
  });

  app.put("/api/themes/:id", async (c) => {
    const id = c.req.param("id");
    if (getBundledTheme(id)) return c.json({ error: "bundled themes cannot be edited" }, 403);
    const existing = getUserTheme(db, id);
    if (!existing) return c.json({ error: "no such theme" }, 404);
    const body = await readObject(c);
    if (!body) return c.json({ error: "body must be a JSON object under 64 KB" }, 400);
    let name = existing.name;
    if (body.name !== undefined) {
      const n = readName(body.name);
      if (!n) return c.json({ error: `name must be 1-${MAX_NAME} characters` }, 400);
      name = n;
    }
    let tokens = existing.tokens;
    let ignored: string[] = [];
    if (body.tokens !== undefined) {
      const parsed = readTokens(body.tokens);
      if (!parsed) return c.json({ error: "tokens must be an object" }, 400);
      tokens = parsed.tokens;
      ignored = parsed.ignored;
    }
    const theme = saveUserTheme(db, { ...existing, name, tokens });
    return c.json({ theme, ignored });
  });

  app.delete("/api/themes/:id", (c) => {
    const id = c.req.param("id");
    if (getBundledTheme(id)) return c.json({ error: "bundled themes cannot be deleted" }, 403);
    if (!getUserTheme(db, id)) return c.json({ error: "no such theme" }, 404);
    if (activeId() === id) return c.json({ error: "the active theme cannot be deleted" }, 409);
    deleteUserTheme(db, id);
    return c.json({ ok: true });
  });

  return app;
}
