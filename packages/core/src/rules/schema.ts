import { z } from "zod";
import { GroupIdSchema, GroupSchema } from "../overlay/types.js";
import { astRule } from "../recipe/schema.js";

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
  /** `any`: a target passes when it is in at least one group of `mayUse` (default: in every group it has). */
  mayUseMatch: z.literal("any").optional(),
  /** With `mayUseMatch: any`: groups no target may be in (the target's other groups are not asked). */
  mayNotUse: z.array(GroupIdSchema).max(50).optional(),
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
    forbid: CheckLevelSchema.default("warn"),
  })
  .strict();

/** The size check's switch (`off` or `warn`; never `block`). */
export const SizeModeSchema = z.enum(["off", "warn"], {
  error: () => "the size check is `off` or `warn`; it never blocks",
});

/** Version 2 only: the size check's limits. */
export const SizeLimitsSchema = z
  .object({
    /** A source file over this many lines is large. */
    maxLines: z.number().int().min(100).max(10000).default(600),
    /** A file already over the limit warns when a change adds at least this many lines. */
    minGrowth: z.number().int().min(1).max(1000).default(20),
  })
  .strict();
export type SizeLimits = z.output<typeof SizeLimitsSchema>;
export const DEFAULT_SIZE_LIMITS: SizeLimits = { maxLines: 600, minGrowth: 20 };

export const RuleChecksSchema = z
  .object({
    cycles: CheckModeSchema.default("warn"),
    duplicates: CheckModeSchema.default("warn"),
    suppressions: CheckModeSchema.default("warn"),
    crossings: CheckModeSchema.default("warn"),
    /** Forbid rules (`off` or `warn`; never `block`). */
    forbid: CheckLevelSchema.default("warn"),
    /** Version 2 only; absent means `off`, so a file without it parses to what it did before. */
    size: SizeModeSchema.optional(),
    /** Version 2 only: the lint request at Stop; absent means `warn`. */
    lint: z
      .enum(["off", "warn"], { error: () => "the lint check is `off` or `warn`; it never blocks" })
      .optional(),
  })
  .strict();

/** A rule id: lowercase letters, digits and dashes. Unique across `forbid`, `judgment` and `lint`. */
const RuleIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);
const FilesSchema = z.array(z.string().min(1).max(300)).min(1).max(50);
const SourceTextSchema = z.string().max(200);

function compiles(regex: string, flags: string | undefined): boolean {
  try {
    new RegExp(regex, `${flags ?? ""}g`);
    return true;
  } catch {
    return false;
  }
}

/** Escapes every ASCII character that is not a letter, digit or underscore, so a specifier is matched as plain text. */
function escapeSpecifier(spec: string): string {
  return spec.replace(/[^0-9A-Za-z_\u0080-\uffff]/g, "\\$&");
}

/**
 * The one regex of an `imports` rule: a specifier (or the specifier followed by `/...`) as the quoted string of
 * `from "..."`, `import "..."`, `import("...")` or `require("...")`, in `"`, `'` or a backtick (a backtick with
 * no `${`: the specifier must be followed by the closing backtick). One block comment may sit between the paren and
 * the string (`import(/* webpackChunkName: "m" *\/ "moment")`). The keyword must not follow a word character, `$` or a single `.` (a spread `...require(` is fine),
 * so `Buffer.from("moment")` is no match. TypeScript and JavaScript import forms only; whether the match is in a comment or a string is
 * decided afterwards by the matcher (`forbid.ts`), not here. The pattern is linear: the optional paren owns its
 * trailing whitespace, so no two adjacent `\s` runs can split a long whitespace run, and the comment is one lazy,
 * bounded run.
 */
export function importsRegex(imports: readonly string[]): string {
  return `(?<![\\w$]|(?<!\\.\\.)\\.)(?:from|import|require)\\s*(?:\\(\\s*(?:\\/\\*[^\\n]{0,200}?\\*\\/\\s*)?)?(["'\`])(?:${imports.map(escapeSpecifier).join("|")})(?:/[^"'\`\\n]*)?\\1`;
}

/** The regex and flags of a `regex` or `imports` rule. A `pattern` rule has none: handle it before calling this. */
export function forbidPattern(rule: { regex?: string; flags?: string; imports?: readonly string[] }): {
  regex: string;
  flags: string | undefined;
} {
  if (rule.imports !== undefined) return { regex: importsRegex(rule.imports), flags: undefined };
  return { regex: rule.regex ?? "", flags: rule.flags };
}

/** The languages a syntax pattern can be written for; `ts` also covers JavaScript files. */
export const PATTERN_LANGS = ["ts", "tsx", "go", "java", "python", "csharp", "rust"] as const;
export type PatternLang = (typeof PATTERN_LANGS)[number];
/** The longest a pattern's `rule` may be as JSON, and how many objects may nest in it (the rule itself is one). */
export const PATTERN_RULE_MAX_CHARS = 4000;
export const PATTERN_RULE_MAX_DEPTH = 10;

/** How many objects nest in `value` (an array adds a level only inside an array); stops one past the limit. */
function objectDepth(value: unknown, level = 0): number {
  if (typeof value !== "object" || value === null || level > PATTERN_RULE_MAX_DEPTH) return level;
  const here = Array.isArray(value) && !value.some(Array.isArray) ? level : level + 1;
  let deepest = here;
  for (const child of Object.values(value)) deepest = Math.max(deepest, objectDepth(child, here));
  return deepest;
}

/** An ast-grep rule object, kept as written (no key is reordered), checked with the recipe engine's schema. */
const PatternRuleField = z.custom<Record<string, unknown>>().superRefine((value, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: "custom", message });
  if (objectDepth(value) > PATTERN_RULE_MAX_DEPTH)
    return bad(`nests more than ${PATTERN_RULE_MAX_DEPTH} levels`);
  const parsed = astRule.safeParse(value);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return bad(`not an ast-grep rule (${i ? `${i.path.join(".") || "rule"}: ${i.message}` : "invalid"})`);
  }
  if (JSON.stringify(value).length > PATTERN_RULE_MAX_CHARS)
    return bad(`is longer than ${PATTERN_RULE_MAX_CHARS} characters`);
});

const ExamplesField = z.array(z.string().min(1).max(500)).min(1).max(3);

export const ForbidPatternSchema = z
  .object({
    lang: z.enum(PATTERN_LANGS),
    rule: PatternRuleField,
    examples: z.object({ bad: ExamplesField, good: ExamplesField }).strict(),
  })
  .strict();

/** A deterministic text pattern that sends the agent back at turn end when an edit adds a match. */
export const ForbidRuleSchema = z
  .object({
    id: RuleIdSchema,
    files: FilesSchema,
    /** A regex, `imports` or `pattern`: exactly one of the three. */
    regex: z.string().min(1).max(500).optional(),
    /** Version 2 only: module specifiers; `moment` matches that package and its subpaths. */
    imports: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
    /** Version 2 only: an ast-grep rule for one language, which matches code and not comments or strings. */
    pattern: ForbidPatternSchema.optional(),
    flags: z
      .string()
      .regex(/^[imsu]*$/)
      .optional(),
    message: z.string().min(1).max(200),
    /** Version 2 only: what to use instead, in plain words. */
    use: z.string().min(1).max(200).optional(),
    source: SourceTextSchema.optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if ([r.regex, r.imports, r.pattern].filter((x) => x !== undefined).length !== 1)
      ctx.addIssue({
        code: "custom",
        path: ["regex"],
        message: "give exactly one of regex, imports or pattern",
      });
    if (r.regex === undefined && r.flags !== undefined)
      ctx.addIssue({ code: "custom", path: ["flags"], message: "flags go with regex only" });
    if (r.regex !== undefined && !compiles(r.regex, r.flags))
      ctx.addIssue({ code: "custom", path: ["regex"], message: "does not compile" });
  });

/** Path-scoped prose that a reviewer reads; no deterministic check runs it. */
export const JudgmentRuleSchema = z
  .object({
    id: RuleIdSchema,
    files: FilesSchema,
    text: z.string().min(1).max(2000),
    source: SourceTextSchema.optional(),
  })
  .strict();

/** The linters `codeplumb rules lint` can run. */
export const LINT_TOOLS = [
  "eslint",
  "biome",
  "oxlint",
  "ruff",
  "golangci-lint",
  "clippy",
  "clj-kondo",
] as const;
export type LintTool = (typeof LINT_TOOLS)[number];

/** A repo-relative path with no `..` segment. */
const ExamplePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((p) => !/^(?:\/|\\|[A-Za-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|\0/.test(p), "must be repo-relative");
const ExampleCodeSchema = z.string().min(1).max(2000);

/** A rule of an installed linter that enforces an instruction; only `codeplumb rules lint` runs it. */
export const LintRuleSchema = z
  .object({
    id: RuleIdSchema,
    tool: z.enum(LINT_TOOLS),
    /** The linter's own rule name. */
    rule: z.string().regex(/^[A-Za-z0-9@/_.:-]{1,120}$/),
    files: FilesSchema,
    message: z.string().min(1).max(200),
    source: SourceTextSchema.optional(),
    examples: z
      .object({ path: ExamplePathSchema, bad: ExampleCodeSchema, good: ExampleCodeSchema })
      .strict()
      .optional(),
  })
  .strict();

const LintField = z.array(LintRuleSchema).max(200).optional();
const ForbidField = z.array(ForbidRuleSchema).max(200).default([]);
const JudgmentField = z.array(JudgmentRuleSchema).max(200).default([]);

function uniqueRuleIds(
  r: { forbid: { id: string }[]; judgment: { id: string }[]; lint?: { id: string }[] | undefined },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  const lists = [
    ["forbid", r.forbid],
    ["judgment", r.judgment],
    ["lint", r.lint ?? []],
  ] as const;
  for (const [key, list] of lists)
    list.forEach((x, i) => {
      if (seen.has(x.id))
        ctx.addIssue({ code: "custom", path: [key, i, "id"], message: "duplicate rule id" });
      seen.add(x.id);
    });
}

const GroupsField = z.array(RuleGroupSchema).max(200).default([]);

export const RulesV1Schema = z
  .object({
    version: z.literal(1),
    groups: GroupsField,
    forbid: ForbidField,
    judgment: JudgmentField,
    lint: LintField,
    checks: V1_CHECKS.default({ cycles: "warn", duplicates: "warn", suppressions: "warn", forbid: "warn" }),
  })
  .strict()
  .superRefine((r, ctx) => {
    uniqueRuleIds(r, ctx);
    if ((r.lint?.length ?? 0) > 0)
      ctx.addIssue({ code: "custom", path: ["lint"], message: "needs version 2" });
    r.groups.forEach((g, i) => {
      if (g.mode !== undefined) {
        ctx.addIssue({ code: "custom", path: ["groups", i, "mode"], message: "needs version 2" });
      }
    });
    r.forbid.forEach((f, i) => {
      for (const key of ["use", "imports", "pattern"] as const)
        if (f[key] !== undefined)
          ctx.addIssue({ code: "custom", path: ["forbid", i, key], message: "needs version 2" });
    });
  })
  .transform((r) => ({ ...r, checks: { ...r.checks, crossings: "warn" as CheckMode } }));

export const RulesV2Schema = z
  .object({
    version: z.literal(2),
    groups: GroupsField,
    forbid: ForbidField,
    judgment: JudgmentField,
    lint: LintField,
    /** The size check's limits (needs `checks.size: warn` to do anything). */
    size: SizeLimitsSchema.optional(),
    checks: RuleChecksSchema.default({
      cycles: "warn",
      duplicates: "warn",
      suppressions: "warn",
      crossings: "warn",
      forbid: "warn",
    }),
  })
  .strict()
  .superRefine(uniqueRuleIds);

export const RulesSchema = z.discriminatedUnion("version", [RulesV1Schema, RulesV2Schema]);

export type RuleGroup = z.output<typeof RuleGroupSchema>;
export type RuleChecks = z.output<typeof RuleChecksSchema>;
export type ForbidRule = z.output<typeof ForbidRuleSchema>;
export type JudgmentRule = z.output<typeof JudgmentRuleSchema>;
export type LintRule = z.output<typeof LintRuleSchema>;
export interface Rules {
  version: 1 | 2;
  groups: RuleGroup[];
  forbid: ForbidRule[];
  judgment: JudgmentRule[];
  /** Version 2 only: rules of installed linters. */
  lint?: LintRule[] | undefined;
  /** Version 2 only: limits of the size check. */
  size?: SizeLimits;
  checks: RuleChecks;
}

export function emptyRules(): Rules {
  return {
    version: 1,
    groups: [],
    forbid: [],
    judgment: [],
    checks: { cycles: "warn", duplicates: "warn", suppressions: "warn", crossings: "warn", forbid: "warn" },
  };
}

/** True when the rules hold a value only a version 2 file can carry. */
export function needsV2(rules: Rules): boolean {
  return (
    CHECK_NAMES.some((c) => rules.checks[c] === "block") ||
    rules.checks.crossings !== "warn" ||
    rules.checks.size === "warn" ||
    rules.checks.lint === "off" ||
    rules.size !== undefined ||
    (rules.lint?.length ?? 0) > 0 ||
    rules.groups.some((g) => g.mode !== undefined) ||
    rules.forbid.some((f) => f.use !== undefined || f.imports !== undefined || f.pattern !== undefined)
  );
}

/** Validates rules already in memory (a version 1 value carries `crossings: "warn"`, which a file may not). */
export function normalizeRules(rules: Rules): Rules {
  if (rules.version === 2) return RulesV2Schema.parse(rules);
  const { crossings: _crossings, ...checks } = rules.checks;
  return RulesV1Schema.parse({ ...rules, checks });
}
