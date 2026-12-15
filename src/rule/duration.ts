import type { WaitUntil } from "../domain/rule";

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** "<n>m|h|d" as plain elapsed milliseconds; null when malformed. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+)([mhd])$/.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

/** "+<n>m|h|d" or "-<n>m|h|d" as signed milliseconds; the sign is required. */
export function parseOffset(text: string): number | null {
  const m = /^([+-])(.+)$/.exec(text.trim());
  if (!m) return null;
  const ms = parseDuration(m[2]!);
  if (ms === null) return null;
  return m[1] === "-" ? -ms : ms;
}

/** When a wait should wake on its own (ISO), or null when it has no timer. */
export function computeWakeAt(until: WaitUntil | undefined, nowMs: number, deadline: string | null): string | null {
  if (!until) return null;
  if ("after" in until) {
    const ms = parseDuration(until.after);
    if (ms === null) throw new Error(`invalid duration "${until.after}"`);
    return new Date(nowMs + ms).toISOString();
  }
  const offset = parseOffset(until.deadlineOffset);
  if (offset === null) throw new Error(`invalid duration "${until.deadlineOffset}"`);
  if (!deadline) throw new Error("wait step needs a task deadline for deadlineOffset");
  return new Date(new Date(`${deadline}T00:00:00Z`).getTime() + offset).toISOString();
}
