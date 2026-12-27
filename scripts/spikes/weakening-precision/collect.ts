/**
 * Spike #462: how often are the three soft weakening hits (type escape, removed test cases, removed assertions)
 * a false alarm on real merged pull requests of four public TypeScript repositories?
 *
 * Usage (needs `pnpm build` first, and an authenticated `gh`):
 *   pnpm tsx scripts/spikes/weakening-precision/collect.ts <work dir>
 *
 * The work dir gets one bare, blob-less clone per repository (`<name>.git`) and `<name>-prs.json` (the merged pull
 * requests of the window). Everything is read through `git show`-style plumbing (`diff-tree`, `cat-file`); nothing
 * from those repositories is installed, built or run. Writes `hits.json` and `stats.json` next to this script.
 *
 * Base and head of a pull request: head is the merge commit on the default branch, base is its first parent. For a
 * squash merge that is exactly the pull request's change; for a merge commit it is the merge's net change.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { castChanges, detectSuppressions, movedCasts } from "../../../packages/core/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "repos.json"), "utf8")) as {
  window: { from: string; to: string };
  maxChangedFiles: number;
  repos: { name: string; repo: string; kind: string }[];
};
const work = process.argv[2];
if (work === undefined) throw new Error("usage: collect.ts <work dir>");

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const run = (cmd: string, args: string[], cwd?: string, input?: string): string =>
  execFileSync(cmd, args, {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["pipe", "pipe", "pipe"],
  });

interface Pr {
  number: number;
  mergedAt: string;
  mergeCommit: { oid: string } | null;
  baseRefName: string;
  changedFiles: number;
}

// Windows of about two months, because `gh pr list --search` returns at most 1000 results per query.
function windows(from: string, to: string): string[] {
  const out: string[] = [];
  let start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (start <= end) {
    const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 2, 1));
    const last = new Date(Math.min(next.getTime() - 86400000, end.getTime()));
    out.push(`${start.toISOString().slice(0, 10)}..${last.toISOString().slice(0, 10)}`);
    start = next;
  }
  return out;
}

function listPrs(repo: string, file: string): Pr[] {
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Pr[];
  const byNumber = new Map<number, Pr>();
  for (const w of windows(cfg.window.from, cfg.window.to)) {
    const part = JSON.parse(
      run("gh", [
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "merged",
        "--search",
        `merged:${w}`,
        "--limit",
        "5000",
        "--json",
        "number,mergedAt,mergeCommit,baseRefName,changedFiles",
      ]),
    ) as Pr[];
    if (part.length >= 1000)
      throw new Error(`${repo} ${w}: ${part.length} results hit the search cap; narrow the window`);
    for (const p of part) byNumber.set(p.number, p);
    spawnSync("sleep", ["2"]);
  }
  const all = [...byNumber.values()].sort(
    (a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number,
  );
  writeFileSync(file, JSON.stringify(all));
  return all;
}

interface Change {
  status: string;
  path: string;
  baseOid: string;
  headOid: string;
}

function changes(git: string, base: string, head: string): Change[] {
  const out = run("git", ["-C", git, "diff-tree", "-r", "--no-renames", "-z", base, head]);
  const parts = out.split("\0");
  const res: Change[] = [];
  // -z raw format: ":<modes> <oid> <oid> <status>" NUL path NUL
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = (parts[i] ?? "").split(" ");
    const status = (meta[4] ?? "").slice(0, 1);
    res.push({ status, path: parts[i + 1] ?? "", baseOid: meta[2] ?? "", headOid: meta[3] ?? "" });
  }
  return res;
}

const ZERO = /^0+$/;

function readBlobs(git: string, oids: string[]): Map<string, string> {
  const res = new Map<string, string>();
  if (oids.length === 0) return res;
  const child = spawnSync("git", ["-C", git, "cat-file", "--batch"], {
    input: `${oids.join("\n")}\n`,
    maxBuffer: 1 << 30,
  });
  const buf = child.stdout;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    const header = buf.subarray(pos, nl).toString("utf8").split(" ");
    if (header[1] === "missing") {
      pos = nl + 1;
      continue;
    }
    const size = Number(header[2]);
    res.set(header[0] ?? "", buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    pos = nl + 1 + size + 1;
  }
  return res;
}

function prefetch(git: string, oids: string[]): void {
  // The same call git makes for a lazy fetch, but with many objects at once (one round trip per batch).
  for (let i = 0; i < oids.length; i += 2000) {
    const r = spawnSync(
      "git",
      [
        "-C",
        git,
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "origin",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
      ],
      { encoding: "utf8", input: `${oids.slice(i, i + 2000).join("\n")}\n` },
    );
    if (r.status !== 0)
      console.error(`prefetch batch ${i} failed (lazy fetch will be used): ${r.stderr.slice(0, 200)}`);
  }
}

const KIND = (what: string): string =>
  /test cases? removed$/.test(what)
    ? "tests-removed"
    : /assertions? removed$/.test(what)
      ? "assertions-removed"
      : "type-escape";

interface Hit {
  repo: string;
  pr: number;
  mergedAt: string;
  mergeCommit: string;
  path: string;
  line: number;
  kind: string;
  what: string;
}
const hits: Hit[] = [];
const stats: Record<string, Record<string, unknown>> = {};

for (const r of cfg.repos) {
  const git = join(work, `${r.name}.git`);
  if (!existsSync(git))
    run("git", ["clone", "--bare", "--filter=blob:none", `https://github.com/${r.repo}.git`, git]);
  const defaultBranch = run("git", ["-C", git, "symbolic-ref", "--short", "HEAD"]).trim();
  const prs = listPrs(r.repo, join(work, `${r.name}-prs.json`)).sort(
    (a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number,
  );
  const s = {
    listed: prs.length,
    notDefaultBranch: 0,
    noMergeCommit: 0,
    commitMissing: 0,
    overFileLimit: 0,
    scanned: 0,
    diffFileCountDiffers: 0,
    firstMergeCommit: "",
    lastMergeCommit: "",
    firstMergedAt: "",
    lastMergedAt: "",
  };
  stats[r.name] = s;
  const todo: { pr: Pr; base: string; head: string; ch: Change[] }[] = [];
  for (const pr of prs) {
    if (pr.baseRefName !== defaultBranch) {
      s.notDefaultBranch++;
      continue;
    }
    if (pr.mergeCommit === null) {
      s.noMergeCommit++;
      continue;
    }
    if (pr.changedFiles > cfg.maxChangedFiles) {
      s.overFileLimit++;
      continue;
    }
    const head = pr.mergeCommit.oid;
    let base: string;
    try {
      base = run("git", ["-C", git, "rev-parse", `${head}^1`]).trim();
    } catch {
      s.commitMissing++;
      continue;
    }
    const ch = changes(git, base, head);
    if (ch.length > cfg.maxChangedFiles) {
      s.overFileLimit++;
      continue;
    }
    if (ch.length !== pr.changedFiles) s.diffFileCountDiffers++;
    todo.push({ pr, base, head, ch });
    if (s.firstMergeCommit === "") {
      s.firstMergeCommit = head;
      s.firstMergedAt = pr.mergedAt;
    }
    s.lastMergeCommit = head;
    s.lastMergedAt = pr.mergedAt;
  }
  const want = new Set<string>();
  for (const t of todo)
    for (const c of t.ch)
      if (JS.test(c.path)) {
        if (!ZERO.test(c.baseOid)) want.add(c.baseOid);
        if (!ZERO.test(c.headOid)) want.add(c.headOid);
      }
  console.error(`${r.name}: ${todo.length} PRs, ${want.size} blobs to read`);
  prefetch(git, [...want]);
  for (const t of todo) {
    s.scanned++;
    const oids = t.ch
      .filter((c) => JS.test(c.path))
      .flatMap((c) => [c.baseOid, c.headOid])
      .filter((o) => !ZERO.test(o));
    const blobs = readBlobs(git, [...new Set(oids)]);
    const files = t.ch
      .filter((c) => JS.test(c.path))
      .map((c) => ({
        path: c.path,
        baseText: ZERO.test(c.baseOid) ? undefined : blobs.get(c.baseOid),
        headText: ZERO.test(c.headOid) ? undefined : blobs.get(c.headOid),
      }));
    // A cast that only moved between files of the pull request is no hit, as in the product.
    const moved = movedCasts(files.map((f) => castChanges(f.baseText, f.headText, f.path)));
    for (const c of files) {
      const { baseText, headText } = c;
      if (headText === undefined) continue; // deleted file: no soft hit
      for (const h of detectSuppressions(baseText, headText, c.path, moved.get(c.path))) {
        if (h.soft !== true) continue;
        hits.push({
          repo: r.name,
          pr: t.pr.number,
          mergedAt: t.pr.mergedAt,
          mergeCommit: t.head,
          path: c.path,
          line: h.line,
          kind: KIND(h.what),
          what: h.what,
        });
      }
    }
  }
}

hits.sort(
  (a, b) =>
    a.mergedAt.localeCompare(b.mergedAt) || a.pr - b.pr || a.path.localeCompare(b.path) || a.line - b.line,
);
writeFileSync(join(here, "hits.json"), `${JSON.stringify(hits, null, 1)}\n`);
writeFileSync(join(here, "stats.json"), `${JSON.stringify({ window: cfg.window, repos: stats }, null, 1)}\n`);
console.error(`hits: ${hits.length}`);
