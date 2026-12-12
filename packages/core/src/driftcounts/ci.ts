import { type DriftCounts, LIMITS } from "@codeplumb/protocol";
import { type DriftInput, driftCheckName, finishRows, safeGroup } from "./names.js";

export interface CiFinding {
  check: string;
  group: string | null;
  status: "blocking" | "warning" | "waived";
}

const EVENT = { blocking: "blocked", warning: "caught", waived: "waived" } as const;

/**
 * The monthly counts of one CI gate run. `blocking` is `blocked`, `warning` is `caught`, `waived` is `waived`; each
 * `existing` count above 0 is one `existing` row with group null. There is no install id: a CI payload names no
 * machine. V3T-16 maps the gate's JSON report onto this input.
 */
export function buildCiCounts(input: {
  month: string;
  findings: readonly CiFinding[];
  existing: Partial<Record<"cycles" | "duplicates", number>>;
}): DriftCounts {
  const counted: DriftInput[] = input.findings.map((f) => ({
    check: driftCheckName(f.check),
    group: safeGroup(f.group),
    event: EVENT[f.status],
    count: 1,
  }));
  for (const check of ["cycles", "duplicates"] as const) {
    const n = input.existing[check] ?? 0;
    if (n > 0) counted.push({ check, group: null, event: "existing", count: Math.floor(n) });
  }
  return {
    month: input.month,
    source: "ci",
    rows: finishRows(counted, LIMITS.drift_rows) as Extract<DriftCounts, { source: "ci" }>["rows"],
  };
}
