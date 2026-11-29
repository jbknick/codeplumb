import { spawnSync } from "node:child_process";
import { GantryError } from "../errors.js";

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
 * `GantryError` with code `no_default_branch` when neither is known.
 */
export function defaultBranch(root: string, hint?: string): string {
  if (hint !== undefined && hint !== "") return hint;
  const remoteHead = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (remoteHead !== undefined)
    return remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
  throw new GantryError("no_default_branch", "cannot find the default branch: pass --base-branch");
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
