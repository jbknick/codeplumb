import { spawnSync } from "node:child_process";
import type { ChangeSet } from "@codeplumb/protocol";
import { CodePlumbError } from "../errors.js";

// What a branch change set needs from git: the repo's default branch, the commit a branch left it at, the branch's
// tip and when its work began. Everything here reads refs and commit times; no file text is read.

/** The trimmed stdout of a git command, or undefined when it fails or prints nothing. */
function git(root: string, args: string[]): string | undefined {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const text = r.status === 0 ? r.stdout.trim() : "";
  return text === "" ? undefined : text;
}

const commitOf = (root: string, ref: string): string | undefined =>
  git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);

/**
 * The repo's default branch: `hint` when given, else the short name of `refs/remotes/origin/HEAD`. Throws a
 * `CodePlumbError` with code `no_default_branch` when neither is known.
 */
export function defaultBranch(root: string, hint?: string): string {
  if (hint !== undefined && hint !== "") return hint;
  const remoteHead = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (remoteHead !== undefined)
    return remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
  throw new CodePlumbError("no_default_branch", "cannot find the default branch: pass --base-branch");
}

/** Note attached when defaulting a review/impact range to `<default-branch>...HEAD` on a dirty working tree. */
export const UNCOMMITTED_EDITS_NOTE = "Working tree has uncommitted edits outside HEAD.";

/**
 * Resolves the default branch for local reviews: `origin/HEAD` via `defaultBranch`, falling back to `main`, then
 * `master`. Throws `CodePlumbError("no_default_branch")` when none exists.
 */
export function resolveDefaultBranch(root: string): string {
  try {
    return defaultBranch(root);
  } catch {
    if (branchTip(root, "main") !== undefined) return "main";
    if (branchTip(root, "master") !== undefined) return "master";
    throw new CodePlumbError(
      "no_default_branch",
      "cannot find the default branch (tried origin/HEAD, main, master): pass <base>...<head>",
    );
  }
}

/** True when the working tree has staged, unstaged, or untracked edits outside `HEAD`. Fails open to `false`. */
export function hasUncommittedEdits(root: string): boolean {
  const r = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 && r.stdout.trim().length > 0;
}

/**
 * The commit where `head` left `base`: `git merge-base origin/<base> <head>`, or against `<base>` itself when the
 * checkout has no `origin/<base>`. `null` when git finds none, as in a shallow clone that is missing history.
 */
export function mergeBase(root: string, base: string, head: string): string | null {
  const remote = `refs/remotes/origin/${base}`;
  const target = commitOf(root, remote) === undefined ? base : remote;
  return git(root, ["merge-base", "--end-of-options", target, head]) ?? null;
}

/** The commit a branch points at: the local branch, else `origin/<name>`; undefined when neither exists. */
export function branchTip(root: string, name: string): string | undefined {
  return commitOf(root, `refs/heads/${name}`) ?? commitOf(root, `refs/remotes/origin/${name}`);
}

/**
 * When the branch's work began, as an ISO 8601 UTC string: the committer time of the first commit after
 * `mergeBaseSha`, or the tip's committer time when there is none.
 */
export function branchStartedAt(root: string, mergeBaseSha: string, tip: string): string {
  const first = git(root, [
    "log",
    "--reverse",
    "--topo-order",
    "--format=%ct",
    `${mergeBaseSha}..${tip}`,
  ])?.split("\n")[0];
  const seconds = first ?? git(root, ["log", "-1", "--format=%ct", tip]);
  if (seconds === undefined || !/^\d+$/.test(seconds))
    throw new Error(`cannot read the commit time of ${tip}`);
  return new Date(Number(seconds) * 1000).toISOString();
}

/** The checked-out branch's short name (`git rev-parse --abbrev-ref HEAD`), or `null` when HEAD is detached or git fails. */
export function currentBranch(root: string): string | null {
  const name = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return name === undefined || name === "HEAD" ? null : name;
}

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The base branch of the current branch: the `base_branch` of the change set in `sets` whose `head_ref` is the current
 * branch; else the repo's default branch; else `null`, which means "do not filter by base branch". The choice does
 * not depend on the order of `sets`: a pull request wins over the other sources, then the lowest id (then the lowest
 * base branch name, for sets without an id). `branch` is the checked-out branch when the caller has it already.
 */
export function currentBaseBranch(
  root: string,
  sets: (Pick<ChangeSet, "head_ref" | "base_branch" | "source"> & { id?: string })[],
  branch: string | null = currentBranch(root),
): string | null {
  if (branch !== null) {
    const rank = (cs: { source: string }): number => (cs.source === "pr" ? 0 : 1);
    // A pull request and a branch of the same head are one change; the pull request's base is the one that counts.
    const chosen = sets
      .filter((cs) => cs.head_ref === branch)
      .sort(
        (x, y) => rank(x) - rank(y) || byCode(x.id ?? "", y.id ?? "") || byCode(x.base_branch, y.base_branch),
      )[0];
    if (chosen !== undefined) return chosen.base_branch;
  }
  try {
    return defaultBranch(root);
  } catch {
    return null;
  }
}
