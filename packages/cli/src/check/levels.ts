import { type CheckName, effectiveMode, type PrecisionTable, type Rules } from "@codeplumb/core";
import type { CrossingFinding, Finding } from "../hooks/findings.js";
import type { CheckItem } from "./sarif.js";

export { levelOf } from "./sarif.js";

const RULE_OF: Record<string, CheckName | undefined> = {
  boundary: "crossings",
  cycle: "cycles",
  duplicate: "duplicates",
  suppression: "suppressions",
};

/**
 * The mode of one finding after the precision bar. `undeclared-import` has no rule and is always `warn`. A crossing
 * follows its source group's mode (a rules.json group's `mode`, else `checks.crossings`); a team group's crossing
 * follows the server's boundary mode only (`block` when the finding is `required`), through the same precision bar.
 */
export function modeOf(
  item: Pick<CheckItem, "check" | "path">,
  finding: Finding,
  rules: Rules,
  table?: PrecisionTable,
): { mode: "warn" | "block"; note?: string } {
  const check = RULE_OF[item.check];
  if (check === undefined) return { mode: "warn" };
  // A type escape or removed tests never block, whatever `checks.suppressions` says.
  if (finding.kind === "suppression" && finding.soft === true) return { mode: "warn" };
  let at: { path: string; groupId?: string } = { path: item.path };
  let r = rules;
  if (finding.kind === "crossing") {
    const c: CrossingFinding = finding;
    if (c.team === true) {
      r = { ...rules, checks: { ...rules.checks, crossings: c.required === true ? "block" : "warn" } };
    } else if (c.srcGroupId !== undefined) at = { ...at, groupId: c.srcGroupId };
  }
  const m = effectiveMode(r, check, at, table);
  return { mode: m.mode === "block" ? "block" : "warn", ...(m.note === undefined ? {} : { note: m.note }) };
}
