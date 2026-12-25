import { DRIFT_CHECKS, type DriftCountRow, GroupIdSchema } from "@codeplumb/protocol";

export type DriftCheck = (typeof DRIFT_CHECKS)[number];

const BY_NAME: Readonly<Record<string, DriftCheck>> = {
  boundary: "crossings",
  cycle: "cycles",
  duplicate: "duplicates",
  suppression: "suppressions",
  import: "imports",
  "undeclared-import": "imports",
};

/**
 * The counts name of a check: `boundary` is `crossings`, `cycle` is `cycles`, `duplicate` is `duplicates`,
 * `suppression` is `suppressions`, `import` and `undeclared-import` are `imports`, a name that already is one of the
 * counts names stays, and anything else (`forbid`, `size`) is `other`. The catch log's check name is a free string, so it is never copied.
 */
export function driftCheckName(check: string): DriftCheck {
  const mapped = BY_NAME[check];
  if (mapped !== undefined) return mapped;
  return (DRIFT_CHECKS as readonly string[]).includes(check) ? (check as DriftCheck) : "other";
}

/** A group id from `rules.json` or a gate report is untrusted text: only a valid group id is sent, else null. */
export const safeGroup = (id: string | null | undefined): string | null =>
  id !== null && id !== undefined && GroupIdSchema.safeParse(id).success ? id : null;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const groupCmp = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : cmp(a, b);

/** The check names every payload reports, with a `caught` row of group null even at 0. */
export const ALWAYS_CHECKS: readonly DriftCheck[] = ["crossings", "cycles", "duplicates", "suppressions"];

/** The row cap of one payload (`LIMITS.drift_rows`), repeated here so a cut can be done before the schema runs. */
const MAX_COUNT = 1_000_000;

export interface DriftInput {
  check: DriftCheck;
  group: string | null;
  event: string;
  count: number;
}

/**
 * Adds up `(check, group, event)` and returns the rows in payload order: by check, then group (null first, then
 * bytewise), then event. Every `ALWAYS_CHECKS` check gets a `caught` row with group null. A row of count 0 is kept
 * only for those. Over `maxRows` rows, the groups are dropped (every row has group null) and the counts re-added.
 */
export function finishRows(entries: Iterable<DriftInput>, maxRows: number): DriftCountRow[] {
  const list = [...entries];
  const build = (dropGroups: boolean): DriftCountRow[] => {
    const sums = new Map<string, DriftCountRow>();
    const add = (check: DriftCheck, group: string | null, event: string, count: number): void => {
      const g = dropGroups ? null : group;
      const key = JSON.stringify([check, g, event]);
      const prev = sums.get(key);
      if (prev === undefined)
        sums.set(key, { check, group: g, event: event as DriftCountRow["event"], count });
      else prev.count += count;
    };
    for (const c of ALWAYS_CHECKS) add(c, null, "caught", 0);
    for (const e of list) add(e.check, e.group, e.event, e.count);
    return [...sums.values()]
      .filter(
        (r) => r.count > 0 || (r.event === "caught" && r.group === null && ALWAYS_CHECKS.includes(r.check)),
      )
      .map((r) => ({ ...r, count: Math.min(r.count, MAX_COUNT) }))
      .sort((a, b) => cmp(a.check, b.check) || groupCmp(a.group, b.group) || cmp(a.event, b.event));
  };
  const rows = build(false);
  return rows.length > maxRows ? build(true) : rows;
}
