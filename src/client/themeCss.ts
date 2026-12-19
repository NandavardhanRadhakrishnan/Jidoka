/** How long a theme.css request may take before the current styling is kept. */
export const THEME_CSS_TIMEOUT_MS = 3000;

let started = 0;
let applied = 0;

/**
 * Re-fetches the server-rendered active theme and swaps it into <style id="theme-css">
 * (replacing the boot-time <link id="theme-css"> from index.html in place, so the
 * cascade order stays the same). An older response never overwrites a newer one.
 */
export async function refreshThemeCss(doc: Document = document, fetchFn: typeof fetch = fetch): Promise<void> {
  const mine = ++started;
  try {
    const response = await fetchFn("/api/theme.css", {
      cache: "no-store",
      signal: AbortSignal.timeout(THEME_CSS_TIMEOUT_MS),
    });
    if (!response.ok) return;
    const css = await response.text();
    if (mine < applied) return;
    applied = mine;
    let style = doc.getElementById("theme-css");
    if (!style || style.tagName !== "STYLE") {
      const next = doc.createElement("style");
      next.id = "theme-css";
      if (style) style.replaceWith(next);
      else doc.head.appendChild(next);
      style = next;
    }
    style.textContent = css;
  } catch {
    // keep what is applied
  }
}
