import { languageOfPath } from "../lang/index.js";
import { blockNote, type PrecisionTable, precisionTable } from "./precision.js";
import { CHECK_NAMES, type CheckMode, type CheckName, type Rules } from "./schema.js";

export interface EffectiveMode {
  mode: CheckMode;
  note?: string;
}

function langOf(p: string): string {
  const mod = languageOfPath(p);
  if (mod) return mod.id;
  const base = p.slice(p.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : base;
}

/**
 * The mode that applies to one finding: the check's (or, for a crossing, its group's) mode after the precision bar.
 * A block on a graph-based check in a language below the bar, or with no row, is a warning with a note.
 */
export function effectiveMode(
  rules: Rules,
  check: CheckName,
  at: { path: string; groupId?: string },
  t: PrecisionTable = precisionTable(),
): EffectiveMode {
  let mode: CheckMode = rules.checks[check];
  if (check === "crossings" && at.groupId !== undefined) {
    const g = rules.groups.find((x) => x.id === at.groupId);
    if (g?.mode !== undefined) mode = g.mode;
  }
  if (mode !== "block" || check === "suppressions") return { mode };
  const note = blockNote(langOf(at.path), t);
  return note === undefined ? { mode } : { mode: "warn", note };
}

/** Sets one check's mode, or one group's. Pure. */
export function setRuleMode(rules: Rules, target: string, mode: CheckMode): Rules {
  if ((CHECK_NAMES as readonly string[]).includes(target)) {
    return { ...rules, checks: { ...rules.checks, [target]: mode } };
  }
  if (!rules.groups.some((g) => g.id === target)) throw new Error(`unknown check or group: ${target}`);
  if (mode === "off") throw new Error("a group's mode is warn or block");
  return { ...rules, groups: rules.groups.map((g) => (g.id === target ? { ...g, mode } : g)) };
}
