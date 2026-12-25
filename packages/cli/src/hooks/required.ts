import { type CheckName, effectiveMode, type PrecisionTable, type Rules } from "@codeplumb/core";
import type { Finding } from "./findings.js";

/** The check and the effective-mode position of a finding, or undefined for a kind that is never marked. */
function target(f: Finding): { check: CheckName; at: { path: string; groupId?: string } } | undefined {
  switch (f.kind) {
    case "duplicate":
      return { check: "duplicates", at: { path: f.path } };
    case "cycle": {
      const first = f.files[0];
      return first === undefined ? undefined : { check: "cycles", at: { path: first } };
    }
    case "suppression":
      // A soft hit never blocks, so it is never required in CI.
      if (f.soft === true) return undefined;
      return { check: "suppressions", at: { path: f.path } };
    case "crossing":
      // A team crossing keeps its own ending (`Required check in CI.`, from the team's boundary mode).
      if (f.team === true) return undefined;
      return {
        check: "crossings",
        at: { path: f.srcPath, ...(f.srcGroupId === undefined ? {} : { groupId: f.srcGroupId }) },
      };
    default:
      return undefined;
  }
}

/**
 * Marks each finding with its effective mode from the BASE copy of rules.json (spec section 14, "Required in CI"):
 * `requiredInCi` for a `block`, `blockNote` for a block the precision bar did not apply. Nothing is marked without
 * rules. Returns how many findings it set `requiredInCi` on. Only the printed text and the re-prompt count read the
 * marks; no hook blocks on them.
 */
export function markRequired(findings: Finding[], rules: Rules | undefined, table?: PrecisionTable): number {
  if (rules === undefined) return 0;
  let required = 0;
  for (const f of findings) {
    const t = target(f);
    if (t === undefined || f.kind === "import") continue;
    const { mode, note } = effectiveMode(rules, t.check, t.at, table);
    if (mode === "block") {
      f.requiredInCi = true;
      required++;
    } else if (mode === "warn" && note !== undefined) f.blockNote = note;
  }
  return required;
}
