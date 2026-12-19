// Scanners behind tests/client/themeLint.test.ts. Pure functions over strings so
// they can be self-tested on fixtures. Every finding is { line, rule, snippet }.

export interface Finding {
  line: number;
  rule: string;
  snippet: string;
}

export interface CssDecl {
  line: number;
  prop: string;
  value: string;
  selector: string;
  inRoot: boolean;
  /** Identifies the innermost `{...}` block the declaration sits in (one CSS rule). */
  ruleId: number;
}

/** Blank out comments (keeping newlines) and report lines carrying `theme-fixed:`. */
export function stripCssComments(css: string): { text: string; fixedLines: Set<number> } {
  const fixedLines = new Set<number>();
  let out = "";
  let line = 1;
  let i = 0;
  while (i < css.length) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end === -1 ? css.length : end + 2;
      const body = css.slice(i, stop);
      const startLine = line;
      for (const ch of body) {
        if (ch === "\n") {
          line++;
          out += "\n";
        } else out += " ";
      }
      // Honored on the comment's own line(s); the scanner also checks line-1 for the preceding-line form.
      if (/theme-fixed:/.test(body)) {
        fixedLines.add(line);
        fixedLines.add(startLine);
      }
      i = stop;
      continue;
    }
    if (css[i] === "\n") line++;
    out += css[i];
    i++;
  }
  return { text: out, fixedLines };
}

/** Flatten a stylesheet into declarations with their enclosing selector. Handles multi-line values and nested at-rules. */
export function parseCssDecls(css: string): { decls: CssDecl[]; fixedLines: Set<number> } {
  const { text, fixedLines } = stripCssComments(css);
  const decls: CssDecl[] = [];
  const stack: string[] = [];
  const ids: number[] = [];
  let nextId = 0;
  let buf = "";
  let bufLine = 1;
  let line = 1;
  let quote = "";
  let paren = 0;

  const flush = () => {
    const stmt = buf.trim();
    buf = "";
    if (!stmt || stmt.startsWith("@")) return;
    const m = stmt.match(/^([-\w]+)\s*:\s*([\s\S]*)$/);
    if (!m) return;
    decls.push({
      line: bufLine,
      prop: m[1]!.toLowerCase(),
      value: m[2]!.replace(/\s+/g, " ").trim(),
      selector: stack[stack.length - 1] ?? "",
      inRoot: stack.some((s) => /^(?::root\b|:where\(\s*:root\s*\))/.test(s)),
      ruleId: ids[ids.length - 1] ?? -1,
    });
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") line++;
    if (quote) {
      buf += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!buf.trim()) bufLine = line;
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "(") paren++;
    if (ch === ")") paren = Math.max(0, paren - 1);
    if (paren === 0 && ch === "{") {
      stack.push(buf.replace(/\s+/g, " ").trim());
      ids.push(nextId++);
      buf = "";
      continue;
    }
    if (paren === 0 && ch === "}") {
      flush();
      stack.pop();
      ids.pop();
      continue;
    }
    if (paren === 0 && ch === ";") {
      flush();
      continue;
    }
    if (!buf.trim() && !/\s/.test(ch)) bufLine = line;
    buf += ch;
  }
  return { decls, fixedLines };
}

const NUM_PX = /(?<![\w.-])(-?\d*\.?\d+)px\b/g;
const stripVars = (v: string) => v.replace(/var\([^()]*\)/g, "var()");
const nonZeroPx = (v: string) => [...v.matchAll(NUM_PX)].some((m) => parseFloat(m[1]!) !== 0);

export function scanCss(css: string): Finding[] {
  const { decls, fixedLines } = parseCssDecls(css);
  const found: Finding[] = [];
  for (const d of decls) {
    if (d.inRoot) continue;
    if (fixedLines.has(d.line) || fixedLines.has(d.line - 1)) continue;
    const snippet = `${d.prop}: ${d.value}`;
    const add = (rule: string) => found.push({ line: d.line, rule, snippet });
    const v = d.value;
    const bare = stripVars(v);

    if (/#[0-9a-fA-F]{3,8}\b/.test(v.replace(/url\([^)]*\)/g, ""))) add("hex color");
    if (d.prop === "font-size" && /\d+(\.\d+)?px/.test(bare)) add("raw font-size px");
    if (d.prop === "font-weight" && /^(?:[1-9]00|bold|bolder)$/.test(v)) add("raw font-weight");
    if (d.prop === "text-transform" && /\buppercase\b/.test(v)) add("text-transform uppercase");
    if (d.prop === "letter-spacing" && /\d(?:em|px|rem)\b/.test(bare)) add("literal letter-spacing");
    if (/ui-monospace/.test(v)) add("ui-monospace");
    if (/^border(-[a-z]+)*-radius$/.test(d.prop)) {
      const parts = bare.split(/[\s/]+/).filter(Boolean);
      const ok = parts.every((p) => p === "var()" || p === "0" || p === "50%" || p === "inherit");
      const radiusVars = [...v.matchAll(/var\(\s*(--[\w-]+)/g)].every((m) => m[1]!.startsWith("--radius-"));
      if (!ok || !radiusVars) add("border-radius not a token");
    }
    if (/:(hover|active)\b/.test(d.selector) && /color-mix\(/.test(v) && /\d+(\.\d+)?%/.test(bare)) {
      add("literal color-mix percentage on hover/active");
    }
    if (/^(padding|margin)(-[a-z]+)?$/.test(d.prop) || /^(gap|row-gap|column-gap)$/.test(d.prop)) {
      if (nonZeroPx(v)) add("literal px spacing");
    }
  }
  // A full-box `border:` draws a box, and every box takes the theme's radius (a token, 0 or 50%,
  // which the rule above checks). One-sided borders (border-left...) and border: 0 / none are exempt;
  // a deliberate square says so with /* theme-fixed: reason */ on or above the border line.
  const byRule = new Map<number, CssDecl[]>();
  for (const d of decls) if (!d.inRoot) byRule.set(d.ruleId, [...(byRule.get(d.ruleId) ?? []), d]);
  for (const rule of byRule.values()) {
    const border = rule.find((d) => d.prop === "border" && !/^(0|none)(\s|$)/.test(d.value));
    if (!border || fixedLines.has(border.line) || fixedLines.has(border.line - 1)) continue;
    if (rule.some((d) => d.prop === "border-width" && /^0(px)?$/.test(d.value))) continue;
    if (!rule.some((d) => d.prop === "border-radius")) {
      found.push({ line: border.line, rule: "border without border-radius", snippet: `${border.selector} { border: ${border.value} }` });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** Declarations inside :root blocks, last write wins. */
export function parseRootTokens(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of parseCssDecls(css).decls) {
    if (d.inRoot && d.prop.startsWith("--")) out[d.prop] = d.value;
  }
  return out;
}

export const THEMEABLE_STYLE_KEYS = [
  "fontSize", "fontWeight", "fontFamily", "textTransform", "letterSpacing", "color",
  "background", "backgroundColor", "gap", "rowGap", "columnGap",
];
const THEMEABLE_PREFIXES = ["border", "padding", "margin"];

export const isThemeableStyleKey = (k: string) =>
  THEMEABLE_STYLE_KEYS.includes(k) || THEMEABLE_PREFIXES.some((p) => k.startsWith(p));

/** Index just past the `}` closing the `{` at `open`, skipping string/template literals. */
function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return src.length;
}

/** Split an object-literal body into top-level segments with the file offset of each. */
function topLevelSegments(body: string, base: number): { text: string; offset: number }[] {
  const segs: { text: string; offset: number }[] = [];
  let depth = 0;
  let start = 0;
  const push = (end: number) => {
    const raw = body.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    if (raw.trim()) segs.push({ text: raw.trim(), offset: base + start + lead });
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < body.length && body[i] !== q; i++) if (body[i] === "\\") i++;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  push(body.length);
  return segs;
}

/** Lines carrying a `theme-fixed:` comment (block, line, or JSX-wrapped comment); both ends of a block. */
function tsxFixedLines(src: string): Set<number> {
  const lines = new Set<number>();
  const lineAt = (idx: number) => src.slice(0, idx).split("\n").length;
  for (const m of src.matchAll(/\/\*\s*theme-fixed:[\s\S]*?\*\/|\/\/\s*theme-fixed:[^\n]*/g)) {
    lines.add(lineAt(m.index!));
    lines.add(lineAt(m.index! + m[0].length));
  }
  return lines;
}

function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

/** Index of the first top-level (depth 0, outside strings) occurrence of `needle` in [from, to), or -1. */
function topLevelIndexOf(src: string, from: number, to: number, needle: string): number {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < to && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") depth--;
    else if (depth === 0 && src.startsWith(needle, i)) {
      if (needle === "?" && (src[i + 1] === "." || src[i + 1] === "?")) {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Replace // and block comments in code with spaces (newlines kept) so offsets and lines are unchanged. */
function blankComments(code: string): string {
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      for (; j < code.length && code[j] !== ch; j++) if (code[j] === "\\") j++;
      out += code.slice(i, j + 1);
      i = j;
    } else if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") out += code[i++] === "\n" ? "\n" : " ";
      i--;
    } else if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? code.length : end + 2;
      for (; i < stop; i++) out += code[i] === "\n" ? "\n" : " ";
      i--;
    } else out += ch;
  }
  return out;
}

type Emit =(idx: number, rule: string, snippet: string) => void;

/**
 * Check one `style={...}` expression occupying src[from, to). Plain object literals are scanned for themeable keys
 * (shorthand included); ternary and && branches are scanned individually; anything else (identifier, call, member
 * access, spread of a variable) cannot be verified and is reported as "inline style indirect".
 */
function scanStyleExpr(src: string, from: number, to: number, emit: Emit): void {
  while (from < to && /\s/.test(src[from]!)) from++;
  while (to > from && /\s/.test(src[to - 1]!)) to--;
  const text = src.slice(from, to);
  if (!text) return;
  if (text[0] === "(" && matchParen(src, from) === to) return scanStyleExpr(src, from + 1, to - 1, emit);
  const q = topLevelIndexOf(src, from, to, "?");
  if (q !== -1) {
    // matching top-level ':' (skipping nested ternaries)
    let nest = 0;
    let colon = -1;
    for (let i = q + 1; i < to; i++) {
      const sub = topLevelIndexOf(src, i, to, "?");
      const c = topLevelIndexOf(src, i, to, ":");
      if (c === -1) break;
      if (sub !== -1 && sub < c) {
        nest++;
        i = sub;
        continue;
      }
      if (nest === 0) {
        colon = c;
        break;
      }
      nest--;
      i = c;
    }
    if (colon === -1) return emit(from, "inline style indirect", text.slice(0, 100));
    scanStyleExpr(src, q + 1, colon, emit);
    return scanStyleExpr(src, colon + 1, to, emit);
  }
  const and = topLevelIndexOf(src, from, to, "&&");
  if (and !== -1) return scanStyleExpr(src, and + 2, to, emit);
  if (/^(undefined|null|false)$/.test(text)) return;
  if (text[0] === "{" && matchBrace(src, from) === to) {
    for (const seg of topLevelSegments(blankComments(src.slice(from + 1, to - 1)), from + 1)) {
      const km = seg.text.match(/^["']?([A-Za-z]+)["']?\s*(?::|$)/);
      // Fail closed: spreads, computed keys and anything unparsable are unverifiable.
      if (seg.text.startsWith("...") || !km) {
        emit(seg.offset, "inline style indirect", seg.text.replace(/\s+/g, " ").slice(0, 100));
        continue;
      }
      if (!isThemeableStyleKey(km[1]!)) continue;
      emit(seg.offset, `inline style ${km[1]}`, seg.text.replace(/\s+/g, " ").slice(0, 100));
    }
    return;
  }
  emit(from, "inline style indirect", text.replace(/\s+/g, " ").slice(0, 100));
}

export function scanTsx(src: string): Finding[] {
  const found: Finding[] = [];
  const lineAt = (idx: number) => src.slice(0, idx).split("\n").length;
  const fixed = tsxFixedLines(src);
  const re = /\bstyle=\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = m.index + "style=".length; // the `{` of the JSX expression container
    const close = matchBrace(src, open);
    scanStyleExpr(src, open + 1, close - 1, (idx, rule, snippet) => {
      const line = lineAt(idx);
      if (fixed.has(line) || fixed.has(line - 1)) return; // per key, same semantics as CSS
      found.push({ line, rule, snippet });
    });
    re.lastIndex = close;
  }
  return found;
}

export const formatFindings = (file: string, fs: Finding[]): string[] =>
  fs.map((f) => `${file}:${f.line}: [${f.rule}] ${f.snippet}`);

// Dangling-class check: every statically knowable className token in a .tsx must be a class selector in the stylesheet.
export interface ClassUse {
  /** token: a whole class name; prefix: the static head of a `head-${x}` name; dynamic: an expression with no string literal at all. */
  kind: "token" | "prefix" | "dynamic";
  token: string;
  line: number;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

/**
 * Walks one JS expression starting at `i` (just after an opening `{` or `${`) up to its matching `}`.
 * Collects every string literal (so ternary / && / || branches are covered) and every template literal's static
 * parts. Literals that are operands of ==, ===, !=, !== are comparisons, not class names, and are skipped.
 */
function walkExpr(src: string, start: number, out: { text: string; edge: "" | "prefix" }[], seen: { literals: number }): number {
  let depth = 0;
  let i = start;
  const pushLiteral = (body: string, from: number, to: number) => {
    const before = src.slice(0, from).trimEnd();
    const after = src.slice(to).trimStart();
    if (/[!=]==?$/.test(before) || /^[!=]==?/.test(after)) return;
    seen.literals++;
    for (const t of body.split(/\s+/).filter(Boolean)) out.push({ text: t, edge: "" });
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      pushLiteral(src.slice(i + 1, j), i, j + 1);
      i = j + 1;
    } else if (c === "`") {
      i = walkTemplate(src, i + 1, out, seen);
    } else if (c === "{") {
      depth++;
      i++;
    } else if (c === "}") {
      if (depth === 0) return i;
      depth--;
      i++;
    } else i++;
  }
  return i;
}

/** Walks a template literal body starting after the opening backtick; returns the index after the closing one. */
function walkTemplate(src: string, start: number, out: { text: string; edge: "" | "prefix" }[], seen: { literals: number }): number {
  const parts: { static: string; interpAfter: boolean }[] = [];
  let buf = "";
  let i = start;
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "\\") {
      buf += src[i + 1] ?? "";
      i += 2;
    } else if (src[i] === "$" && src[i + 1] === "{") {
      parts.push({ static: buf, interpAfter: true });
      buf = "";
      i = walkExpr(src, i + 2, out, seen) + 1;
    } else buf += src[i++];
  }
  parts.push({ static: buf, interpAfter: false });
  seen.literals++;
  parts.forEach((p, k) => {
    const tokens = p.static.split(/\s+/).filter(Boolean);
    const touchesPrev = k > 0 && !isSpace(p.static[0]);
    const touchesNext = p.interpAfter && !isSpace(p.static[p.static.length - 1]);
    tokens.forEach((t, n) => {
      if (n === 0 && touchesPrev) return; // tail of an interpolated name: unscannable
      if (n === tokens.length - 1 && touchesNext) out.push({ text: t, edge: "prefix" });
      else out.push({ text: t, edge: "" });
    });
  });
  return i + 1;
}

export function scanClassNames(src: string): ClassUse[] {
  const uses: ClassUse[] = [];
  const lineAt = (idx: number) => src.slice(0, idx).split("\n").length;
  for (const m of src.matchAll(/className=/g)) {
    const at = (m.index ?? 0) + "className=".length;
    const line = lineAt(m.index ?? 0);
    const out: { text: string; edge: "" | "prefix" }[] = [];
    const seen = { literals: 0 };
    let exprText = "";
    if (src[at] === '"') {
      const end = src.indexOf('"', at + 1);
      for (const t of src.slice(at + 1, end).split(/\s+/).filter(Boolean)) out.push({ text: t, edge: "" });
      seen.literals++;
    } else if (src[at] === "{") {
      const end = walkExpr(src, at + 1, out, seen);
      exprText = src.slice(at + 1, end).trim();
    } else continue;
    for (const o of out) uses.push({ kind: o.edge === "prefix" ? "prefix" : "token", token: o.text, line });
    if (seen.literals === 0) uses.push({ kind: "dynamic", token: exprText, line });
  }
  return uses;
}

/** Class names that appear in selector position (the text before a `{`), so url(x.png) and values are not collected. */
export function cssClassNames(css: string): Set<string> {
  const text = stripCssComments(css).text;
  const names = new Set<string>();
  for (const sel of text.matchAll(/([^{};]+)\{/g)) {
    for (const m of sel[1]!.matchAll(/\.([A-Za-z_][\w-]*)/g)) names.add(m[1]!);
  }
  return names;
}
