# Theming — design

Date: 2026-12-17 · Status: draft for approval

## Intent

Jidoka's look is one hand-written stylesheet (`src/client/modernist.css`, the "Modernist" design). The user wants to (a) try different design systems quickly to see what suits the app, and (b) eventually let end users customise the look themselves: colors, corner roundness, whether labels are uppercase, and generally "everything".

The goal is that **every visual decision comes from a theme**, so a theme is just data, and the same mechanism serves trialling designs now and user customisation later.

## Goals

- A theme is a JSON object of design tokens. Applying a theme sets CSS variables on `:root`; nothing else changes at runtime.
- The app ships bundled themes (Modernist is the first and stays the default, visually the same as today within snapping drift).
- The user can switch theme, import a theme file, export the current theme, and (first pass) edit raw token values for a custom theme.
- Switching is instant, with no reload, and persists across restarts.
- Tokens cover: colors, radius, fonts and weights, label style (case and tracking), type scale, spacing/density, shadows.

## Non-goals (first pass)

- A visual theme editor with live previews and color pickers (follows once the token set is proven).
- Per-component overrides, layout changes, or user-supplied CSS.
- Dark-mode auto-switching by OS preference (a dark theme is just another theme; auto-switch can come later).
- Adopting a component library.

## Anti-goals

- (Decided by the user) The default look does not have to be pixel-identical: type sizes and spacing snap to a small clean scale (about 6 type sizes, a regular spacing scale), accepting a pixel or so of drift. Before/after screenshots are checked by eye for anything noticeable, not as a strict pixel diff. This replaces the "pixel-identical" wording elsewhere in this doc.
- Any look that is only reachable by editing CSS. If a design knob matters, it is a token.
- A theme that silently half-applies. Hard-coded values left in components or the stylesheet count as a bug.
- Noticeably changing the default Modernist appearance (minor snapping drift is accepted).

## Constraints

- Client must stay plain CSS variables and stored settings; it is expected to move to a Tauri desktop shell later, so no browser-only tricks.
- Project rules: all styling lives in `modernist.css` as classes (no new inline `style={}`), Archivo is loaded at weights 400/600/800 only, `src/db/` and `src/repo/` own all SQL, tests use injected seams and hit no network.
- Single user, no auth.

## Approaches considered

1. **Token set plus theme files (chosen).** Add the missing knobs as CSS variables, move inline styles into token-driven classes, and represent a theme as a values file injected onto `:root`. Reaches user customisation without a rewrite; one-time sweep of 17 components.
2. **A full CSS file per theme.** Fast to start, total freedom, but cannot become a user-facing editor and the files drift apart.
3. **Component library with its own theming.** Mature editor, but rewrites all markup and replaces Modernist rather than theming it.

Chosen by the user: approach 1.

## Design

### Token set

Existing tokens stay (`--color-*`, `--space-*`, `--radius-*`, `--shadow-*`, `--font-heading`, `--font-body`, `--font-heading-weight`). New tokens, all with Modernist's current value as the default:

- Type: `--font-mono`, `--weight-body`, `--weight-strong` (replaces the 25 hard-coded 800s), `--text-xs … --text-xl` scale (replaces the ~85 inline `fontSize` values and per-rule px sizes), `--leading-body`.
- Labels: `--label-transform` (`uppercase` | `none` | `capitalize`), `--label-tracking`, `--label-weight`, `--label-font` (heading or mono). The 24 `text-transform: uppercase` and 36 `letter-spacing` rules read these.
- Shape: `--radius-sm/md/lg` (already present, must be honored everywhere including the 2 hard-coded px radii), `--border-width`.
- Density: a single `--density` multiplier feeding the `--space-*` scale (replaces inline `gap`/`padding`/`margin`).
- Interaction: `--hover-tint` mix percentage (replaces hard-coded `color-mix` percentages).

### Theme format

```json
{ "id": "modernist", "name": "Modernist", "version": 1, "tokens": { "--color-accent": "#ec3013", "--radius-md": "0px", "--label-transform": "uppercase", ... } }
```

- Tokens are a flat map of CSS variable name to string value. Unknown names and values that fail a basic per-token validation (color, length, enum) are rejected on import; missing names fall back to the Modernist default, so partial themes are valid.
- Defined and validated with a Zod schema in `src/domain/theme.ts`, shared by server and client.

### Storage and API

- Bundled themes: files in `src/themes/*.json`, loaded at build, read-only.
- User themes: new `themes` table (`id`, `name`, `data` JSON) via `src/db/migrations.ts`, accessed only through a new `src/repo/themes.ts`.
- Active theme id: a new `activeThemeId` field in `Settings` (`src/domain/settings.ts`, `src/repo/settings.ts`), default `modernist`.
- Routes (thin, in `src/api/`): list themes, get active, set active, create/update/delete user theme, import (validate), export.

### Client

- A `ThemeProvider` fetches the active theme at startup and writes tokens to `document.documentElement.style`, so first paint of defaults comes from `modernist.css` `:root` and the theme overlays it. No flash for the default theme.
- Settings gets an Appearance section: theme picker, import, export, "duplicate to customise", and a raw token editor (name/value rows with validation) for custom themes.
- Fonts: a theme may name any font family; only Archivo is bundled/loaded. Non-bundled fonts fall back to the system stack. Loading additional web fonts is out of scope for the first pass.

### Migration of existing styles

1. Audit every inline `style={}` (about 240 across 17 components) and every hard-coded value in `modernist.css`; give each a token or a class.
2. Move inline styles into classes in `modernist.css`, using token-driven values. This also fulfils the standing rule that all styling is class-based.
3. Verify the default look is visually unchanged: screenshot every screen before and after under the Modernist theme and compare by eye.

### Proving it works

Ship two additional bundled themes beyond Modernist that differ on every axis the user named (for example: rounded corners with sentence-case labels, and a dark high-density theme). If either looks broken on any screen, the token set is incomplete.

## Left to the builder

- Exact names and values for the type scale and density mechanism.
- Per-token validation rules.
- Which two extra bundled themes to ship, and their palettes.
- Whether the token editor is a table or JSON textarea in the first pass.
- Ordering of the inline-style sweep across components.

## Calls made after the builder check (mine; flagged for review)

- **Density:** `--space-n` becomes `calc(Npx * var(--density))`. Off-scale paddings/gaps found in the sweep get new `--space-*` tokens. Density does not scale font sizes or fixed control heights.
- **First paint:** the server inlines the active theme's tokens into the served HTML (`src/main.ts`), so a non-default theme does not flash. No localStorage cache, which keeps it Tauri-friendly.
- **Label tokens by role:** not one group. Separate token sets for labels, headings, and badges/chips (`--label-*`, `--heading-transform`, `--badge-transform`). The sweep assigns each of the 24 uppercase / 36 tracking / 25 weight-800 rules to a role; a rule that must always be uppercase (if any) is documented and left fixed.
- **Value safety:** token values may not contain `url(`, `;`, `{`, `}`, or `@import`. `var()`, `calc()` and `color-mix()` are allowed. Font-family strings are allowed, with the system fallback appended. Unknown tokens are ignored on import (with a warning), so older exports survive a growing token set. `version` is stored but no migrations yet.
- **Dark themes:** the sweep must tokenize every remaining color-dependent value (status, focus, shadows, `color-mix` with white/black) so a dark theme can be built. The dark bundled theme is the test of that.
- **Missing bundled theme:** if the active id cannot be found, fall back to `modernist`.

## Decisions made by me (not yet confirmed by the user)

- User themes live in the database; bundled themes are files.
- First pass is picker + import/export + raw token editing; the visual editor comes later.
- Web font loading beyond Archivo is deferred.
