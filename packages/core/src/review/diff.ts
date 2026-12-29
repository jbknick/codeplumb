import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../config/index.js";
import { isIndexable, MAX_FILE_BYTES } from "../discover/index.js";
import { hashSymbol } from "../hash/index.js";
import { parseFile } from "../lang/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { readBlobs } from "../suppress/base.js";
import type { SymbolKind } from "../types.js";

/** One side of a changed symbol. */
export interface SymbolSide {
  id: string;
  path: string;
  line: number;
  /** The last line of the symbol's range, in the same line base as `line` (additive field). */
  endLine: number;
  signature: string;
  exactHash: string;
  /** Added for #43 (impact and risk read them from the diff, not from a store that may sit on another commit). */
  kind: SymbolKind;
  exported: boolean;
  complexity: number;
}

export interface SymbolChange {
  /** The id after the change (`after.id`), or `before.id` for a removed symbol. */
  id: string;
  kind: "added" | "removed" | "modified" | "moved" | "renamed";
  before?: SymbolSide;
  after?: SymbolSide;
  signatureChanged: boolean;
  exportedChanged: boolean;
  /** Lines after minus lines before (a whole body counts for an added or removed symbol). */
  locDelta: number;
}

export interface ReviewFile {
  path: string;
  status: "A" | "M" | "D" | "R";
}

export interface ReviewDiff {
  base: string;
  head: string;
  mergeBase: string;
  files: ReviewFile[];
  changes: SymbolChange[];
  importChanges: { path: string; added: string[]; removed: string[] }[];
  /** Per modified/renamed file path: names re-exported from another module at `head`, and whether `export *` is present. */
  reExportedAtHead?: Record<string, { names: string[]; star: boolean }>;
}

const GIT_MAX_BUFFER = 512 * 1024 * 1024;

function git(
  root: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): { ok: boolean; out: Buffer; err: string } {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    ...(env === undefined ? {} : { env }),
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: r.status === 0,
    out: r.stdout ?? Buffer.alloc(0),
    err: (r.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

/** The text of `path` at `ref` (`git show`), or undefined when it is missing, not text or too large to index. */
export function readBlobText(root: string, ref: string, path: string): string | undefined {
  const r = git(root, ["show", `${ref}:${path}`]);
  if (!r.ok || r.out.length > MAX_FILE_BYTES) return undefined;
  return r.out.toString("utf8");
}

function resolveCommit(root: string, ref: string): string {
  if (ref === "" || ref.startsWith("-")) throw new Error(`invalid git ref: "${ref}"`);
  const r = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  const sha = r.out.toString("utf8").trim();
  if (!r.ok || sha === "") throw new Error(`unknown git ref: ${ref}`);
  return sha;
}

interface ChangedFile {
  status: "A" | "M" | "D" | "R";
  /** Path at the merge base (absent for an added file). */
  oldPath?: string;
  /** Path at head (absent for a deleted file). */
  newPath?: string;
}

function parseNameStatus(raw: string): ChangedFile[] {
  const parts = raw.split("\0");
  const out: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++] ?? "";
    if (code === "") continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const from = parts[i++] ?? "";
      const to = parts[i++] ?? "";
      // A copy leaves the source in place: for symbols it is an added file.
      out.push(letter === "R" ? { status: "R", oldPath: from, newPath: to } : { status: "A", newPath: to });
    } else {
      const p = parts[i++] ?? "";
      if (letter === "A") out.push({ status: "A", newPath: p });
      else if (letter === "D") out.push({ status: "D", oldPath: p });
      else out.push({ status: "M", oldPath: p, newPath: p }); // M, T
    }
  }
  return out;
}

interface Sym extends SymbolSide {
  name: string;
  renamedHash: string;
  loc: number;
}

interface Side {
  symbols: Sym[];
  imports: Set<string>;
  reExports: Set<string>;
  hasStarReExport: boolean;
}

const EMPTY: Side = { symbols: [], imports: new Set(), reExports: new Set(), hasStarReExport: false };

/** Converts blob text to a `Side`, or undefined when it exceeds `MAX_FILE_BYTES`. */
function sideOfText(repo: string, path: string, text: string | undefined): Side | undefined {
  if (text === undefined || Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) return undefined;
  return sideOfSource(repo, path, text);
}

/** Parses the blob of `path` at `sha` in memory. Undefined when it cannot be read or is too large to index. */
function readSide(root: string, repo: string, sha: string, path: string): Side | undefined {
  const r = git(root, ["show", `${sha}:${path}`]);
  if (!r.ok || r.out.length > MAX_FILE_BYTES) return undefined;
  return sideOfSource(repo, path, r.out.toString("utf8"));
}

/** Parses the file `path` of the working tree in memory. Undefined when it is not a plain file or is too large to index. */
function readWorkingSide(root: string, repo: string, rel: string): Side | undefined {
  const file = join(root, rel);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    return sideOfSource(repo, rel, readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function sideOfSource(repo: string, path: string, source: string): Side {
  const parsed = parseFile(repo, path, source);
  const symbols: Sym[] = parsed.symbols.map((s) => {
    const body = parsed.bodies.get(s.id);
    const h = body ? hashSymbol(source, body, path) : { exactHash: "", renamedHash: "" };
    return {
      id: s.id,
      path,
      line: s.startLine,
      endLine: s.endLine,
      signature: s.signature,
      exactHash: h.exactHash,
      name: s.name,
      renamedHash: h.renamedHash,
      exported: s.exported,
      kind: s.kind,
      complexity: s.complexity,
      loc: s.loc,
    };
  });
  const reExports = new Set<string>();
  let hasStarReExport = false;
  for (const e of parsed.exports) {
    if (e.fromSpecifier === undefined) continue;
    if (e.star) hasStarReExport = true;
    else if (e.exported !== "") reExports.add(e.exported);
  }
  return { symbols, imports: new Set(parsed.imports.map((i) => i.specifier)), reExports, hasStarReExport };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sideOf = (s: Sym): SymbolSide => ({
  id: s.id,
  path: s.path,
  line: s.line,
  endLine: s.endLine,
  signature: s.signature,
  exactHash: s.exactHash,
  kind: s.kind,
  exported: s.exported,
  complexity: s.complexity,
});

function change(kind: SymbolChange["kind"], before?: Sym, after?: Sym): SymbolChange {
  return {
    id: (after ?? before)?.id as string,
    kind,
    ...(before ? { before: sideOf(before) } : {}),
    ...(after ? { after: sideOf(after) } : {}),
    signatureChanged: before !== undefined && after !== undefined && before.signature !== after.signature,
    exportedChanged: before !== undefined && after !== undefined && before.exported !== after.exported,
    locDelta: (after?.loc ?? 0) - (before?.loc ?? 0),
  };
}

/**
 * Symbol-level diff between the merge base of `base` and `head` and `head` (spec section 11, "Review diff"). Reads
 * only the changed files' blobs with `git show`, parses them in memory, and writes nothing: not the store, not the
 * working tree. The result is sorted and deterministic: no timing and no machine-specific value.
 */
export async function reviewDiff(paths: CodePlumbPaths, base: string, head: string): Promise<ReviewDiff> {
  const root = paths.root;
  const baseSha = resolveCommit(root, base);
  const headSha = resolveCommit(root, head);
  const mb = git(root, ["merge-base", baseSha, headSha]);
  const mergeBase = mb.out.toString("utf8").trim();
  if (!mb.ok || mergeBase === "") throw new Error(`no merge base between ${base} and ${head}`);
  return compareSides(paths, {
    base,
    head,
    mergeBase,
    diffTarget: [mergeBase, headSha],
    untracked: [],
    headRef: headSha,
    readHead: (p) => readSide(root, paths.repo, headSha, p),
  });
}

/**
 * The same diff for the working tree: what the checkout holds now (staged, unstaged and untracked files, not ignored
 * ones) against the merge base of `base` and `HEAD`. A new side is read from the file on disk in memory, and an
 * untracked file counts as added. Nothing is written: not the store, not the working tree, not the repository (a
 * `git diff` against the working tree refreshes the index's stat cache and takes `index.lock`, which could break the
 * `git add` or `git commit` of a live session, so the git calls here run against a throwaway copy of the index); the
 * result carries `head: "working-tree"`. A file the index would not index (a sensitive one, a binary, one too large)
 * is left out, as it is for a commit.
 */
export async function reviewWorkingTree(paths: CodePlumbPaths, base: string): Promise<ReviewDiff> {
  const root = paths.root;
  const baseSha = resolveCommit(root, base);
  const headSha = resolveCommit(root, "HEAD");
  const mb = git(root, ["merge-base", baseSha, headSha]);
  const mergeBase = mb.out.toString("utf8").trim();
  if (!mb.ok || mergeBase === "") throw new Error(`no merge base between ${base} and HEAD`);
  const scratch = mkdtempSync(join(tmpdir(), "codeplumb-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: copyIndex(root, scratch) };
    const others = git(root, ["ls-files", "--others", "--exclude-standard", "-z"], env);
    if (!others.ok) throw new Error(`git ls-files failed: ${others.err.trim()}`);
    return await compareSides(paths, {
      base,
      head: "working-tree",
      mergeBase,
      diffTarget: [mergeBase],
      untracked: others.out
        .toString("utf8")
        .split("\0")
        .filter((p) => p !== ""),
      readHead: (p) => readWorkingSide(root, paths.repo, p),
      env,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The git environment variables that change what `git diff` prints; none may reach the diff of `reviewChangedLines`. */
const DIFF_ENV = ["GIT_DIFF_OPTS", "GIT_EXTERNAL_DIFF", "GIT_DIFF_PATH_COUNTER", "GIT_DIFF_PATH_TOTAL"];

/**
 * The head-side lines each file of a change touches, from `git diff -U0` against `mergeBase`: the key is the path at
 * the head, the value its inclusive 1-based line ranges (the added or altered lines; a pure deletion gives none, and a
 * file with no range has no entry). `head` is a commit (a range) or null (the working tree: staged and unstaged edits of
 * tracked files, read against a throwaway copy of the index as `reviewWorkingTree` does, so nothing is written). An
 * untracked file has no entry. A binary file and a deleted file give no entry, and neither does a path git writes in
 * quotes, which with `core.quotepath` off is one with a special character (a tab, a quote, a backslash). The diff is
 * asked for with no context and no inter-hunk context and with the variables that change a diff's output removed, and
 * the ranges are built from the lines the hunks add; a hunk whose body does not add up to its header gives its file no
 * entry. Throws when git fails.
 */
export function reviewChangedLines(
  paths: CodePlumbPaths,
  mergeBase: string,
  head: string | null,
): Map<string, [number, number][]> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(mergeBase)) throw new Error(`invalid merge base: ${mergeBase}`);
  if (head !== null && (head === "" || head.startsWith("-"))) throw new Error(`invalid git ref: "${head}"`);
  const args = [
    "diff",
    "-U0",
    "--inter-hunk-context=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "-M",
    mergeBase,
    ...(head === null ? [] : [head]),
    "--",
  ];
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const name of DIFF_ENV) delete base[name];
  const run = (env: NodeJS.ProcessEnv): string => {
    const r = git(paths.root, args, env);
    if (!r.ok) throw new Error(`git diff failed: ${r.err.trim()}`);
    return r.out.toString("utf8");
  };
  if (head !== null) return parseChangedLines(run(base));
  const scratch = mkdtempSync(join(tmpdir(), "codeplumb-index-"));
  try {
    return parseChangedLines(run({ ...base, GIT_INDEX_FILE: copyIndex(paths.root, scratch) }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The added lines of a unified diff, as ranges per head path. `+++ b/<path>` names the file; each
 * `@@ -a[,b] +c[,d] @@` opens a hunk of `b` old-side and `d` new-side lines, read by counting: a line starting with a
 * space counts on both sides, `-` on the old side, `+` on the new side (and is line `c`, `c + 1`... of the head), and
 * `\` (no newline at end of file) on neither. A hunk whose body ends before its counts are met, or that holds a line
 * of another kind, makes its whole file give no ranges. Exported for tests.
 */
export function parseChangedLines(text: string): Map<string, [number, number][]> {
  const files = new Map<string, { added: number[]; bad: boolean }>();
  let file: { added: number[]; bad: boolean } | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  for (const line of text.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === "\\") continue;
      if (c === " " && oldLeft > 0 && newLeft > 0) {
        oldLeft -= 1;
        newLeft -= 1;
        next += 1;
        continue;
      }
      if (c === "-" && oldLeft > 0) {
        oldLeft -= 1;
        continue;
      }
      if (c === "+" && newLeft > 0) {
        newLeft -= 1;
        file?.added.push(next);
        next += 1;
        continue;
      }
      // not what the header said: nothing of this file is trusted
      if (file !== undefined) file.bad = true;
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/\t$/, "");
      file = undefined;
      // `/dev/null` is a deleted file; a quoted name is one git escaped: neither is read.
      if (name.startsWith("b/")) {
        file = files.get(name.slice(2)) ?? { added: [], bad: false };
        files.set(name.slice(2), file);
      }
      continue;
    }
    const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m === null) continue;
    oldLeft = m[1] === undefined ? 1 : Number(m[1]);
    next = Number(m[2]);
    newLeft = m[3] === undefined ? 1 : Number(m[3]);
    // a count of 0 puts the start line before the gap; nothing is added there
    if (newLeft === 0) next += 1;
  }
  // a hunk cut short by the end of the text
  if (oldLeft > 0 || newLeft > 0) if (file !== undefined) file.bad = true;
  const out = new Map<string, [number, number][]>();
  for (const [p, f] of files) {
    if (f.bad || f.added.length === 0) continue;
    const ranges: [number, number][] = [];
    for (const n of [...new Set(f.added)].sort((x, y) => x - y)) {
      const last = ranges[ranges.length - 1];
      if (last !== undefined && last[1] === n - 1) last[1] = n;
      else ranges.push([n, n]);
    }
    out.set(p, ranges);
  }
  return out;
}

/**
 * Copies the repository's index into `dir` (keeping its modification time, which git's racy-entry check reads) and
 * returns the copy's path, to hand to git as `GIT_INDEX_FILE`. A repository with no index file (`ENOENT`) gets a path
 * where there is none, which git reads as an empty index; any other failure throws.
 */
function copyIndex(root: string, dir: string): string {
  const copy = join(dir, "index");
  const where = git(root, ["rev-parse", "--git-path", "index"]);
  const located = where.out.toString("utf8").trim();
  // An index that cannot be found or copied must never read as an empty one: every tracked file would look deleted
  // and every file new, and the result would be a change set of the whole repository.
  if (!where.ok || located === "") throw new Error(`cannot find the git index: ${where.err.trim()}`);
  const original = resolve(root, located);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(original);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return copy; // no index yet: git reads an empty one
    throw err;
  }
  copyFileSync(original, copy);
  utimesSync(copy, stat.atime, stat.mtime);
  return copy;
}

interface SideSource {
  base: string;
  head: string;
  mergeBase: string;
  /** The arguments after `git diff --name-status -z -M`: the merge base, and the head commit when there is one. */
  diffTarget: string[];
  /** Paths git does not track yet; each counts as an added file. */
  untracked: string[];
  /** Optional commit sha for the head side, enabling a single batched `git cat-file --batch` for both sides. */
  headRef?: string;
  /** The head side of a path, or undefined when it cannot be read. */
  readHead(path: string): Side | undefined;
  /** The environment of the git calls that read the working tree (`GIT_INDEX_FILE` points at a copy of the index). */
  env?: NodeJS.ProcessEnv;
}

async function compareSides(paths: CodePlumbPaths, src: SideSource): Promise<ReviewDiff> {
  const root = paths.root;
  const { base, head, mergeBase, readHead } = src;
  const config = loadConfig(paths);
  const ns = git(root, ["diff", "--name-status", "-z", "-M", ...src.diffTarget], src.env);
  if (!ns.ok) throw new Error(`git diff failed: ${ns.err.trim()}`);
  const tracked = parseNameStatus(ns.out.toString("utf8"));
  const known = new Set(tracked.map((f) => f.newPath));
  const changed = [
    ...tracked,
    ...src.untracked.filter((p) => !known.has(p)).map((p): ChangedFile => ({ status: "A", newPath: p })),
  ].filter((f) => [f.oldPath, f.newPath].some((p) => p !== undefined && isIndexable(p, config)));

  const files: ReviewFile[] = [];
  const before = new Map<string, Sym>();
  const after = new Map<string, Sym>();
  const importChanges: ReviewDiff["importChanges"] = [];
  const reExportedAtHead: Record<string, { names: string[]; star: boolean }> = {};
  /** Renamed files: old path -> new path, for pairing leftover symbols by name. */
  const renamed = new Map<string, string>();

  // Batch-read all base (and head, when comparing commits) blobs in a single `git cat-file --batch` call.
  const specs: string[] = [];
  for (const f of changed) {
    if (f.oldPath !== undefined) specs.push(`${mergeBase}:${f.oldPath}`);
    if (src.headRef !== undefined && f.newPath !== undefined) specs.push(`${src.headRef}:${f.newPath}`);
  }
  const blobs = specs.length > 0 ? readBlobs(root, specs) : new Map<string, string | undefined>();
  const readBase = (p: string): Side | undefined => {
    const spec = `${mergeBase}:${p}`;
    return blobs.has(spec)
      ? sideOfText(paths.repo, p, blobs.get(spec))
      : readSide(root, paths.repo, mergeBase, p);
  };
  const readHeadBatched = (p: string): Side | undefined => {
    if (src.headRef !== undefined) {
      const spec = `${src.headRef}:${p}`;
      if (blobs.has(spec)) return sideOfText(paths.repo, p, blobs.get(spec));
    }
    return readHead(p);
  };

  for (const f of changed) {
    const path = (f.newPath ?? f.oldPath) as string;
    const b = f.oldPath !== undefined ? readBase(f.oldPath) : EMPTY;
    const a = f.newPath !== undefined ? readHeadBatched(f.newPath) : EMPTY;
    if (!a || !b) continue; // unreadable or too large to index: not a symbol-level change
    files.push({ path, status: f.status });
    if (f.status === "R") renamed.set(f.oldPath as string, f.newPath as string);
    for (const s of b.symbols) before.set(s.id, s);
    for (const s of a.symbols) after.set(s.id, s);
    if (f.status !== "D" && (a.reExports.size > 0 || a.hasStarReExport)) {
      reExportedAtHead[path] = { names: [...a.reExports].sort(cmp), star: a.hasStarReExport };
    }
    const added = [...a.imports].filter((x) => !b.imports.has(x)).sort(cmp);
    const removed = [...b.imports].filter((x) => !a.imports.has(x)).sort(cmp);
    if (added.length > 0 || removed.length > 0) importChanges.push({ path, added, removed });
  }

  const changes: SymbolChange[] = [];
  const removed: Sym[] = [];
  for (const id of [...before.keys()].sort(cmp)) {
    const b = before.get(id) as Sym;
    const a = after.get(id);
    if (!a) {
      removed.push(b);
      continue;
    }
    if (a.exactHash !== b.exactHash || a.signature !== b.signature || a.exported !== b.exported) {
      changes.push(change("modified", b, a));
    }
  }
  const added = [...after.keys()]
    .filter((id) => !before.has(id))
    .sort(cmp)
    .map((id) => after.get(id) as Sym);

  // Pair what is left. Same code first (exact, then with the symbol's own name masked), same file before another
  // file; then, inside a renamed file, same name.
  const takenAdded = new Set<Sym>();
  const takenRemoved = new Set<Sym>();
  const pair = (
    match: (r: Sym, a: Sym) => boolean,
    kindOf: (r: Sym, a: Sym) => SymbolChange["kind"],
  ): void => {
    for (const r of removed) {
      if (takenRemoved.has(r)) continue;
      const cands = added.filter((a) => !takenAdded.has(a) && match(r, a));
      const a = cands.find((c) => c.path === r.path) ?? cands[0];
      if (!a) continue;
      takenRemoved.add(r);
      takenAdded.add(a);
      changes.push(change(kindOf(r, a), r, a));
    }
  };
  const kindByPath = (r: Sym, a: Sym): SymbolChange["kind"] => (r.path === a.path ? "renamed" : "moved");
  pair((r, a) => r.exactHash !== "" && r.exactHash === a.exactHash, kindByPath);
  pair((r, a) => r.renamedHash !== "" && r.renamedHash === a.renamedHash, kindByPath);
  pair(
    (r, a) => r.name === a.name && renamed.get(r.path) === a.path,
    () => "moved",
  );

  for (const r of removed) if (!takenRemoved.has(r)) changes.push(change("removed", r, undefined));
  for (const a of added) if (!takenAdded.has(a)) changes.push(change("added", undefined, a));

  changes.sort(
    (x, y) => cmp(x.id, y.id) || cmp(x.kind, y.kind) || cmp(x.before?.id ?? "", y.before?.id ?? ""),
  );
  files.sort((x, y) => cmp(x.path, y.path));
  importChanges.sort((x, y) => cmp(x.path, y.path));
  return {
    base,
    head,
    mergeBase,
    files,
    changes,
    importChanges,
    ...(Object.keys(reExportedAtHead).length > 0 ? { reExportedAtHead } : {}),
  };
}

/**
 * The commits a review of `base`...`head` compares: the merge base and the head commit sha. Cheap (two
 * `rev-parse` calls and one `merge-base`), so a caller can key a cache on it before running `reviewDiff`.
 */
export function reviewCommits(
  paths: CodePlumbPaths,
  base: string,
  head: string,
): { mergeBase: string; head: string } {
  const baseSha = resolveCommit(paths.root, base);
  const headSha = resolveCommit(paths.root, head);
  const mb = git(paths.root, ["merge-base", baseSha, headSha]);
  const mergeBase = mb.out.toString("utf8").trim();
  if (!mb.ok || mergeBase === "") throw new Error(`no merge base between ${base} and ${head}`);
  return { mergeBase, head: headSha };
}

/** Ranges are `base...head` (merge-base form) or `base..head`; both mean the same here. */
export function parseRange(range: string): { base: string; head: string } {
  const m = /^(.+?)\.{2,3}(.+)$/.exec(range);
  if (!m) throw new Error(`expected <base>...<head>, got "${range}"`);
  return { base: m[1] as string, head: m[2] as string };
}

/**
 * Resolves `--pr <n>` to refs with `gh pr view <n> --json baseRefName,headRefOid`, fetching either one from
 * `origin` when the repository does not have it yet (a fetch writes into `.git`, never into the working tree).
 */
export function resolvePullRequest(paths: CodePlumbPaths, n: number): { base: string; head: string } {
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid pull request number: ${n}`);
  const root = paths.root;
  const r = spawnSync("gh", ["pr", "view", String(n), "--json", "baseRefName,headRefOid"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const range = "use the range form instead: codeplumb review <base>...<head>";
  if (r.error) throw new Error(`cannot run gh (${r.error.message}); ${range}`);
  if (r.status !== 0)
    throw new Error(`gh pr view ${n} failed (${r.stderr.trim() || `exit ${r.status}`}); ${range}`);
  let info: { baseRefName?: string; headRefOid?: string };
  try {
    info = JSON.parse(r.stdout) as typeof info;
  } catch {
    throw new Error(`gh pr view ${n} returned unreadable output; ${range}`);
  }
  const { baseRefName, headRefOid } = info;
  if (!baseRefName || !headRefOid || !/^[0-9a-f]{40,64}$/.test(headRefOid)) {
    throw new Error(`gh pr view ${n} returned no base or head; ${range}`);
  }
  if (baseRefName.startsWith("-")) throw new Error(`invalid base branch name from gh: ${baseRefName}`);

  const has = (ref: string): boolean => git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;
  let base = `origin/${baseRefName}`;
  if (!has(base)) {
    const f = git(root, ["fetch", "--quiet", "origin", `${baseRefName}:refs/remotes/origin/${baseRefName}`]);
    if (!f.ok) throw new Error(`could not fetch ${baseRefName} from origin: ${f.err.trim()}; ${range}`);
  }
  if (!has(base)) base = baseRefName;
  if (!has(headRefOid)) {
    const f = git(root, ["fetch", "--quiet", "origin", `pull/${n}/head`]);
    if (!f.ok || !has(headRefOid))
      throw new Error(`could not fetch the head of PR #${n}: ${f.err.trim()}; ${range}`);
  }
  return { base, head: headRefOid };
}
