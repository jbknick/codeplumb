/**
 * The lint proposals of the rules audit (spec section 15). Everything that starts a linter is here, and it goes through
 * `verifyLintRule` and `runLint` of core, which start nothing without the user's stored yes on this machine.
 */
import {
  type CodePlumbPaths,
  cleanUntrustedText,
  type LintRule,
  type LintVerification,
  listTrackedFiles,
  plainText,
  planLint,
  ruleAppliesTo,
  runLint,
  verifyLintRule,
} from "@codeplumb/core";

const SAMPLE_HITS = 5;
/** Files handed to one run, so a large repository does not pass the argument limit of the system. */
const FILES_PER_RUN = 1000;
/** Problems listed for one rule. */
const PROBLEMS = 2;
/** What one call of the submit tool gives the linters in all. */
export const LINT_CALL_LIMIT_MS = 120_000;

export const NO_CONSENT =
  "the user has not allowed linters in this repository on this machine, so nothing was run. They run `codeplumb rules lint --allow` in a terminal there; only a yes they type themselves counts";

export const clean = (text: string, max = 200): string =>
  cleanUntrustedText(plainText(text), max).replace(/\s+/g, " ");

export interface LintSample {
  /** `path:line`. */
  at: string;
  untrusted_linter_message: string;
}

export interface LintAssessment {
  verify: LintVerification["status"] | "not_run";
  reason?: string;
  /** With `not_enabled`: the config file that has to change. */
  config?: string;
  untrusted_linter_output?: string;
  /** Findings of the rule in the tracked files. Set only by a run that checked every file it should have. */
  hits_now?: number;
  samples?: LintSample[];
  /** Why `hits_now` is missing. */
  hits_unavailable?: string;
  warning?: string;
}

const unsupportedWarning = (tool: string): string =>
  `unsupported: the examples were not checked, and a clean run does not prove that ${tool} has this rule on. Tell the user this before you apply`;

interface Hits {
  clean: boolean;
  total: number;
  samples: LintSample[];
  why?: string;
}

/** The findings each rule has in the tracked files today. All rules are of one tool, which starts once per group. */
async function hitsOf(
  root: string,
  rules: readonly LintRule[],
  env: NodeJS.ProcessEnv,
  deadline: number,
): Promise<Map<string, Hits>> {
  const files = listTrackedFiles(root);
  const targeted = new Set<string>();
  const notLinted = new Set<string>();
  const problems: string[] = [];
  const found = new Map<string, LintSample[]>(rules.map((r) => [r.id, []]));
  let consent = true;
  const covered = files.filter((f) => rules.some((r) => ruleAppliesTo(r, f)));
  for (let at = 0; at < covered.length; at += FILES_PER_RUN) {
    const part = covered.slice(at, at + FILES_PER_RUN);
    const plan = planLint(root, rules, part, { env });
    for (const f of [...plan.jobs.flatMap((j) => j.files), ...plan.dropped]) targeted.add(f);
    const run = await runLint(root, rules, part, { env, deadline });
    if (run.status === "no_consent") {
      consent = false;
      break;
    }
    for (const f of run.notLinted) notLinted.add(f);
    for (const p of run.problems) problems.push(`${p.tool}: ${p.message}`);
    for (const f of run.findings)
      found.get(f.id)?.push({
        at: `${clean(f.path, 100)}:${f.line}`,
        untrusted_linter_message: clean(f.untrusted_linter_message, 100),
      });
  }
  return new Map(
    rules.map((rule) => {
      const mine = [...targeted].filter((f) => ruleAppliesTo(rule, f));
      const left = mine.filter((f) => notLinted.has(f)).length;
      let why: string | undefined;
      if (!consent) why = NO_CONSENT;
      else if (problems.length > 0) why = clean(problems.slice(0, PROBLEMS).join("; "), 300);
      else if (mine.length === 0) why = "no tracked file that the rule covers is one the linter checks";
      else if (left > 0) why = `${left} of ${mine.length} covered files were not linted`;
      const all = found.get(rule.id) ?? [];
      return [
        rule.id,
        {
          clean: why === undefined,
          total: all.length,
          samples: all.slice(0, SAMPLE_HITS),
          ...(why === undefined ? {} : { why }),
        },
      ];
    }),
  );
}

/**
 * Verifies each rule and, for those that verify or cannot be verified, counts its findings (`allHits` false: only
 * where the answer decides whether the rule is written). Without `runLinters` nothing is started.
 */
export async function assessLintRules(
  paths: CodePlumbPaths,
  env: NodeJS.ProcessEnv,
  rules: readonly LintRule[],
  runLinters: boolean,
  allHits: boolean,
  limitMs: number = LINT_CALL_LIMIT_MS,
): Promise<Map<string, LintAssessment>> {
  const out = new Map<string, LintAssessment>();
  if (!runLinters) {
    for (const rule of rules) out.set(rule.id, { verify: "not_run" });
    return out;
  }
  const deadline = Date.now() + limitMs;
  const counted: LintRule[] = [];
  for (const rule of rules) {
    const v = await verifyLintRule(paths.root, rule, { env, deadline });
    const a: LintAssessment = { verify: v.status };
    if (v.status === "no_consent") a.reason = NO_CONSENT;
    else if ("reason" in v) a.reason = clean(v.reason);
    if (v.status === "not_enabled" && v.config !== undefined) a.config = clean(v.config);
    if ("untrusted_linter_output" in v && v.untrusted_linter_output !== undefined)
      a.untrusted_linter_output = clean(v.untrusted_linter_output, 200);
    if (v.status === "unsupported") a.warning = unsupportedWarning(rule.tool);
    out.set(rule.id, a);
    if (v.status === "unsupported" || (allHits && v.status === "verified")) counted.push(rule);
  }
  for (const tool of new Set(counted.map((r) => r.tool))) {
    const hits = await hitsOf(
      paths.root,
      counted.filter((r) => r.tool === tool),
      env,
      deadline,
    );
    for (const [id, h] of hits) {
      const a = out.get(id);
      if (a === undefined) continue;
      if (h.clean) {
        a.hits_now = h.total;
        a.samples = h.samples;
      } else if (h.why !== undefined) a.hits_unavailable = h.why;
    }
  }
  return out;
}

/** Why `apply` does not write a rule, or undefined when it does. */
export function refusal(a: LintAssessment): string | undefined {
  if (a.verify === "verified") return undefined;
  if (a.verify === "unsupported")
    return a.hits_now === undefined
      ? `lint verify unsupported, and no clean run: ${a.hits_unavailable ?? "nothing was linted"}`
      : undefined;
  if (a.verify === "not_run") return "a lint rule is written only after a check: call with run_linters: true";
  if (a.verify === "not_enabled")
    return `lint verify not_enabled: ${a.reason ?? "the rule is off"}. Turn it on in ${a.config ?? "a config file of the linter (there is none)"}`;
  return `lint verify ${a.verify}: ${a.reason ?? "the rule could not be checked"}`;
}
