// "Everything is a token" gate. The repo-scanning tests list every offender as
// file:line so a failure is a worklist. Run the pieces separately:
//   bun test tests/client/themeLint.test.ts -t "modernist.css"
//   bun test tests/client/themeLint.test.ts -t "inline styles"
//   bun test tests/client/themeLint.test.ts -t "scanner"      (self-tests, always green)
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TOKENS } from "../../src/domain/theme";
import { cssClassNames, formatFindings, parseRootTokens, scanClassNames, scanCss, scanTsx, stripCssComments } from "./themeLintScan";

const CLIENT = join(import.meta.dir, "../../src/client");
const CSS_FILE = "src/client/modernist.css";
const css = readFileSync(join(CLIENT, "modernist.css"), "utf8");

describe("modernist.css tokens", () => {
  test("modernist.css outside :root uses tokens only (no literal colors, type, radius, spacing)", () => {
    expect(formatFindings(CSS_FILE, scanCss(css)).join("\n")).toBe("");
  });

  test("modernist.css :root declares every TOKENS key with its registry default", () => {
    const root = parseRootTokens(css);
    const norm = (s: string) => s.replace(/\s+/g, " ").replace(/'/g, '"').toLowerCase();
    const problems: string[] = [];
    for (const [name, def] of Object.entries(TOKENS)) {
      if (!(name in root)) problems.push(`${CSS_FILE}: missing ${name} (default ${def.default})`);
      else if (norm(root[name]!) !== norm(def.default))
        problems.push(`${CSS_FILE}: ${name} is ${root[name]} but registry default is ${def.default}`);
    }
    expect(problems.join("\n")).toBe("");
  });

  test("modernist.css declares its defaults under :where(:root) so /api/theme.css wins in any <head> order", () => {
    const { text } = stripCssComments(css);
    expect(text).toMatch(/:where\(:root\)\s*\{/);
    expect(text).not.toMatch(/(^|[\s,}]):root\s*\{/);
  });
});

describe("inline styles tokens", () => {
  test("inline styles in src/client/*.tsx contain no themeable keys", () => {
    const offenders: string[] = [];
    for (const f of readdirSync(CLIENT).filter((n) => n.endsWith(".tsx")).sort()) {
      offenders.push(...formatFindings(`src/client/${f}`, scanTsx(readFileSync(join(CLIENT, f), "utf8"))));
    }
    expect(offenders.join("\n")).toBe("");
  });
});

describe("scanner self-tests", () => {
  const rules = (src: string) => scanCss(src).map((f) => `${f.line}:${f.rule}`);

  test("scanner flags each CSS rule and skips :root", () => {
    const src = [
      ":root { --a: #fff; --font-mono: ui-monospace; }",
      ".a {",
      "  color: #abc;",
      "  font-size: 13px;",
      "  font-weight: 800;",
      "  text-transform: uppercase;",
      "  letter-spacing: 0.1em;",
      "  font-family: ui-monospace, monospace;",
      "  border-radius: 4px;",
      "  padding: var(--space-2) 12px;",
      "  gap: 0;",
      "}",
    ].join("\n");
    expect(rules(src)).toEqual([
      "3:hex color",
      "4:raw font-size px",
      "5:raw font-weight",
      "6:text-transform uppercase",
      "7:literal letter-spacing",
      "8:ui-monospace",
      "9:border-radius not a token",
      "10:literal px spacing",
    ]);
  });

  test("scanner accepts token forms", () => {
    const src = `.a { font-size: var(--text-md); font-weight: var(--weight-strong); letter-spacing: var(--label-spacing);
      border-radius: var(--radius-sm); padding: calc(var(--space-1) * 2) 0; margin: 0 auto; gap: var(--space-2); }
      .b { border-radius: 50%; border-radius: 0; }
      .c:hover { background: color-mix(in srgb, var(--color-text) var(--hover-tint), transparent); }`;
    expect(scanCss(src)).toEqual([]);
  });

  test("scanner flags literal color-mix percentage on hover/active only", () => {
    const mix = "background: color-mix(in srgb, var(--c) 8%, transparent);";
    const src = `.a:hover { ${mix} }\n.b { ${mix} }\n.c:active { ${mix} }`;
    expect(rules(src)).toEqual([
      "1:literal color-mix percentage on hover/active",
      "3:literal color-mix percentage on hover/active",
    ]);
  });

  test("scanner honors theme-fixed on same or preceding line, handles multi-line rules and nesting", () => {
    const src = [
      '@import url("https://x/y?a=1;b=2");',
      "@media (max-width: 600px) {",
      "  .a { color: #111; /* theme-fixed: print */ }",
      "  /* theme-fixed: brand mark */",
      "  .b { color: #222; }",
      "  .c {",
      "    /* just a comment with #fff */",
      "    box-shadow: 0 0 0",
      "      #333;",
      "  }",
      "}",
    ].join("\n");
    expect(rules(src)).toEqual(["8:hex color"]);
  });

  test("scanner flags a full-box border with no border-radius in the same rule", () => {
    const src = [
      ".a { border: var(--border-width) solid var(--c); }", // 1: flagged
      ".b { border: 1px dashed red; padding: 0; }", // 2: flagged
      ".c {", // 3
      "  background: var(--x);", // 4
      "  border: var(--border-width) solid var(--c);", // 5: flagged on the border line
      "}",
      "@media (max-width: 1px) { .d { border: 2px solid var(--c); } }", // 7: flagged inside at-rules too
      ".e { border-radius: var(--radius-md); }\n.e { border: 1px solid var(--c); }", // 9: radius in another rule does not count
    ].join("\n");
    expect(rules(src).filter((r) => r.endsWith("border without border-radius"))).toEqual([
      "1:border without border-radius",
      "2:border without border-radius",
      "5:border without border-radius",
      "7:border without border-radius",
      "9:border without border-radius",
    ]);
  });

  test("scanner accepts a border with a radius, one-sided borders, border: 0/none and theme-fixed squares", () => {
    const src = `.a { border: var(--border-width) solid var(--c); border-radius: var(--radius-sm); }
      .b { border-radius: 0; border: 1px solid var(--c); }
      .c { border: 1px solid var(--c); border-radius: 50%; }
      .d { border: 0; } .e { border: none; } .f { border-left: 3px solid var(--c); border-top: 1px solid var(--c); }
      .g { border: 1px solid var(--c); border-width: 0; }
      .h { border: 1px solid var(--c); /* theme-fixed: full-bleed table frame */ }
      /* theme-fixed: square by design */
      .i { border: 1px solid var(--c); }`;
    expect(scanCss(src)).toEqual([]);
  });

  test("scanner reads :root tokens, last write wins", () => {
    expect(parseRootTokens(":root{--a:1;\n--b:  x  y;}\n.z{--c:2}\n:root{--a:3}")).toEqual({ "--a": "3", "--b": "x y" });
    expect(parseRootTokens(":where(:root){--a:1}")).toEqual({ "--a": "1" });
  });

  test("scanner flags themeable inline style keys, allows geometry, reports line", () => {
    const src = [
      "const a = <div",
      "  style={{ width: railOpen ? 212 : 56, transform: `rotate(${d}deg)`, flex: 1 }} />;",
      "const b = <span style={{",
      "  color: tone,",
      '  gridTemplateColumns: "1fr auto",',
      '  borderTop: "1px solid red", padding: "a, b",',
      "  background: cond ? { a: 1 }.a : 'x',",
      "}} />;",
      "const c = <i style={dynamic} />;",
    ].join("\n");
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual([
      "4:inline style color",
      "6:inline style borderTop",
      "6:inline style padding",
      "7:inline style background",
      "9:inline style indirect",
    ]);
  });

  test("scanner flags identifier / call indirection in style=", () => {
    const src = "<a style={smallGhostBtn} />\n<b style={makeStyle(x)} />\n<c style={{ ...base, width: 1 }} />";
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual([
      "1:inline style indirect",
      "2:inline style indirect",
      "3:inline style indirect",
    ]);
  });

  test("scanner flags themeable keys inside ternary and && branches, and indirect branches", () => {
    const src = [
      "<a style={on ? { color: 'x', width: 1 } : { flex: 1 }} />",
      "<b style={on && { padding: 2 }} />",
      "<c style={on ? { flex: 1 } : sty} />",
      "<d style={on ? { width: 1 } : undefined} />",
    ].join("\n");
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual([
      "1:inline style color",
      "2:inline style padding",
      "3:inline style indirect",
    ]);
  });

  test("scanner flags shorthand properties", () => {
    const src = "<a style={{ color, width }} />\n<b style={{ fontSize }} />";
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual(["1:inline style color", "2:inline style fontSize"]);
  });

  test("scanner honors theme-fixed in TSX on same or preceding line", () => {
    const src = [
      "<a style={{ marginLeft: depth * 12 /* theme-fixed: tree indent */ }} />",
      "{/* theme-fixed: dynamic tone */}",
      "<b style={{ color: tone }} />",
      "<c style={{",
      "  // theme-fixed: computed",
      "  paddingLeft: d * 8,",
      "  color: tone,",
      "}} />",
    ].join("\n");
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual(["7:inline style color"]);
  });

  test("scanner does not let comments hide keys", () => {
    const src = [
      "<a style={{ // first\n  color: tone }} />", // color on line 2
      "<b style={{ width: 1, // note\n  color: 'red' }} />", // color on line 4
      "<c style={{ width: 1, /* a, b */\n  padding: 2 }} />", // padding on line 6
      "<d style={{ width: 1, // a, b\n  gap: 3 }} />", // gap on line 8
    ].join("\n");
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual([
      "2:inline style color",
      "4:inline style color",
      "6:inline style padding",
      "8:inline style gap",
    ]);
  });

  test("scanner flags computed keys and unparsable segments as indirect", () => {
    const src = "<a style={{ [k]: v }} />\n<b style={{ width: 1, [`x${y}`]: 2 }} />";
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual(["1:inline style indirect", "2:inline style indirect"]);
  });

  test("scanner theme-fixed exempts only its own or next line, not the whole attribute", () => {
    const src = [
      "{/* theme-fixed: x */}", // 1
      "<div style={{", // 2
      "  width: 1,", // 3
      "  color: tone,", // 4: two lines below the comment, flagged
      "  padding: p, // theme-fixed: y", // 5: same-line exempt
      "}} />",
    ].join("\n");
    expect(scanTsx(src).map((x) => `${x.line}:${x.rule}`)).toEqual(["4:inline style color"]);
  });

  test("scanner allows dynamic-geometry-only object literals", () => {
    const src = "<a style={{ width: w, height: h, top: 1, left: 2, transform: t, flex: 1, gridTemplateColumns: g }} />";
    expect(scanTsx(src)).toEqual([]);
  });

  test("scanner formats findings as file:line", () => {
    expect(formatFindings("a.css", [{ line: 3, rule: "r", snippet: "s" }])).toEqual(["a.css:3: [r] s"]);
  });
});

// Classes that are deliberately marker-only (no rules in modernist.css).
const MARKER_ONLY = new Set<string>([
  // StepList tool picker: pre-existing hook on the tool label; `mono` carries all of its styling.
  "tool-name",
]);

// Dynamic forms in src/client/*.tsx and how each is covered:
//  - `${cond ? "a" : ""}` / ternary / && / || branches: every string literal is scanned as a class token.
//  - `head-${x}` (static head touching an interpolation): checked as a prefix, some defined class must start with it
//    (in the tree today: kind-, tone-, provenance-, plus names like poll-status / out-row / thread-pass whose
//    interpolation adds a modifier).
//  - className={expr} with no string literal at all (identifier or call): unscannable, so it fails unless listed
//    in DYNAMIC_OK by exact expression text. None exist today.
const DYNAMIC_OK = new Set<string>([]);

function danglingClasses(file: string, src: string, defined: Set<string>): string[] {
  const out: string[] = [];
  for (const u of scanClassNames(src)) {
    const where = `${file}:${u.line}`;
    if (u.kind === "token" && !defined.has(u.token) && !MARKER_ONLY.has(u.token)) out.push(`${where}: [undefined class] ${u.token}`);
    else if (u.kind === "prefix" && ![...defined].some((c) => c.startsWith(u.token))) out.push(`${where}: [no class starts with] ${u.token}`);
    else if (u.kind === "dynamic" && !DYNAMIC_OK.has(u.token)) out.push(`${where}: [unscannable className] ${u.token}`);
  }
  return out;
}

describe("dangling classNames", () => {
  test("every statically knowable className token in src/client/*.tsx is defined in modernist.css", () => {
    const defined = cssClassNames(css);
    const offenders: string[] = [];
    for (const f of readdirSync(CLIENT).filter((n) => n.endsWith(".tsx")).sort()) {
      offenders.push(...danglingClasses(`src/client/${f}`, readFileSync(join(CLIENT, f), "utf8"), defined));
    }
    expect(offenders.join("\n")).toBe("");
  });

  test("scanner: reports undefined classes in literals, ternary branches and interpolations", () => {
    const defined = new Set(["ok", "also-ok", "tone-a"]);
    const bad = [
      '<a className="ok nope1" />',
      "<a className={'nope2'} />",
      '<a className={c ? "ok" : "nope3"} />',
      '<a className={c && "nope4 ok"} />',
      '<a className={`ok ${c ? "nope5" : ""} ${d ? " nope6" : ""}`} />',
      "<a className={`nope-${x}`} />",
      "<a className={kindClass(x)} />",
    ].join("\n");
    expect(danglingClasses("f", bad, defined)).toEqual([
      "f:1: [undefined class] nope1",
      "f:2: [undefined class] nope2",
      "f:3: [undefined class] nope3",
      "f:4: [undefined class] nope4",
      "f:5: [undefined class] nope5",
      "f:5: [undefined class] nope6",
      "f:6: [no class starts with] nope-",
      "f:7: [unscannable className] kindClass(x)",
    ]);
  });

  test("scanner: accepts defined classes, prefixes and comparison operands", () => {
    const defined = new Set(["ok", "also-ok", "tone-a"]);
    const good = [
      '<a className="ok also-ok" />',
      '<a className={c ? "ok" : "also-ok"} />',
      '<a className={`ok ${c ? "also-ok" : ""} tone-${t}`} />',
      '<a className={s === "weird" ? "ok" : ""} />',
    ].join("\n");
    expect(danglingClasses("f", good, defined)).toEqual([]);
  });

  test("cssClassNames: only class selectors, not url() or values", () => {
    const names = [...cssClassNames("/* .no */ .a-b:hover, .c.d { background: url(x.png); width: 0.5px } @media (min-width: 1px) { .e { top: 0 } }")].sort();
    expect(names).toEqual(["a-b", "c", "d", "e"]);
  });
});
