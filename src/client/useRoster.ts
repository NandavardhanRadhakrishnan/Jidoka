import { useEffect, useState } from "react";
import { api } from "./api";
import type { Roster } from "../domain/roster";

/** The roster for display; null until it loads. Re-fetched every `pollMs` when given. */
export function useRoster(pollMs?: number): Roster | null {
  const [roster, setRoster] = useState<Roster | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .roster()
        .then((next) => live && setRoster(next))
        .catch(() => {});
    void load();
    const timer = pollMs ? setInterval(() => void load(), pollMs) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [pollMs]);
  return roster;
}
