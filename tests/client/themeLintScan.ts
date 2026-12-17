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
      inRoot: stack.some((s) => /^:root\b/.test(s)),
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
      buf = "";
      continue;
    }
    if (paren === 0 && ch === "}") {
      flush();
      stack.pop();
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

export function scanTsx(src: string): Finding[] {
  const found: Finding[] = [];
  const lineAt = (idx: number) => src.slice(0, idx).split("\n").length;
  const re = /style=\{\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = m.index + "style={".length; // the inner `{`
    const close = matchBrace(src, open);
    const body = src.slice(open + 1, close - 1);
    for (const seg of topLevelSegments(body, open + 1)) {
      const km = seg.text.match(/^["']?([A-Za-z]+)["']?\s*:/);
      if (!km || !isThemeableStyleKey(km[1]!)) continue;
      found.push({
        line: lineAt(seg.offset),
        rule: `inline style ${km[1]}`,
        snippet: seg.text.replace(/\s+/g, " ").slice(0, 100),
      });
    }
    re.lastIndex = close;
  }
  return found;
}

export const formatFindings = (file: string, fs: Finding[]): string[] =>
  fs.map((f) => `${file}:${f.line}: [${f.rule}] ${f.snippet}`);
