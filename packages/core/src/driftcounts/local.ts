import { type DriftCounts, LIMITS } from "@codeplumb/protocol";
import type { CatchEntry } from "../catchlog/log.js";
import { rulesForPath } from "../rules/forPath.js";
import { emptyRules, type Rules } from "../rules/schema.js";
import { type DriftInput, driftCheckName, finishRows, safeGroup } from "./names.js";

const LOCAL = new Set(["caught", "fixed", "stale"]);

/** The UTC month (`YYYY-MM`) of a timestamp, or null when it is not a date. */
function monthOf(ts: string): string | null {
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 7);
}

/**
 * The monthly counts of a catch log for one machine. Counts the entries whose `ts` falls in `month` (UTC) by check,
 * group and event. The group is the id of the first group of `rules.json` (never an overlay or team group) whose
 * selectors match the entry's path; the path itself is read here and goes no further. With no rules, or rules that did
 * not load, every group is null. Nothing but the check name, the group id, the event and a count is in the result.
 */
export function buildLocalCounts(input: {
  month: string;
  install: string;
  entries: readonly CatchEntry[];
  rules?: Rules;
}): DriftCounts {
  const rules = input.rules ?? emptyRules();
  const groupOf = new Map<string, string | null>();
  const group = (p: string): string | null => {
    if (rules.groups.length === 0) return null;
    let g = groupOf.get(p);
    if (g === undefined) {
      const first = rulesForPath(p, { rules }).groups.find((x) => x.origin === "rules");
      g = safeGroup(first?.id);
      groupOf.set(p, g);
    }
    return g;
  };
  const counted: DriftInput[] = [];
  for (const e of input.entries) {
    // Lint findings are not sent: the server has no name for them, and `other` would mix them in.
    if (e.check === "lint" || !LOCAL.has(e.event) || monthOf(e.ts) !== input.month) continue;
    counted.push({ check: driftCheckName(e.check), group: group(e.path), event: e.event, count: 1 });
  }
  return {
    month: input.month,
    source: "local",
    install: input.install,
    rows: finishRows(counted, LIMITS.drift_rows) as Extract<DriftCounts, { source: "local" }>["rows"],
  };
}
