/**
 * The lint request at Stop (spec section 14, "Lint at Stop"). A hook starts no linter: it asks the agent to run
 * `codeplumb rules lint` when a settled file has lint rules and no receipt for its content.
 */
import {
  type CodePlumbPaths,
  lintContentHash,
  linterInventory,
  lintResults,
  lintStateHash,
  loadRules,
  planLint,
  ruleAppliesTo,
} from "@codeplumb/core";

export const LINT_REQUEST =
  "CodePlumb: run `codeplumb rules lint --changed` and fix what it reports before finishing.";

/** At least this much of the Stop budget must be left to look (it reads git and the linter configs). */
export const LINT_MIN_LEFT_MS = 200;

export interface LintRequestOptions {
  /** Where the linters are looked for; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  /** Epoch ms of the hook's deadline. */
  deadline?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * True when one of `files` (repo-relative) is covered by a lint rule of an installed linter that lints it, and no
 * receipt says `clean` or `unavailable` for its content. Never throws: an error asks for nothing.
 */
export function lintWanted(
  paths: CodePlumbPaths,
  files: readonly string[],
  o: LintRequestOptions = {},
): boolean {
  try {
    const { rules } = loadRules(paths.root);
    const lint = rules.lint ?? [];
    if (rules.checks.lint === "off") return false;
    const covered = files.filter((f) => lint.some((r) => ruleAppliesTo(r, f)));
    if (covered.length === 0) return false;
    if (o.deadline !== undefined && o.deadline - (o.now ?? Date.now)() < LINT_MIN_LEFT_MS) {
      o.log?.("lint request skipped: out of time");
      return false;
    }
    const env = o.env ?? process.env;
    const inventory = linterInventory(paths.root, { env, languages: false });
    const plan = planLint(paths.root, lint, covered, { env, inventory });
    const targets = [...new Set(plan.jobs.flatMap((j) => j.files))];
    if (targets.length === 0) return false;
    const result = lintResults(paths.dataDir, paths.repo, lintStateHash(paths.root, lint, inventory));
    return targets.some((f) => {
      const content = lintContentHash(paths.root, f);
      const known = content === undefined ? undefined : result(f, content);
      return content !== undefined && known !== "clean" && known !== "unavailable";
    });
  } catch (err) {
    o.log?.(`lint request failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
