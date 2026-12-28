import { runGit } from "./git.js";
import { commitTitle } from "./prmap.js";

/** The merge commit of a pull request found in a clone's history. */
export interface PullRequestMerge {
  sha: string;
  /** The commit's title (`commitTitle`): the subject without ` (#n)`, or a merge's title. Untrusted text. */
  title: string;
  /** How many commits of the history carry the number (1 when it is unambiguous). */
  matches: number;
}

interface Found {
  sha: string;
  title: string;
}

async function search(cwd: string, n: number, firstParent: boolean): Promise<Found[]> {
  const out = await runGit(cwd, [
    "log",
    ...(firstParent ? ["--first-parent"] : []),
    "-E",
    `--grep=\\(#${n}\\)$`,
    `--grep=^Merge pull request #${n}( |$)`,
    "-n",
    "200",
    "--format=%H%x1f%s%x1f%b%x1e",
    "HEAD",
    "--",
  ]);
  const found: Found[] = [];
  for (const rec of out.split("\x1e")) {
    const [sha, subject, body] = rec.replace(/^\n/, "").split("\x1f");
    if (sha === undefined || subject === undefined || !/^[0-9a-f]{40}$/.test(sha)) continue;
    const suffix = ` (#${n})`;
    const squash = subject.endsWith(suffix);
    if (squash || subject.startsWith(`Merge pull request #${n} `) || subject === `Merge pull request #${n}`)
      // A merge subject that also ends `(#n)` is still titled as a merge: the subject names the branch owner.
      found.push({
        sha,
        title: commitTitle(squash ? subject.slice(0, -suffix.length) : subject, body ?? ""),
      });
  }
  return found;
}

/**
 * Finds the commit that merged pull request `n` in the history of `HEAD`: a subject that ends `(#n)` or starts
 * `Merge pull request #n`. When several commits carry the number (cherry-picks, backports) the newest one on the
 * first-parent line of `HEAD` is taken, else the newest anywhere in the history; `matches` says how many there were.
 * Reads git only, through the pinned `runGit`.
 */
export async function findPullRequestMerge(cwd: string, n: number): Promise<PullRequestMerge | undefined> {
  const all = await search(cwd, n, false);
  if (all.length === 0) return undefined;
  const line = await search(cwd, n, true);
  const pick = line[0] ?? (all[0] as Found);
  return { ...pick, matches: all.length };
}

/** True when the clone in `cwd` lacks the full history. A failed call counts as not shallow (later steps name the error). */
export async function isShallowClone(cwd: string): Promise<boolean> {
  try {
    return (await runGit(cwd, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
  } catch {
    return false;
  }
}
