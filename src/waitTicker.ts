import { wakeDueWaits, type AppDeps } from "./orchestrator";

/**
 * Wakes timed waits whose time has come: once immediately, then every
 * `intervalMs`. A tick is skipped while the previous one is still running, and
 * a failing tick is logged, never thrown. Waits are resumed one at a time.
 * Returns a function that stops it.
 */
export function startWaitTicker(
  deps: AppDeps,
  intervalMs = 60_000,
  wake: (deps: AppDeps) => Promise<number> = wakeDueWaits,
): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await wake(deps);
      } catch (error) {
        console.error("[waits] wake tick failed:", error);
      } finally {
        running = false;
      }
    })();
  };
  tick();
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}
