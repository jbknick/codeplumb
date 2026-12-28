import { OriginError, resolveCommit, runGit } from "./git.js";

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
const INFO_CHUNK = 200;
const SQUASH = /\(#([1-9][0-9]*)\)$/;
const MERGE = /^Merge pull request #([1-9][0-9]*)(?!\d)/;
const TRAILER = /^[a-z][a-z0-9-]*-by:/i;
/** The `Revert "` and `Reapply "` that open a subject git wrote for a revert. */
const REVERTS = /^(?:(?:Revert|Reapply) ")*/;
const MERGE_FROM = /^(Merge pull request #[1-9][0-9]*) from \S+$/;
/** Bitbucket's merge subject: the name is the branch, with its owner or repository for a fork. */
const BITBUCKET = /^Merged in \S+ \(pull request (#[1-9][0-9]*)\)$/;
const BRANCH = /^Merge branch '([^']+)'(?: into ('[^']+'|\S+))?$/;
const TITLE_MAX = 200;

const prOf = (subject: string): number | null => {
  const m = SQUASH.exec(subject) ?? MERGE.exec(subject);
  return m === null ? null : Number(m[1]);
};

/**
 * A subject, or the title line of a merge, without the name it holds, for the forms whose shape is known. Any other
 * text is given back as written: a name is never guessed at.
 */
function nameless(line: string): string {
  const bitbucket = BITBUCKET.exec(line);
  if (bitbucket !== null) return `Merged pull request ${bitbucket[1]}`;
  const branch = BRANCH.exec(line);
  if (branch === null) return MERGE_FROM.exec(line)?.[1] ?? line;
  // A branch name with a `/` may start with its owner's login, so the whole name is left out.
  const [, from = "", into] = branch;
  const source = from.includes("/") ? "" : ` '${from}'`;
  const target = into === undefined || into.includes("/") ? "" : ` into ${into}`;
  return `Merge branch${source}${target}`;
}

/** `nameless` of the subject inside `Revert "..."` and `Reapply "..."`, however many of them wrap it. */
function namelessSubject(subject: string): string {
  const open = REVERTS.exec(subject)?.[0] ?? "";
  const close = '"'.repeat(open.split('"').length - 1);
  if (!subject.endsWith(close)) return subject;
  return `${open}${nameless(subject.slice(open.length, subject.length - close.length))}${close}`;
}

/**
 * The title a commit is shown by, from its subject (without ` (#<n>)`) and body. A merge of a pull request (GitHub's
 * `Merge pull request #<n>`, Bitbucket's `Merged in ...`) is titled by the first non-blank line of its body that is not
 * a `...-by:` trailer (those hold a name and an email), else by its number. No title keeps the owner or branch name a
 * known subject form carries.
 */
export function commitTitle(subject: string, body: string): string {
  if (!MERGE.test(subject) && !BITBUCKET.test(subject)) return namelessSubject(subject);
  const line = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "" && !TRAILER.test(l));
  // With no title in the body, a merge subject gives its number only.
  return namelessSubject(line ?? MERGE.exec(subject)?.[0] ?? subject);
}

function titleOf(c: CommitInfo): string {
  const t = commitTitle(c.subject.replace(/\s*\(#[1-9][0-9]*\)$/, ""), c.body);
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
 * pull request (`fixPr`) are dropped. Groups come back sorted by key. The caller runs `assertFullHistory(cwd)` first:
 * on a shallow clone the first-parent lookup would key commits by sha for lack of history.
 */
export async function mapCommitsToChanges(
  cwd: string,
  base: string,
  shas: readonly string[],
  fixPr: number | null,
): Promise<ChangeGroup[]> {
  const wanted = [...new Set(shas)].sort(cmp);
  for (const sha of wanted)
    if (!SHA.test(sha)) throw new OriginError("bad_ref", `not a full commit sha: ${sha}`);
  const baseSha = await resolveCommit(cwd, base);

  // Commit facts, read in batches (one git call per INFO_CHUNK commits).
  const infos = new Map<string, CommitInfo>();
  const load = async (list: readonly string[]): Promise<void> => {
    const need = [...new Set(list)].filter((s) => !infos.has(s));
    for (let i = 0; i < need.length; i += INFO_CHUNK) {
      const raw = await runGit(cwd, [
        "log",
        "--no-walk=unsorted",
        "--format=%H%x00%ct%x00%s%x00%b%x01",
        ...need.slice(i, i + INFO_CHUNK),
        "--",
      ]);
      for (const rec of raw.split("\x01")) {
        const [full = "", ct = "", subject = "", ...rest] = rec.replace(/^\n/, "").split("\0");
        if (full === "") continue;
        infos.set(full, { sha: full, at: Number(ct), subject: subject.trim(), body: rest.join("\0") });
      }
    }
  };
  await load(wanted);

  // The commits with no number of their own need the first-parent commit that brought them into `base`. One pass over
  // the history answers it for all of them: each first-parent commit, oldest first, claims every commit it reaches that
  // an older one did not, so `owner` is the oldest first-parent commit that contains the commit.
  const unnumbered = wanted.filter((s) => prOf((infos.get(s) as CommitInfo).subject) === null);
  const owner = new Map<string, string>();
  if (unnumbered.length > 0) {
    const parents = new Map<string, string[]>();
    for (const l of (await runGit(cwd, ["rev-list", "--parents", baseSha])).split("\n")) {
      if (l === "") continue;
      const [c = "", ...p] = l.split(" ");
      parents.set(c, p);
    }
    const line: string[] = [];
    for (let c: string | undefined = baseSha; c !== undefined; c = parents.get(c)?.[0]) line.push(c);
    const onLine = new Set(line);
    for (const m of line.reverse()) {
      const stack = [m];
      while (stack.length > 0) {
        const c = stack.pop() as string;
        if (owner.has(c)) continue;
        owner.set(c, m);
        stack.push(...(parents.get(c) ?? []));
      }
    }
    for (const s of unnumbered) if (onLine.has(s)) owner.delete(s); // already on the line: it stands alone
  }
  await load([...owner.values()]);

  const groups = new Map<string, { pr: number | null; carrier: CommitInfo; commits: Set<string> }>();
  for (const sha of wanted) {
    const own = infos.get(sha) as CommitInfo;
    let carrier = own;
    let pr = prOf(own.subject);
    const via = owner.get(sha);
    if (pr === null && via !== undefined) {
      const viaMerge = infos.get(via) as CommitInfo;
      pr = prOf(viaMerge.subject);
      if (pr !== null) carrier = viaMerge;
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
