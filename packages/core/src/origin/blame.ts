import { basename, extname } from "node:path";
import { OriginError, resolveCommit, runGit } from "./git.js";

/** A changed file of the fix, seen from the base side. */
export interface FixedFile {
  /** The path after the change (the old path for a deleted file). */
  path: string;
  /** The path at the base commit; this is the path to blame. */
  oldPath: string;
  status: "M" | "R" | "D";
  /** Old-side line ranges the fix replaced or removed (1-based, `count` at least 1). */
  oldRanges: { start: number; count: number }[];
  /** Old line numbers after which the fix inserted lines and removed none (0 means before the first line). */
  insertions: number[];
}

export interface BlameCounts {
  mode: "changed" | "adjacent" | "none";
  /** Non-blank, non-comment old-side lines of the changed ranges (0 in adjacent mode). */
  fixed_lines: number;
  /** Lines attributed to a commit. */
  blamed_lines: number;
  /** Per commit: blamed lines, and how many of them came from the neighbors of a pure insertion. Iterates in sha order. */
  byCommit: Map<string, { lines: number; adjacent: number }>;
}

const TEST_FILE =
  /(\.(test|spec)\.[^/]+$|_test\.go$|(^|\/)(__tests__|__mocks__|tests?|e2e|testdata|fixtures?|__snapshots__)\/|\.snap$)/;
const GENERATED_PATH =
  /((^|\/)(vendor|node_modules|dist|build)\/|\.min\.(js|css)$|\.pb\.go$|_gen\.go$|zz_generated)/;
const GENERATED_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "go.sum",
]);

const SLASH_EXT = new Set(
  ".ts .tsx .mts .cts .js .jsx .mjs .cjs .go .css .scss .less .vue .svelte .java .rs".split(" "),
);
const HASH_EXT = new Set(".yml .yaml .toml .sh .bash .py .rb".split(" "));
const HASH_NAMES = new Set(["Dockerfile", "Makefile", "CODEOWNERS", ".gitignore", ".editorconfig"]);
const HTML_EXT = new Set(".md .mdx .html .xml .svg".split(" "));
const SLASH_TOKENS = ["//", "/*", "*", "*/"];

/** True for a test, spec, mock, fixture or snapshot path (repo-relative, forward slashes). */
export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

/** True for a vendored, built, minified, generated or lock file path. */
export function isGeneratedFile(path: string): boolean {
  return GENERATED_PATH.test(path) || GENERATED_BASENAMES.has(basename(path));
}

/**
 * True for a line that does not count as written code: a blank line, or a comment line of the file's type (the text,
 * trimmed, starts with the type's comment token). The token set depends on the path: C-style for TypeScript, JavaScript,
 * Go, CSS, Vue, Svelte, Java and Rust; `#` for YAML, TOML, shell, Python, Ruby and a few well-known names; `<!--` for
 * Markdown, HTML, XML and SVG. Every other file only skips blank lines.
 */
export function isCommentLine(path: string, text: string): boolean {
  const t = text.trim();
  if (t === "") return true;
  const name = basename(path);
  const ext = extname(name).toLowerCase();
  if (SLASH_EXT.has(ext)) return SLASH_TOKENS.some((k) => t.startsWith(k));
  if (HASH_EXT.has(ext) || HASH_NAMES.has(name) || name.startsWith(".env")) return t.startsWith("#");
  if (HTML_EXT.has(ext)) return t.startsWith("<!--");
  return false;
}

/** The fix's changed files and the merge base they were read against; hand it to `blameFix` unchanged. */
export interface FixedSet {
  /** Full sha of the merge base of base and head (HEAD for a working tree). */
  readonly base: string;
  readonly files: readonly FixedFile[];
}

const skipped = (f: { path: string; oldPath: string }): boolean =>
  isTestFile(f.oldPath) || isTestFile(f.path) || isGeneratedFile(f.oldPath) || isGeneratedFile(f.path);

const SUBMODULE_MODE = "160000";

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The files of the fix that blame can read: modified, renamed or deleted, never a submodule, test or generated file. */
export async function fixedFiles(cwd: string, base: string, head: string | null): Promise<FixedSet> {
  const baseSha = await resolveCommit(cwd, base);
  const headSha = await resolveCommit(cwd, head ?? "HEAD");
  const mergeBase = (await runGit(cwd, ["merge-base", baseSha, headSha])).trim();
  if (mergeBase === "")
    throw new OriginError("bad_ref", `no merge base between ${base} and ${head ?? "HEAD"}`);
  // A working-tree run compares the merge base with the files on disk; otherwise with the head commit.
  const target = head === null ? [mergeBase] : [mergeBase, headSha];
  const diffFlags = ["--find-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
  const flags = ["-U0", ...diffFlags];
  // `--raw` also gives the file modes, so submodules can be told apart. It takes no `-U0`, which would add patches.
  const raw = await runGit(cwd, ["diff", ...diffFlags, "--raw", "-z", ...target, "--"]);
  const parts = raw.split("\0");
  const files: FixedFile[] = [];
  const toSubmodule = new Set<FixedFile>();
  for (let i = 0; i < parts.length; ) {
    const meta = parts[i++] ?? "";
    if (meta === "") continue;
    // `:<old mode> <new mode> <old sha> <new sha> <status>`, then one path, or two for a rename or copy.
    const [oldMode, newMode, , , code = ""] = meta.slice(1).split(" ");
    const letter = code[0];
    const from = parts[i++] ?? "";
    const to = letter === "R" || letter === "C" ? (parts[i++] ?? "") : from;
    // A submodule at the base has no lines to blame.
    if (oldMode === SUBMODULE_MODE) continue;
    const status = letter === "R" || letter === "D" ? letter : letter === "M" || letter === "T" ? "M" : null;
    if (status === null) continue;
    const file: FixedFile = { path: to, oldPath: from, status, oldRanges: [], insertions: [] };
    files.push(file);
    if (newMode === SUBMODULE_MODE) toSubmodule.add(file);
  }
  const kept = files
    .filter((f) => !skipped(f))
    .sort((a, b) => cmp(a.path, b.path) || cmp(a.oldPath, b.oldPath));
  for (const f of kept) {
    const paths = f.status === "R" ? [f.oldPath, f.path] : [f.oldPath];
    const patch = await runGit(cwd, ["diff", ...flags, ...target, "--", ...paths]);
    for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      // The hunk that adds a submodule over a file is not an insertion into the file.
      if (count > 0) f.oldRanges.push({ start, count });
      else if (!toSubmodule.has(f)) f.insertions.push(start);
    }
  }
  return { base: mergeBase, files: kept };
}

interface BlamedLine {
  sha: string;
  line: number;
  text: string;
}

const ZERO = /^0+$/;
const RANGES_PER_CALL = 200;

/** `git blame --porcelain` at `base` over inclusive line ranges; one entry per line, in output order. */
async function blameRanges(
  cwd: string,
  base: string,
  oldPath: string,
  ranges: readonly { start: number; end: number }[],
): Promise<BlamedLine[]> {
  const out: BlamedLine[] = [];
  for (let i = 0; i < ranges.length; i += RANGES_PER_CALL) {
    const lArgs = ranges.slice(i, i + RANGES_PER_CALL).flatMap((r) => ["-L", `${r.start},${r.end}`]);
    const raw = await runGit(cwd, [
      "blame",
      "-w",
      "-M",
      "-C",
      "--porcelain",
      "--no-textconv",
      "--ignore-revs-file=",
      ...lArgs,
      base,
      "--",
      oldPath,
    ]);
    let sha = "";
    let line = 0;
    for (const l of raw.split("\n")) {
      if (l.startsWith("\t")) {
        out.push({ sha, line, text: l.slice(1) });
        continue;
      }
      const h = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(l);
      if (h !== null) {
        sha = h[1] as string;
        line = Number(h[2]);
      }
    }
  }
  return out;
}

/** How many lines `oldPath` has at `base`. */
async function lineCount(cwd: string, base: string, oldPath: string): Promise<number> {
  const text = await runGit(cwd, ["cat-file", "blob", `${base}:${oldPath}`]);
  if (text === "") return 0;
  return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}

const SCAN_LIMIT = 50;
const NEIGHBORS = 3;

/**
 * Counts, per earlier commit, the lines of the fix's old side it last wrote. The base is the one `fixedFiles` resolved,
 * carried in `set`. When the changed ranges give no blamed line (a fix that only adds lines),
 * the 3 nearest code lines above and below each insertion are blamed instead (`mode: "adjacent"`). A line whose
 * blame is uncommitted never counts; a boundary or root commit counts like any other. The caller runs
 * `assertFullHistory(cwd)` first: on a shallow clone every line blames to the boundary commit.
 */
export async function blameFix(cwd: string, set: FixedSet): Promise<BlameCounts> {
  const { base } = set;
  const usable = set.files.filter((f) => !skipped(f));
  const tally = new Map<string, { lines: number; adjacent: number }>();
  const add = (sha: string, adjacent: boolean): void => {
    const c = tally.get(sha) ?? { lines: 0, adjacent: 0 };
    c.lines += 1;
    if (adjacent) c.adjacent += 1;
    tally.set(sha, c);
  };
  const sorted = (): Map<string, { lines: number; adjacent: number }> =>
    new Map([...tally.entries()].sort(([a], [b]) => cmp(a, b)));

  let fixed = 0;
  let blamed = 0;
  for (const f of usable) {
    if (f.oldRanges.length === 0) continue;
    const ranges = f.oldRanges.map((r) => ({ start: r.start, end: r.start + r.count - 1 }));
    for (const l of await blameRanges(cwd, base, f.oldPath, ranges)) {
      if (isCommentLine(f.oldPath, l.text)) continue;
      fixed += 1;
      if (ZERO.test(l.sha)) continue;
      blamed += 1;
      add(l.sha, false);
    }
  }
  if (blamed > 0) return { mode: "changed", fixed_lines: fixed, blamed_lines: blamed, byCommit: sorted() };

  tally.clear();
  let adjacent = 0;
  for (const f of usable) {
    if (f.insertions.length === 0) continue;
    const total = await lineCount(cwd, base, f.oldPath);
    if (total === 0) continue;
    const seen = new Set<number>(); // a line next to two insertions counts once
    for (const after of [...new Set(f.insertions)].sort((x, y) => x - y)) {
      const lo = Math.max(1, after - SCAN_LIMIT + 1);
      const hi = Math.min(total, after + SCAN_LIMIT);
      if (lo > hi) continue;
      const byLine = new Map(
        (await blameRanges(cwd, base, f.oldPath, [{ start: lo, end: hi }])).map((l) => [l.line, l] as const),
      );
      const pick = (from: number, step: 1 | -1): void => {
        let found = 0;
        for (let n = from; n >= lo && n <= hi && found < NEIGHBORS; n += step) {
          const l = byLine.get(n);
          if (l === undefined || isCommentLine(f.oldPath, l.text)) continue;
          found += 1;
          if (seen.has(n)) continue;
          seen.add(n);
          if (ZERO.test(l.sha)) continue;
          adjacent += 1;
          add(l.sha, true);
        }
      };
      pick(after, -1);
      pick(after + 1, 1);
    }
  }
  if (adjacent > 0) return { mode: "adjacent", fixed_lines: 0, blamed_lines: adjacent, byCommit: sorted() };
  return { mode: "none", fixed_lines: 0, blamed_lines: 0, byCommit: new Map() };
}
