import { z } from "zod";
import { GroupIdSchema, GroupSchema } from "../overlay/types.js";

/** `.codeplumb/rules.json` v1 (spec section 14, "Rules file"): the committed, reviewable architecture rules. */
export const RULES_FILE = ".codeplumb/rules.json";
export const RULES_MIN_CONFIDENCE = 0.8;

export const RuleSourceSchema = z.union([
  z.literal("manual"),
  z.literal("inferred"),
  z.string().regex(/^imported:[a-z0-9][a-z0-9._-]{0,49}$/),
]);

/** Import edges into a group that looks like a violation, left out of `mayUse` by inference. */
export const RuleViolationSchema = z.object({ to: GroupIdSchema, edges: z.number().int().min(1) }).strict();

export const GroupModeSchema = z.enum(["warn", "block"]);

export const RuleGroupSchema = GroupSchema.extend({
  /** Globs of the group's public entry files. */
  public: z.array(z.string().min(1).max(300)).max(50).optional(),
  source: RuleSourceSchema.default("manual"),
  confidence: z.number().min(0).max(1).optional(),
  /** Default: true for `manual`, false otherwise. */
  approved: z.boolean().optional(),
  /** Inferred groups only: imports into groups left out of `mayUse` as probable violations. */
  violations: z.array(RuleViolationSchema).max(50).optional(),
  /** Version 2 only: replaces `checks.crossings` for crossings out of this group. */
  mode: GroupModeSchema.optional(),
})
  .strict()
  .transform((g) => ({ ...g, approved: g.approved ?? g.source === "manual" }));

/** Version 1 check levels. */
export const CheckLevelSchema = z.enum(["off", "warn"]);
/** Version 2 check modes. */
export const CheckModeSchema = z.enum(["off", "warn", "block"]);
export const CHECK_NAMES = ["cycles", "duplicates", "suppressions", "crossings"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
export type CheckMode = z.output<typeof CheckModeSchema>;

const V1_CHECKS = z
  .object({
    cycles: CheckLevelSchema.default("warn"),
    duplicates: CheckLevelSchema.default("warn"),
    suppressions: CheckLevelSchema.default("warn"),
  })
  .strict();

export const RuleChecksSchema = z
  .object({
    cycles: CheckModeSchema.default("warn"),
    duplicates: CheckModeSchema.default("warn"),
    suppressions: CheckModeSchema.default("warn"),
    crossings: CheckModeSchema.default("warn"),
  })
  .strict();

const GroupsField = z.array(RuleGroupSchema).max(200).default([]);

export const RulesV1Schema = z
  .object({
    version: z.literal(1),
    groups: GroupsField,
    checks: V1_CHECKS.default({ cycles: "warn", duplicates: "warn", suppressions: "warn" }),
  })
  .strict()
  .superRefine((r, ctx) => {
    r.groups.forEach((g, i) => {
      if (g.mode !== undefined) {
        ctx.addIssue({ code: "custom", path: ["groups", i, "mode"], message: "needs version 2" });
      }
    });
  })
  .transform((r) => ({ ...r, checks: { ...r.checks, crossings: "warn" as CheckMode } }));

export const RulesV2Schema = z
  .object({
    version: z.literal(2),
    groups: GroupsField,
    checks: RuleChecksSchema.default({
      cycles: "warn",
      duplicates: "warn",
      suppressions: "warn",
      crossings: "warn",
    }),
  })
  .strict();

export const RulesSchema = z.discriminatedUnion("version", [RulesV1Schema, RulesV2Schema]);

export type RuleGroup = z.output<typeof RuleGroupSchema>;
export type RuleChecks = z.output<typeof RuleChecksSchema>;
export interface Rules {
  version: 1 | 2;
  groups: RuleGroup[];
  checks: RuleChecks;
}

export function emptyRules(): Rules {
  return {
    version: 1,
    groups: [],
    checks: { cycles: "warn", duplicates: "warn", suppressions: "warn", crossings: "warn" },
  };
}

/** True when the rules hold a value only a version 2 file can carry. */
export function needsV2(rules: Rules): boolean {
  return (
    CHECK_NAMES.some((c) => rules.checks[c] === "block") ||
    rules.checks.crossings !== "warn" ||
    rules.groups.some((g) => g.mode !== undefined)
  );
}

/** Validates rules already in memory (a version 1 value carries `crossings: "warn"`, which a file may not). */
export function normalizeRules(rules: Rules): Rules {
  if (rules.version === 2) return RulesV2Schema.parse(rules);
  const { crossings: _crossings, ...checks } = rules.checks;
  return RulesV1Schema.parse({ ...rules, checks });
}
