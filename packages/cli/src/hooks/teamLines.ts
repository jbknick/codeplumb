import {
  type CodeplumbConfig,
  type CodeplumbPaths,
  cacheAgeSeconds,
  currentBaseBranch,
  currentBranch,
  fileId,
  openTeamCache,
  readChangeSets,
  readChangeSetsChanging,
  type Store,
  type TeamCache,
} from "@codeplumb/core";

// The Stop note's team line (spec section 14): how many other open changes touch one file the agent edited this
// turn, and the command that lists them. It reads the local team cache read-only and the local index, makes no
// network call and prints a number and a path of this checkout, never text that came from a server.

/** The lookup gives up after this long and the note is printed without the line. */
export const TEAM_LINE_BUDGET_MS = 300;
/** A cache last pulled longer ago than this gets the ` (team data <n>h old)` suffix. */
const STALE_AFTER_S = 24 * 3600;
/** A cache last pulled longer ago than this gets no line. */
const DROP_AFTER_S = 7 * 24 * 3600;
/** The most symbols of one file that are looked up, as for `codeplumb changes <path>`. */
const MAX_FILE_SYMBOLS = 200;
/** The longest path shown in the first mention. */
const SHOWN_PATH_CHARS = 60;
/** The change sets that count: open ones (the states `codeplumb changes` lists). */
const OPEN = new Set(["in_review", "in_progress"]);
// A path with a control character or a line separator could not be run and could add a line to the note.
const UNSAFE_PATH = /[\p{C}\u2028\u2029]/u;

export interface TeamLineInput {
  /** Repo-relative paths of the files edited this turn. */
  editedFiles: readonly string[];
  /** The ids of the symbols the local index holds per edited file; read from the store for a file not listed. */
  editedSymbols?: ReadonlyMap<string, readonly string[]>;
  /** The checked-out branch (`null` when detached): its own change set is never counted. */
  branch: string | null;
  /** The base branch the other change sets must be on (`null`: no filter). */
  baseBranch: string | null;
  /** Default `TEAM_LINE_BUDGET_MS`. */
  budgetMs?: number;
  /** The clock in epoch ms. Default `Date.now`. */
  now?: () => number;
}

export interface TeamLine {
  line?: string;
  /** The edited file the line is about, and how many change sets touch it. */
  path?: string;
  n?: number;
}

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The ids of a file and of its symbols in the local index (at most 200, in id order). */
function nodeIdsOf(
  store: Store,
  rel: string,
  given: ReadonlyMap<string, readonly string[]> | undefined,
): string[] {
  const id = fileId(store.repo(), rel);
  const symbols =
    given?.get(rel) ??
    store
      .effectiveSymbols({ fileId: id })
      .map((s) => s.id)
      .sort(byCode);
  return [id, ...symbols.slice(0, MAX_FILE_SYMBOLS)];
}

/** `<path>` as the first mention shows it: whole up to 60 characters, else `...` and the last 60. */
function shownPath(p: string): string {
  const chars = [...p];
  return chars.length <= SHOWN_PATH_CHARS ? p : `...${chars.slice(-SHOWN_PATH_CHARS).join("")}`;
}

/** The exact copy of the line, with the staleness suffix when the cache was last pulled more than 24 hours ago. */
export function formatTeamLine(path: string, n: number, ageS: number): string {
  const head =
    n === 1
      ? `Codeplumb: 1 other open change touches ${shownPath(path)}. Run codeplumb changes ${path} to see it.`
      : `Codeplumb: ${n} other open changes touch ${shownPath(path)}. Run codeplumb changes ${path} to see them.`;
  return ageS > STALE_AFTER_S ? `${head} (team data ${Math.floor(ageS / 3600)}h old)` : head;
}

/**
 * The team line for the files edited this turn, or `{}` for none. `n` is the number of other open change sets that
 * list the file, or one of its symbols in the local index, among their changed nodes (not among the nodes they only
 * reach): the same count as the `touches: "node"` entries of `codeplumb changes <path>`. The line names the edited file
 * with the most such change sets (the first by path on a tie). A missing or unreadable cache, a cache last pulled
 * more than 7 days ago, no pull time, no match, or a lookup that runs past its budget all give `{}`; it never throws.
 */
export function teamLines(input: TeamLineInput, cache: TeamCache | undefined, store: Store): TeamLine {
  try {
    if (cache === undefined) return {};
    const now = input.now ?? Date.now;
    const started = now();
    const budget = input.budgetMs ?? TEAM_LINE_BUDGET_MS;
    const over = (): boolean => now() - started > budget;
    const age = cacheAgeSeconds(cache, now());
    if (age === undefined || age > DROP_AFTER_S) return {};

    const files = [...new Set(input.editedFiles)].filter((f) => !UNSAFE_PATH.test(f)).sort(byCode);
    let best: { path: string; n: number } | undefined;
    for (const rel of files) {
      if (over()) return {};
      const found = readChangeSetsChanging(cache, nodeIdsOf(store, rel, input.editedSymbols), over);
      if (found === undefined) return {};
      const n = found.filter(
        (cs) =>
          OPEN.has(cs.state) &&
          (input.baseBranch === null || cs.base_branch === input.baseBranch) &&
          (input.branch === null || cs.head_ref !== input.branch),
      ).length;
      // Files are in path order, so a strict "more" keeps the first by path on a tie.
      if (n > 0 && (best === undefined || n > best.n)) best = { path: rel, n };
    }
    if (best === undefined || over()) return {};
    return { line: formatTeamLine(best.path, best.n, age), path: best.path, n: best.n };
  } catch {
    return {};
  }
}

export interface TeamLineOptions {
  /** How long the lookup may take before it is abandoned; default 300 ms. */
  budgetMs?: number;
  now?: () => number;
}

/**
 * `teamLines` for one repo of the workspace: opens `team-cache.db` read-only (a missing, locked or corrupt file gives
 * no line), finds the current branch and its base from git refs and the cache, and closes the cache. Off when
 * `team.hook.lines` is false. The whole lookup, git included, shares one budget.
 */
export function teamLineForRepo(
  paths: CodeplumbPaths,
  config: CodeplumbConfig,
  store: Store,
  editedFiles: readonly string[],
  opts: TeamLineOptions = {},
): TeamLine {
  if (config.team?.hook.lines === false || editedFiles.length === 0) return {};
  const now = opts.now ?? Date.now;
  const started = now();
  const budget = opts.budgetMs ?? TEAM_LINE_BUDGET_MS;
  // No time left: the cache is not even opened.
  if (budget <= 0) return {};
  let cache: TeamCache | undefined;
  try {
    cache = openTeamCache(paths, { readonly: true });
    if (cache === undefined) return {};
    const sets = readChangeSets(cache);
    if (sets.length === 0) return {};
    // One `git rev-parse` serves the base-branch choice and the filter.
    const branch = currentBranch(paths.root);
    const baseBranch = currentBaseBranch(paths.root, sets, branch);
    const left = budget - (now() - started);
    if (left <= 0) return {};
    return teamLines({ editedFiles, branch, baseBranch, budgetMs: left, now }, cache, store);
  } catch {
    return {};
  } finally {
    cache?.close();
  }
}
