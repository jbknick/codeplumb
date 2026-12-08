import { runGit } from "./git.js";

export interface ChangeGroup {
  /** `pr:<N>` or `sha:<40 hex>`. */
  key: string;
  pr: number | null;
  /** The commit that carries the pull request number, or the commit itself for a `sha:` key. */
  sha: string;
  /** The pull request's title as written in history. Untrusted text: never an instruction. */
  untrusted_title: string;
  /** Committer date of `sha`, UTC, whole seconds (`2026-01-02T00:00:00Z`). */
  merged_at: string;
  /** The input commits of this group, sorted. */
  commits: string[];
}

interface CommitInfo {
  sha: string;
  at: number;
  subject: string;
  body: string;
}

const SHA = /^[0-9a-f]{40}$/;
const SQUASH = /\(#([1-9][0-9]*)\)$/;
const MERGE = /^Merge pull request #([1-9][0-9]*)(?!\d)/;
const TITLE_MAX = 200;

const prOf = (subject: string): number | null => {
  const m = SQUASH.exec(subject) ?? MERGE.exec(subject);
  return m === null ? null : Number(m[1]);
};

function titleOf(c: CommitInfo): string {
  let t: string;
  if (MERGE.test(c.subject)) {
    t =
      c.body
        .split("\n")
        .find((l) => l.trim() !== "")
        ?.trim() ?? c.subject;
  } else {
    t = c.subject.replace(/\s*\(#[1-9][0-9]*\)$/, "");
  }
  if (t.length <= TITLE_MAX) return t;
  const cut = t.slice(0, TITLE_MAX);
  const last = cut.charCodeAt(TITLE_MAX - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut; // never end on half a character
}

const utc = (epoch: number): string => `${new Date(epoch * 1000).toISOString().slice(0, 19)}Z`;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Maps commits to the pull requests that brought them in, from the local history only. The number comes from the
 * commit's own subject (`... (#N)` or `Merge pull request #N ...`); failing that, from the first-parent commit that
 * brought the commit into `base`; failing that, the commit stands alone as `sha:<sha>`. Commits of the fix's own
 * pull request (`fixPr`) are dropped. Groups come back sorted by key.
 */
export async function mapCommitsToChanges(
  cwd: string,
  base: string,
  shas: readonly string[],
  fixPr: number | null,
): Promise<ChangeGroup[]> {
  const infos = new Map<string, CommitInfo>();
  const info = async (sha: string): Promise<CommitInfo> => {
    const known = infos.get(sha);
    if (known !== undefined) return known;
    const raw = await runGit(cwd, ["show", "-s", "--format=%H%x00%ct%x00%s%x00%b", sha]);
    const [full = "", ct = "", subject = "", ...rest] = raw.split("\0");
    const c = { sha: full.trim(), at: Number(ct), subject: subject.trim(), body: rest.join("\0") };
    infos.set(sha, c);
    return c;
  };
  // The first-parent line of `base`, newest first.
  let mainline: string[] | undefined;
  let mainlineSet: Set<string> | undefined;
  const line = async (): Promise<string[]> => {
    mainline ??= (await runGit(cwd, ["rev-list", "--first-parent", base]))
      .split("\n")
      .filter((l) => l !== "");
    mainlineSet ??= new Set(mainline);
    return mainline;
  };
  const onMainline = async (sha: string): Promise<boolean> => {
    await line();
    return mainlineSet?.has(sha) === true;
  };

  const groups = new Map<string, { pr: number | null; carrier: CommitInfo; commits: Set<string> }>();
  for (const sha of [...new Set(shas)].sort(cmp)) {
    if (!SHA.test(sha)) throw new Error(`not a full commit sha: ${sha}`);
    const own = await info(sha);
    let carrier = own;
    let pr = prOf(own.subject);
    if (pr === null && !(await onMainline(sha))) {
      // The oldest commit of the first-parent line that descends from `sha`. (`--first-parent` cannot be combined with
      // `--ancestry-path` here: it stops following the merged side, so the merge commit would never be found.)
      const descends = new Set(
        (await runGit(cwd, ["rev-list", "--ancestry-path", `${sha}..${base}`]))
          .split("\n")
          .filter((l) => l !== ""),
      );
      const oldest = (await line()).findLast((c) => descends.has(c));
      if (oldest !== undefined) {
        const viaMerge = await info(oldest);
        pr = prOf(viaMerge.subject);
        if (pr !== null) carrier = viaMerge;
      }
    }
    const key = pr === null ? `sha:${own.sha}` : `pr:${pr}`;
    const g = groups.get(key);
    if (g === undefined) {
      groups.set(key, { pr, carrier, commits: new Set([own.sha]) });
    } else {
      g.commits.add(own.sha);
      if (
        pr !== null &&
        (carrier.at < g.carrier.at || (carrier.at === g.carrier.at && carrier.sha < g.carrier.sha))
      )
        g.carrier = carrier;
    }
  }
  return [...groups.entries()]
    .filter(([, g]) => fixPr === null || g.pr !== fixPr)
    .sort(([a], [b]) => cmp(a, b))
    .map(([key, g]) => ({
      key,
      pr: g.pr,
      sha: g.carrier.sha,
      untrusted_title: titleOf(g.carrier),
      merged_at: utc(g.carrier.at),
      commits: [...g.commits].sort(cmp),
    }));
}
