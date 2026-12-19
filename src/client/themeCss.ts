/** Re-fetches the server-rendered active theme and swaps it into <style id="theme-css">. */
export async function refreshThemeCss(): Promise<void> {
  try {
    const response = await fetch("/api/theme.css");
    if (!response.ok) return;
    const css = await response.text();
    let style = document.getElementById("theme-css");
    if (!style) {
      style = document.createElement("style");
      style.id = "theme-css";
      document.head.appendChild(style);
    }
    style.textContent = css;
  } catch {
    // keep what is applied
  }
}
