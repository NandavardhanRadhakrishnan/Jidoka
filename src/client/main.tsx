import { createRoot } from "react-dom/client";
import { App } from "./App";

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");

// The active theme is already applied: index.html loads /api/theme.css as a
// render-blocking stylesheet (dropped after a timeout), so render right away.
createRoot(container).render(<App />);
