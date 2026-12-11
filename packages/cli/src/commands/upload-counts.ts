import { readFileSync, statSync } from "node:fs";
import { buildCiCounts, type CiFinding, type DriftCounts, type Rules, rulesForPath } from "@codeplumb/core";
import { loadPolicy } from "../check/policy.js";

// The gate's counts for a pull request's change set: `codeplumb upload --pr ... --counts <file>` reads the JSON report
// `codeplumb check --json` wrote (the Action's gate step leaves it as `check.json`) and keeps nothing from it but the
// number of findings per check name, group id and outcome. No path, symbol name, message, key or login is copied.

/** The `ci` form of the counts payload: what the `q` record carries. */
export type CiCounts = Extract<DriftCounts, { source: "ci" }>;

export type CountsResult = { counts: CiCounts } | { reason: string };

/** A report is a few hundred findings at most; a file far above that is not one. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const BAD_FINDING = "a finding does not match the report's shape";

/**
 * Maps the gate's JSON report to the counts of one CI run. A finding's check name is mapped by `buildCiCounts`; its
 * group is the first group of origin `rules` whose selectors match its path in `rules` (the `rules.json` of the pull
 * request's base commit), else none. Blocking, warning and waived findings count; a `policy` finding is not drift and
 * is left out; the baseline's `existingBy` gives the existing counts. A report that failed, or is not shaped like one,
 * gives a reason and no counts.
 */
export function ciCountsFromReport(report: unknown, rules: Rules, month: string): CountsResult {
  if (!isObject(report)) return { reason: "the report is not an object" };
  if ("failed" in report) return { reason: "the gate failed" };
  const list = report.findings;
  if (!Array.isArray(list)) return { reason: "the report has no findings list" };
  const findings: CiFinding[] = [];
  for (const f of list) {
    if (!isObject(f) || typeof f.check !== "string" || typeof f.path !== "string") {
      return { reason: BAD_FINDING };
    }
    if (f.status !== "new" && f.status !== "existing" && f.status !== "waived")
      return { reason: BAD_FINDING };
    if (f.level !== "error" && f.level !== "warning" && f.level !== "note") return { reason: BAD_FINDING };
    if (f.check === "policy" || f.status === "existing") continue;
    const status = f.status === "waived" ? "waived" : f.level === "error" ? "blocking" : "warning";
    const group = rulesForPath(f.path, { rules }).groups.find((g) => g.origin === "rules");
    findings.push({ check: f.check, group: group === undefined ? null : group.id, status });
  }
  const existing: { cycles: number; duplicates: number } = { cycles: 0, duplicates: 0 };
  if (report.existingBy !== undefined) {
    const e = report.existingBy;
    if (!isObject(e)) return { reason: "existingBy does not match the report's shape" };
    for (const k of ["cycles", "duplicates"] as const) {
      const n = e[k] ?? 0;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
        return { reason: "existingBy does not match the report's shape" };
      }
      existing[k] = n;
    }
  }
  const counts = buildCiCounts({ month, findings, existing });
  return counts.source === "ci" ? { counts } : { reason: "the counts are not a CI payload" };
}

/**
 * Reads `file` (the gate's report) and the rules of `base` (the pull request's base commit, through the gate's policy
 * reader) and maps them with `ciCountsFromReport`. A missing, unreadable or oversized file, one that is not JSON, one
 * the gate marked failed or one that is not a report gives a reason and no counts. The month is `now`'s UTC month.
 */
export function readCountsFile(file: string, o: { root: string; base: string; now: Date }): CountsResult {
  let text: string;
  try {
    if (statSync(file).size > MAX_REPORT_BYTES) return { reason: "the report file is too large" };
    text = readFileSync(file, "utf8");
  } catch {
    return { reason: "the report file is missing or unreadable" };
  }
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    return { reason: "the report file is not JSON" };
  }
  let rules: Rules;
  try {
    rules = loadPolicy(o.root, o.base).rules;
  } catch {
    return { reason: "the rules at the base commit cannot be read" };
  }
  return ciCountsFromReport(report, rules, o.now.toISOString().slice(0, 7));
}
