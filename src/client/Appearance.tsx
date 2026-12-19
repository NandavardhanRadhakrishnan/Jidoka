import { useEffect, useMemo, useRef, useState } from "react";
import { TOKENS, validateTokenValue, type TokenKind } from "../domain/theme";
import { api, ApiError, type ThemesListing } from "./api";
import { refreshThemeCss } from "./themeCss";
import { applyTokensLive, clearTokensLive, exportTheme, parseImportedTheme } from "./themeHelpers";

type ThemeRow = ThemesListing["themes"][number];

const KIND_ORDER: TokenKind[] = ["color", "font", "weight", "length", "number", "enum", "shadow", "any"];
const KIND_LABEL: Record<TokenKind, string> = {
  color: "Colors",
  font: "Fonts",
  weight: "Weights",
  length: "Sizes and spacing",
  number: "Numbers",
  enum: "Text transforms",
  shadow: "Shadows",
  any: "Other",
};
const DEFAULT_ID = "modernist";

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name.replace(/[^\w-]+/g, "-") || "theme"}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function TokenEditor({ theme, onSaved, onError }: { theme: ThemeRow; onSaved: (t: ThemeRow, ignored: string[]) => void; onError: (m: string) => void }) {
  const readOnly = theme.bundled === true;
  const [name, setName] = useState(theme.name);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(TOKENS).map(([k, d]) => [k, theme.tokens[k] ?? d.default])),
  );
  const [busy, setBusy] = useState(false);
  const touched = useRef(new Set<string>());

  const invalid = useMemo(
    () => new Set(Object.entries(values).filter(([k, v]) => !validateTokenValue(k, v)).map(([k]) => k)),
    [values],
  );

  useEffect(
    () => () => {
      clearTokensLive([...touched.current]);
      touched.current.clear();
    },
    [],
  );

  function change(token: string, value: string) {
    setValues((v) => ({ ...v, [token]: value }));
    if (readOnly) return;
    if (validateTokenValue(token, value)) {
      touched.current.add(token);
      applyTokensLive({ [token]: value });
    } else {
      clearTokensLive([token]);
    }
  }

  async function save() {
    setBusy(true);
    try {
      const tokens = Object.fromEntries(Object.entries(values).filter(([k, v]) => TOKENS[k]!.default !== v));
      const { theme: saved, ignored } = await api.themeUpdate(theme.id, { name: name.trim() || theme.name, tokens });
      onSaved(saved, ignored);
    } catch (e) {
      onError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="token-editor">
      {readOnly && <p className="text-muted">Bundled themes are read-only. Duplicate it to customise.</p>}
      <div className="field">
        <label>Name</label>
        <input className="input" value={name} disabled={readOnly} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </div>
      {KIND_ORDER.map((kind) => {
        const names = Object.keys(TOKENS).filter((k) => TOKENS[k]!.kind === kind);
        if (names.length === 0) return null;
        return (
          <div key={kind} className="token-group">
            <h6>{KIND_LABEL[kind]}</h6>
            {names.map((token) => {
              const def = TOKENS[token]!;
              const bad = invalid.has(token);
              return (
                <div key={token} className="token-row">
                  <span className="token-name mono">{token}</span>
                  <input
                    className={bad ? "input mono input-invalid" : "input mono"}
                    aria-label={token}
                    aria-invalid={bad}
                    value={values[token]}
                    disabled={readOnly}
                    onChange={(e) => change(token, e.target.value)}
                  />
                  <button
                    className="btn btn-ghost btn-compact"
                    disabled={readOnly || values[token] === def.default}
                    onClick={() => change(token, def.default)}
                  >
                    Reset
                  </button>
                  {bad && <span className="token-error error-text">Not a valid {def.kind} value.</span>}
                </div>
              );
            })}
          </div>
        );
      })}
      {!readOnly && (
        <button className="btn btn-primary self-start follow-up" disabled={busy || invalid.size > 0} onClick={() => void save()}>
          {busy ? "Saving…" : "Save theme"}
        </button>
      )}
    </div>
  );
}

export function Appearance() {
  const [listing, setListing] = useState<ThemesListing | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function load(select?: string) {
    try {
      const l = await api.themesList();
      setListing(l);
      setSelectedId((cur) => select ?? cur ?? (l.themes.some((t) => t.id === l.activeId) ? l.activeId : DEFAULT_ID));
    } catch (e) {
      setError(message(e));
    }
  }
  useEffect(() => {
    void load();
  }, []);

  if (!listing) {
    return (
      <section>
        <h6>Appearance</h6>
        <p className="text-muted">{error ?? "Loading…"}</p>
      </section>
    );
  }

  // activeId may name a corrupt/missing theme while the server serves Modernist.
  const activeId = listing.themes.some((t) => t.id === listing.activeId) ? listing.activeId : DEFAULT_ID;
  const selected = listing.themes.find((t) => t.id === selectedId) ?? listing.themes.find((t) => t.id === activeId);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const ignoredNotice = (ignored: string[]) =>
    ignored.length ? `Ignored ${ignored.length} invalid token${ignored.length === 1 ? "" : "s"}: ${ignored.join(", ")}` : null;

  const activate = (id: string) =>
    run(async () => {
      await api.themeActivate(id);
      await refreshThemeCss();
      await load();
    });

  const duplicate = (t: ThemeRow) =>
    run(async () => {
      const { theme, ignored } = await api.themeCreate({ name: `${t.name} copy`.slice(0, 60), tokens: t.tokens });
      setNotice(ignoredNotice(ignored));
      await load(theme.id);
    });

  const remove = (t: ThemeRow) =>
    run(async () => {
      await api.themeDelete(t.id);
      setSelectedId(null);
      await load(activeId);
    });

  const importFile = (file: File) =>
    run(async () => {
      const parsed = parseImportedTheme(await file.text());
      if ("error" in parsed) throw new Error(parsed.error);
      const { theme, ignored } = await api.themeCreate(parsed);
      setNotice(ignoredNotice(ignored));
      await load(theme.id);
    });

  return (
    <section>
      <h6>Appearance</h6>
      <div className="theme-list">
        {listing.themes.map((t) => (
          <button
            key={t.id}
            className={t.id === selected?.id ? "theme-option active" : "theme-option"}
            onClick={() => setSelectedId(t.id)}
          >
            <span>{t.name}</span>
            {t.bundled && <span className="tag tag-neutral tag-compact">bundled</span>}
            {t.id === activeId && <span className="tag tag-accent tag-compact">active</span>}
          </button>
        ))}
      </div>
      <div className="row-gap-2 follow-up-roomy">
        <button className="btn btn-secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
          Import
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void importFile(file);
          }}
        />
        {selected && (
          <>
            <button
              className="btn btn-primary"
              disabled={busy || selected.id === activeId}
              onClick={() => void activate(selected.id)}
            >
              Use this theme
            </button>
            <button className="btn btn-secondary" disabled={busy} onClick={() => download(selected.name, exportTheme(selected))}>
              Export
            </button>
            <button className="btn btn-secondary" disabled={busy} onClick={() => void duplicate(selected)}>
              Duplicate
            </button>
            {!selected.bundled && (
              <button
                className="btn btn-secondary btn-danger"
                disabled={busy || selected.id === activeId}
                title={selected.id === activeId ? "Switch to another theme first" : undefined}
                onClick={() => void remove(selected)}
              >
                Delete
              </button>
            )}
          </>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
      {notice && <p className="text-muted">{notice}</p>}
      {selected && (
        <TokenEditor
          key={selected.id}
          theme={selected}
          onError={setError}
          onSaved={(saved, ignored) => {
            setNotice(ignoredNotice(ignored) ?? "Saved.");
            setError(null);
            void (async () => {
              // The live preview is inline; clear it once the saved CSS is applied.
              if (saved.id === activeId) await refreshThemeCss();
              await load(saved.id);
            })();
          }}
        />
      )}
    </section>
  );
}
