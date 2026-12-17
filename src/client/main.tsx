import { createRoot } from "react-dom/client";
import { App } from "./App";

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");

// Bun's HTML bundler cannot resolve an absolute /api/theme.css link, so the
// server-sanitized theme CSS is fetched and injected before the first render
// (no wrong-theme flash). A failed fetch falls back to modernist.css alone.
async function applyTheme(): Promise<void> {
  try {
    const response = await fetch("/api/theme.css");
    if (!response.ok) return;
    const style = document.createElement("style");
    style.id = "theme-css";
    style.textContent = await response.text();
    document.head.appendChild(style);
  } catch {
    // keep the bundled default
  }
}

void applyTheme().then(() => createRoot(container).render(<App />));
