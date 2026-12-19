import { createRoot } from "react-dom/client";
import { App } from "./App";
import { refreshThemeCss } from "./themeCss";

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");

// Bun's HTML bundler cannot resolve an absolute /api/theme.css link, so the
// server-sanitized theme CSS is fetched and injected before the first render
// (no wrong-theme flash). A failed fetch falls back to modernist.css alone.
void refreshThemeCss().then(() => createRoot(container).render(<App />));
