/**
 * The lint request at Stop (spec section 14, "Lint at Stop"). A hook starts no linter: it asks the agent to run
 * `codeplumb rules lint --files` on the settled files that have lint rules and no receipt for their content. It asks
 * only where the user has allowed linters: an agent is never sent to the consent question.
 */
import {
  type CodePlumbPaths,
  hasLintConsent,
  lintContentHash,
  linterInventory,
  lintResults,
  lintStateHash,
  loadRules,
  planLint,
  ruleAppliesTo,
} from "@codeplumb/core";

/** Files named in one request. */
export const LINT_REQUEST_FILES = 20;
/**
 * A file name is repository text. Only one of these characters goes into the request: no whitespace, quote,
 * backtick or control character, so a name can neither end its quotes nor read as a sentence of the request.
 */
const NAMEABLE = /^[\p{L}\p{M}\p{N}._/@+=,()[\]{}$-]{1,200}$/u;

/** The files of one repository that a lint run is wanted for. */
export interface LintAsk {
  /** The repository's directory, when the request has to name it (a workspace). */
  dir?: string;
  /** Repo-relative. */
  files: readonly string[];
}

const shellQuoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** The line of the Stop's re-prompt, or "" when no file can be named. */
export function lintRequest(asks: readonly LintAsk[], log?: (message: string) => void): string {
  const commands: string[] = [];
  let room = LINT_REQUEST_FILES;
  let more = 0;
  let unnamed = 0;
  let atRoot = false;
  for (const ask of asks) {
    const named = ask.files.filter((f) => NAMEABLE.test(f));
    // A directory with a backtick or a control character would break out of the command.
    const dirOk = ask.dir === undefined || !/[`\p{Cc}]/u.test(ask.dir);
    unnamed += ask.files.length - (dirOk ? named.length : 0);
    if (!dirOk) continue;
    const shown = named.slice(0, room);
    room -= shown.length;
    more += named.length - shown.length;
    if (shown.length === 0) continue;
    const command = `codeplumb rules lint --files ${shown.map((f) => `'./${f}'`).join(" ")}`;
    atRoot ||= ask.dir === undefined;
    commands.push(`\`${ask.dir === undefined ? "" : `cd ${shellQuoted(ask.dir)} && `}${command}\``);
  }
  if (unnamed > 0) log?.(`lint request: ${unnamed} file name(s) cannot be put into a command`);
  if (commands.length === 0) return "";
  const rest =
    more === 0
      ? ""
      : ` ${more} more file(s) are not named here: also run \`codeplumb rules lint --changed\`.`;
  return `CodePlumb: run ${commands.join(" and ")}${atRoot ? " at the repository root" : ""} and fix what it reports before finishing.${rest}`;
}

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
 * Those of `files` (repo-relative) that are covered by a lint rule of an installed linter that lints them, with no
 * receipt saying `clean` or `unavailable` for their content. None without the user's yes to linters here. Never
 * throws: an error asks for nothing.
 */
export function lintWanted(
  paths: CodePlumbPaths,
  files: readonly string[],
  o: LintRequestOptions = {},
): string[] {
  try {
    const { rules } = loadRules(paths.root);
    const lint = rules.lint ?? [];
    if (rules.checks.lint === "off") return [];
    const covered = files.filter((f) => lint.some((r) => ruleAppliesTo(r, f)));
    if (covered.length === 0) return [];
    if (o.deadline !== undefined && o.deadline - (o.now ?? Date.now)() < LINT_MIN_LEFT_MS) {
      o.log?.("lint request skipped: out of time");
      return [];
    }
    const env = o.env ?? process.env;
    if (!hasLintConsent(paths.root, env)) return [];
    const inventory = linterInventory(paths.root, { env, languages: false });
    const plan = planLint(paths.root, lint, covered, { env, inventory });
    const targets = [...new Set(plan.jobs.flatMap((j) => j.files))];
    if (targets.length === 0) return [];
    const result = lintResults(paths.dataDir, paths.repo, lintStateHash(paths.root, lint, inventory));
    return targets.filter((f) => {
      const content = lintContentHash(paths.root, f);
      const known = content === undefined ? undefined : result(f, content);
      return content !== undefined && known !== "clean" && known !== "unavailable";
    });
  } catch (err) {
    o.log?.(`lint request failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
