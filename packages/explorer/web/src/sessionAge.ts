// How long ago a session change set was last updated, as the Team layer words it. Both times come from the cache, so
// the same cache gives the same words whenever it is opened: the browser's clock is never read here.

/** A session quiet for longer than this (30 minutes) is idle. */
export const IDLE_AFTER_S = 30 * 60;

export interface SessionAge {
  /** `just now`, `<n> min ago` or `<n> h ago`; `age unknown` when a time does not parse. */
  label: string;
  /** Quiet for more than 30 minutes. The row adds ` · idle` to the label and mutes itself. */
  idle: boolean;
}

/**
 * The age of a session: `generatedAt - updatedAt`, from the cache's `meta.pulled_at` and the change set's `updated_at`
 * (both ISO). Under 2 minutes is `just now`, under 60 minutes `<n> min ago`, then `<n> h ago`, each rounded down. An
 * `updatedAt` after `generatedAt` (a clock a little ahead) counts as 0.
 */
export function sessionAge(updatedAt: string, generatedAt: string): SessionAge {
  const from = Date.parse(updatedAt);
  const to = Date.parse(generatedAt);
  if (Number.isNaN(from) || Number.isNaN(to)) return { label: "age unknown", idle: false };
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  const idle = seconds > IDLE_AFTER_S;
  if (seconds < 120) return { label: "just now", idle };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { label: `${minutes} min ago`, idle };
  return { label: `${Math.floor(minutes / 60)} h ago`, idle };
}

/** The label as the row shows it: `45 min ago · idle`. */
export const sessionAgeText = (age: SessionAge): string => (age.idle ? `${age.label} · idle` : age.label);
