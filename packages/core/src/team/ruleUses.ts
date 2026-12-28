import { LIMITS, type RuleUse, RuleUseIdSchema } from "@codeplumb/protocol";
import type { ForbidUses } from "../rules/forbid.js";

/**
 * The rule-use records of a main upload (`l`, spec section 20, "Rule-use records"): per forbid rule, how many uses it
 * still has and in how many files. Pure functions of the counts; the numbers come from `existingUses`, which reads
 * files, and nothing here sends a request. A record holds the rule id, which is text a team wrote, and two numbers.
 */

/** Rules left out of the records, by reason (the dry run prints them). */
export interface RuleUseDrops {
  /** An id the protocol does not accept (`[a-z0-9-]{1,64}`): skipped, never sent, never a failed upload. */
  bad_id: number;
  /** The rule's pattern ran out of time, so its numbers mean nothing. */
  timed_out: number;
  /** The rule's pattern could not run (unusable, or no grammar). Absent when there is none. */
  not_run?: number;
  /** Rules beyond the first `LIMITS.rule_uses` by id. */
  over_limit: number;
}

export const noRuleUseDrops = (): RuleUseDrops => ({ bad_id: 0, timed_out: 0, over_limit: 0 });

/**
 * One record per rule with a valid id and numbers, sorted by id, at most `LIMITS.rule_uses` of them (the first ones by
 * sorted id, the rest counted in `over_limit`). Sorted by code unit, as the part builder sorts, so a resend is
 * byte-identical.
 */
export function buildRuleUseRecords(
  uses: readonly ForbidUses[],
  limit: number = LIMITS.rule_uses,
): { records: RuleUse[]; drops: RuleUseDrops } {
  const drops = noRuleUseDrops();
  const fit: RuleUse[] = [];
  const seen = new Set<string>();
  for (const u of uses) {
    if (!RuleUseIdSchema.safeParse(u.rule).success || seen.has(u.rule)) {
      drops.bad_id += 1;
      continue;
    }
    seen.add(u.rule);
    if (u.timedOut) {
      drops.timed_out += 1;
      continue;
    }
    if (u.skipped !== undefined) {
      drops.not_run = (drops.not_run ?? 0) + 1;
      continue;
    }
    fit.push({ rule: u.rule, uses: u.uses, files: u.files });
  }
  fit.sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  drops.over_limit = Math.max(0, fit.length - limit);
  return { records: fit.slice(0, limit), drops };
}
