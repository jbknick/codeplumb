import type { DriftCounts } from "@codeplumb/protocol";

/**
 * The bytes of a counts payload: compact JSON with the keys in a fixed order (`month, source, install, rows`, and per
 * row `check, group, event, count`), no trailing newline. The dry run and every send use this one function, so what is
 * printed is what is sent.
 */
export function serializeDriftCounts(payload: DriftCounts): string {
  const rows = payload.rows.map((r) => ({ check: r.check, group: r.group, event: r.event, count: r.count }));
  return JSON.stringify(
    payload.source === "local"
      ? { month: payload.month, source: payload.source, install: payload.install, rows }
      : { month: payload.month, source: payload.source, rows },
  );
}
