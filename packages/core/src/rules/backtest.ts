import { spawnSync } from "node:child_process";
import { loadConfig } from "../config/index.js";
import { isIndexable, isSensitive } from "../discover/index.js";
import { resolvePaths } from "../paths/index.js";
import { readBlobs } from "../suppress/base.js";
import { addedMatches, ForbidRunner, ruleAppliesTo } from "./forbid.js";
import type { ForbidRule } from "./schema.js";

export const BACKTEST_DEFAULT_COMMITS = 50;
export const BACKTEST_MAX_COMMITS = 1000;
/** Files over this size are skipped. */
export const BACKTEST_MAX_FILE_BYTES = 1024 * 1024;
/** All regex runs of a backtest together, before the per-commit share is added. */
export const BACKTEST_RUN_BUDGET_MS = 5000;
/** Regex time added for each commit looked at, so a 1,000-commit run is not cut off by the budget of a 50-commit one (#391). */
export const BACKTEST_RUN_BUDGET_PER_COMMIT_MS = 50;
/** The most regex time one backtest may use. */
export const BACKTEST_RUN_BUDGET_MAX_MS = 60_000;
const BACKTEST_JOB_BUDGET_MS = 2000;
const BACKTEST_STARTUP_MS = 10_000;

/** Regex time for a backtest over `commits` commits: 5 s plus 50 ms a commit, at most 60 s. */
export function backtestRunBudgetMs(commits: number): number {
  return Math.min(
    BACKTEST_RUN_BUDGET_MAX_MS,
    BACKTEST_RUN_BUDGET_MS + BACKTEST_RUN_BUDGET_PER_COMMIT_MS * commits,
  );
}
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export interface BacktestHit {
  sha: string;
  path: string;
  line: number;
}

export interface BacktestResult {
  rule: string;
  /** Commits looked at. */
  commits: number;
  hits: BacktestHit[];
  commitsWithHits: number;
  /** Set when the rule's regex or pattern timed out or could not run, and the rest of the run skipped it. */
  skipped?: "timeout" | "invalid" | "unavailable";
  /**
   * Set when the rule's `files` globs matched files that commits in the window changed but that a forbid rule never
   * covers (not indexable source files): how many distinct paths. The rule would not fire on them at turn end either (#392).
   */
  notScanned?: number;
}

function git(root: string, args: string[]): string | undefined {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout : undefined;
}

/** The newest `n` first-parent commits of HEAD, with the first parent of each (undefined for a root commit). */
function firstParentCommits(root: string, n: number): { sha: string; parent?: string }[] {
  const out = git(root, ["rev-list", "--first-parent", "--parents", "-n", String(n), "HEAD"]);
  if (out === undefined) return [];
  return out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [sha = "", parent] = l.split(" ");
      return parent === undefined ? { sha } : { sha, parent };
    });
}

function changedFiles(root: string, c: { sha: string; parent?: string }): string[] {
  const args =
    c.parent === undefined
      ? ["diff-tree", "-r", "-z", "--name-only", "--diff-filter=ACMR", "--root", c.sha]
      : ["diff-tree", "-r", "-z", "--name-only", "--diff-filter=ACMR", c.parent, c.sha];
  const out = git(root, args);
  return out === undefined ? [] : out.split("\0").filter((p) => p !== "");
}

/**
 * Runs forbid rules over the last `commits` first-parent commits: for each, the indexable files it changed, the text
 * at the commit against the text at its parent (the root commit against nothing). Sensitive files and files over 1 MiB
 * are skipped. Several rules share one pass and one `RegexRunner` (`backtestRunBudgetMs`: 5 s of regex time plus 50 ms a commit, at most 60 s). Never throws.
 */
export function backtestForbid(
  root: string,
  rules: readonly ForbidRule[],
  commits: number = BACKTEST_DEFAULT_COMMITS,
  onLog?: (message: string) => void,
): BacktestResult[] {
  const n = Math.max(1, Math.min(BACKTEST_MAX_COMMITS, Math.floor(commits)));
  const results = rules.map((r): BacktestResult & { shas: Set<string>; notCovered: Set<string> } => ({
    rule: r.id,
    commits: 0,
    hits: [],
    commitsWithHits: 0,
    shas: new Set<string>(),
    notCovered: new Set<string>(),
  }));
  const runner = new ForbidRunner(onLog, BACKTEST_JOB_BUDGET_MS, backtestRunBudgetMs(n), BACKTEST_STARTUP_MS);
  try {
    const config = loadConfig(resolvePaths(root));
    const list = firstParentCommits(root, n);
    for (const c of list) {
      const changed = changedFiles(root, c).filter((p) => !isSensitive(p));
      for (const p of changed) {
        if (isIndexable(p, config)) continue;
        results.forEach((res, i) => {
          const rule = rules[i];
          if (rule !== undefined && ruleAppliesTo(rule, p)) res.notCovered.add(p);
        });
      }
      const files = changed.filter((p) => isIndexable(p, config));
      const wanted = files.filter((p) => rules.some((r) => ruleAppliesTo(r, p)));
      const specs = wanted.flatMap((p) => [
        `${c.sha}:${p}`,
        ...(c.parent === undefined ? [] : [`${c.parent}:${p}`]),
      ]);
      const blobs = readBlobs(root, specs);
      results.forEach((res) => {
        res.commits++;
      });
      for (const p of wanted) {
        const text = blobs.get(`${c.sha}:${p}`);
        if (text === undefined || Buffer.byteLength(text) > BACKTEST_MAX_FILE_BYTES) continue;
        const before = c.parent === undefined ? undefined : blobs.get(`${c.parent}:${p}`);
        if (before !== undefined && Buffer.byteLength(before) > BACKTEST_MAX_FILE_BYTES) continue;
        rules.forEach((rule, i) => {
          const res = results[i];
          if (res === undefined || !ruleAppliesTo(rule, p)) return;
          const lines = addedMatches(runner, rule, text, before, p);
          if (lines === undefined) {
            res.skipped ??= runner.dropReason(rule.id) ?? "timeout";
            return;
          }
          for (const line of lines) res.hits.push({ sha: c.sha, path: p, line });
          if (lines.length > 0) res.shas.add(c.sha);
        });
      }
    }
  } catch {
    // a backtest is advice: whatever was counted so far is returned
  } finally {
    runner.close();
  }
  return results.map(({ shas, notCovered, ...r }) => ({
    ...r,
    commitsWithHits: shas.size,
    ...(notCovered.size === 0 ? {} : { notScanned: notCovered.size }),
  }));
}
