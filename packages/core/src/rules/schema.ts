import { z } from "zod";
import { GroupSchema } from "../overlay/types.js";

/** `.codeplumb/rules.json` v1 (spec section 14, "Rules file"): the committed, reviewable architecture rules. */
export const RULES_FILE = ".codeplumb/rules.json";
export const RULES_MIN_CONFIDENCE = 0.8;

export const RuleSourceSchema = z.union([
  z.literal("manual"),
  z.literal("inferred"),
  z.string().regex(/^imported:[a-z0-9][a-z0-9._-]{0,49}$/),
]);

export const RuleGroupSchema = GroupSchema.extend({
  /** Globs of the group's public entry files. */
  public: z.array(z.string().min(1).max(300)).max(50).optional(),
  source: RuleSourceSchema.default("manual"),
  confidence: z.number().min(0).max(1).optional(),
  /** Default: true for `manual`, false otherwise. */
  approved: z.boolean().optional(),
})
  .strict()
  .transform((g) => ({ ...g, approved: g.approved ?? g.source === "manual" }));

export const CheckLevelSchema = z.enum(["off", "warn"]);

export const RuleChecksSchema = z
  .object({
    cycles: CheckLevelSchema.default("warn"),
    duplicates: CheckLevelSchema.default("warn"),
    suppressions: CheckLevelSchema.default("warn"),
  })
  .strict();

export const RulesSchema = z
  .object({
    version: z.literal(1),
    groups: z.array(RuleGroupSchema).max(200).default([]),
    checks: RuleChecksSchema.default({ cycles: "warn", duplicates: "warn", suppressions: "warn" }),
  })
  .strict();

export type RuleGroup = z.output<typeof RuleGroupSchema>;
export type RuleChecks = z.output<typeof RuleChecksSchema>;
export type Rules = z.output<typeof RulesSchema>;

export function emptyRules(): Rules {
  return { version: 1, groups: [], checks: { cycles: "warn", duplicates: "warn", suppressions: "warn" } };
}
