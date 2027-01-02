import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_EXCLUDES, type CodePlumbConfig, matchesAny } from "../config/index.js";
import { HEAD_BYTES, hasGeneratedHeader, isMinifiedName, looksMinified } from "../ignore/signals.js";
import { languageOfPath } from "../lang/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { WorkspaceRecord } from "../types.js";
import { workspaceForPath } from "../workspace/index.js";

export interface DiscoveredFile {
  path: string;
  workspaceId: string;
  size: number;
  mtimeMs: number;
}

/** Files larger than this are skipped (issue #12 step 5). */
export const MAX_FILE_BYTES = 1024 * 1024;
/** The count last reported for a root in this process. */
const warnedTooLarge = new Map<string, number>();

/**
 * Sensitive path patterns (spec section 5). Matched by path only, never by content.
 * Exported so the MCP server and hooks reuse the same list.
 * Data-only patterns (`credentials*`, `secrets*`) apply to non-source files so code like `secrets.ts` is indexed.
 */
export const SENSITIVE_PATTERNS: readonly string[] = [
  ".env*",
  "*.pem",
  "*.key",
  "*.p12",
  "id_rsa*",
  ".npmrc",
  "credentials*",
  "secrets*",
  "*.tfvars",
];

const DATA_ONLY_SENSITIVE_PATTERNS: readonly string[] = ["credentials*", "secrets*"];
const ALWAYS_SENSITIVE_PATTERNS: readonly string[] = SENSITIVE_PATTERNS.filter(
  (p) => !DATA_ONLY_SENSITIVE_PATTERNS.includes(p),
);
const SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|go|java|py|cs|rs|cljc?|cljs|rb|php|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|scala|exs?|vue|svelte)$/i;

function isSourcePath(normalizedPath: string): boolean {
  return languageOfPath(normalizedPath) !== undefined || SOURCE_EXT_RE.test(normalizedPath);
}

/**
 * Normalize to a clean repo-relative POSIX path, or null when the path is empty, absolute,
 * has a drive letter, or escapes the repo root via `..`.
 */
function safeNormalize(repoRelPath: string): string | null {
  const slashed = repoRelPath.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const p = path.posix.normalize(slashed);
  if (p === "." || p === ".." || p.startsWith("../") || p.startsWith("/")) return null;
  return p;
}

function normalize(repoRelPath: string): string {
  return safeNormalize(repoRelPath) ?? repoRelPath.replace(/\\/g, "/");
}

/** Path-only sensitivity check: basename and full path (and each directory segment). Never reads the file. */
export function isSensitive(repoRelPath: string): boolean {
  const norm = normalize(repoRelPath);
  if (matchesAny(ALWAYS_SENSITIVE_PATTERNS, norm, true)) return true;
  if (isSourcePath(norm)) return false;
  return matchesAny(DATA_ONLY_SENSITIVE_PATTERNS, norm, true);
}

/**
 * Path-only indexability: extension, built-in excludes, sensitive files, user excludes, minified names and the globs of
 * `.codeplumb/ignore.json`.
 * `discoverFiles` additionally applies filesystem rules (nested git dirs, size).
 */
export function isIndexable(repoRelPath: string, config: CodePlumbConfig): boolean {
  return passesPathRules(repoRelPath, config) && !isMinifiedName(normalize(repoRelPath));
}

/** True when the minified name is the only path rule that keeps this file out. */
export function skippedByName(repoRelPath: string, config: CodePlumbConfig): boolean {
  return passesPathRules(repoRelPath, config) && isMinifiedName(normalize(repoRelPath));
}

/** Every path rule of `isIndexable` but the minified name. */
function passesPathRules(repoRelPath: string, config: CodePlumbConfig): boolean {
  const p = safeNormalize(repoRelPath);
  if (p === null) return false;
  const mod = languageOfPath(p); // file rules of the language modules
  if (mod === undefined || mod.skipPath?.(p)) return false;
  if (isSensitive(p)) return false;
  if (matchesAny(BUILTIN_EXCLUDES, p)) return false;
  if (matchesAny(config.exclude, p)) return false;
  if (config.ignored !== undefined && matchesAny(config.ignored, p)) return false;
  return true;
}

/**
 * Repo-relative paths git knows that pass the path rules with no ignore.json applied: the set an ignore list is
 * measured against (the 60% check). Never opens file contents.
 */
export function indexableCandidates(root: string, config: CodePlumbConfig): string[] {
  const { ignored: _ignored, ...bare } = config;
  return listRepoFiles(root).filter((p) => isIndexable(p, bare));
}

/** The first `HEAD_BYTES` of a file as text, or undefined when it cannot be read. */
function readHead(abs: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(abs, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.toString("utf8", 0, n);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Content signals (spec section 5): the head check of the file's language, for a language that has one (TypeScript). */
function skippedByContent(root: string, rel: string): boolean {
  const check = languageOfPath(rel)?.skipHead;
  if (check === undefined) return false;
  const head = readHead(path.join(root, rel));
  return head !== undefined && check(head);
}

/** Why discovery leaves a file that passes the path rules unparsed. */
export type DiscoverySkip = "symlink" | "too-large" | "generated-header" | "minified";

/** The content signals `head` shows, for a language that has a head check; empty when discovery would keep the file. */
function contentReasons(rel: string, head: string): DiscoverySkip[] {
  if (languageOfPath(rel)?.skipHead?.(head) !== true) return [];
  const out: DiscoverySkip[] = [];
  if (hasGeneratedHeader(head)) out.push("generated-header");
  if (looksMinified(head)) out.push("minified");
  return out;
}

/** Every reason discovery would skip a file of this path holding `text`, the one it acts on first. */
export function skipReasonsOfText(rel: string, text: string): DiscoverySkip[] {
  // No character is shorter than one byte, so the first HEAD_BYTES characters cover the first HEAD_BYTES bytes.
  const head = Buffer.from(text.slice(0, HEAD_BYTES), "utf8").toString("utf8", 0, HEAD_BYTES);
  const content = contentReasons(rel, head);
  return Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES ? ["too-large", ...content] : content;
}

/** Why discovery would skip a file of this path holding `text`, or undefined. */
export function skipReasonOfText(rel: string, text: string): DiscoverySkip | undefined {
  return skipReasonsOfText(rel, text)[0];
}

/**
 * The directory rule of discovery: for a repo-relative directory ("" is the root), the outermost of it and its
 * ancestors that discovery does not enter (a symbolic link, one that resolves outside the root, or one that cannot be
 * read), or undefined. Answers are cached.
 */
function directoryRule(root: string): (dir: string) => string | undefined {
  let realRoot: string | undefined;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = undefined;
  }
  const cache = new Map<string, string | undefined>([["", undefined]]);
  const check = (dir: string): string | undefined => {
    if (cache.has(dir)) return cache.get(dir);
    const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    let out = check(parent);
    if (out === undefined) {
      let ok = false;
      try {
        const abs = path.join(root, dir);
        if (!fs.lstatSync(abs).isSymbolicLink()) {
          const real = fs.realpathSync(abs);
          ok = real === realRoot || real.startsWith(realRoot + path.sep);
        }
      } catch {
        ok = false;
      }
      if (!ok) out = dir;
    }
    cache.set(dir, out);
    return out;
  };
  return check;
}

const parentOf = (rel: string): string => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

/**
 * The symbolic link discovery stops at on the way to `rel`: a directory above it, or `rel` itself. Undefined when there
 * is none, or nothing is there.
 */
export function symlinkOf(root: string, rel: string): string | undefined {
  try {
    const st = fs.lstatSync(path.join(root, rel));
    return directoryRule(root)(parentOf(rel)) ?? (st.isSymbolicLink() ? rel : undefined);
  } catch {
    return undefined;
  }
}

/** Why discovery would skip the file on disk (the path rules are `isIndexable`'s), or undefined. */
export function skipReasonOfFile(root: string, rel: string): DiscoverySkip | undefined {
  const abs = path.join(root, rel);
  if (symlinkOf(root, rel) !== undefined) return "symlink";
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return undefined;
    if (st.size > MAX_FILE_BYTES) return "too-large";
  } catch {
    return undefined;
  }
  const head = readHead(abs);
  return head === undefined ? undefined : contentReasons(rel, head)[0];
}

/** Every path git knows in the work tree (tracked, plus untracked and not ignored), unfiltered. */
export function listRepoFiles(root: string): string[] {
  return lsFiles(root, ["--cached", "--others", "--exclude-standard"]);
}

/** Every path in git's index, unfiltered. */
export function listTrackedFiles(root: string): string[] {
  return lsFiles(root, ["--cached"]);
}

function lsFiles(root: string, which: readonly string[]): string[] {
  const res = spawnSync("git", ["ls-files", "-z", ...which], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error || res.status !== 0) {
    throw new Error(`git ls-files failed in ${root}: ${res.error?.message ?? res.stderr}`);
  }
  return [...new Set(res.stdout.split("\0").filter((s) => s.length > 0))];
}

function createFileFilter(root: string, config: CodePlumbConfig, ws: WorkspaceRecord[]) {
  const nestedCache = new Map<string, boolean>();
  const hasGit = (dir: string): boolean => {
    let v = nestedCache.get(dir);
    if (v === undefined) {
      v = fs.existsSync(path.join(root, dir, ".git"));
      nestedCache.set(dir, v);
    }
    return v;
  };
  const inNestedRepo = (p: string): boolean => {
    const segs = p.split("/").slice(0, -1);
    for (let i = 1; i <= segs.length; i++) if (hasGit(segs.slice(0, i).join("/"))) return true;
    return false;
  };
  const rejectedDir = directoryRule(root);
  return (rel: string): { file?: DiscoveredFile; tooLarge?: boolean } => {
    if (!isIndexable(rel, config)) return {};
    if (inNestedRepo(rel)) return {};
    if (rejectedDir(parentOf(rel)) !== undefined) return {};
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(root, rel));
    } catch {
      return {}; // tracked but deleted
    }
    if (!st.isFile()) return {};
    if (st.size > MAX_FILE_BYTES) return { tooLarge: true };
    if (skippedByContent(root, rel)) return {};
    return {
      file: { path: rel, workspaceId: workspaceForPath(ws, rel).id, size: st.size, mtimeMs: st.mtimeMs },
    };
  };
}

/**
 * Checks only the given repo-relative paths using the same indexability, symlink, nested-repo, size and content-head
 * rules as `discoverFiles`, without calling `git ls-files` or scanning the rest of the repository.
 */
export function discoverTargetFiles(
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  ws: WorkspaceRecord[],
  relPaths: readonly string[],
): DiscoveredFile[] {
  const root = paths.root;
  try {
    fs.realpathSync(root);
  } catch {
    return [];
  }
  const check = createFileFilter(root, config, ws);
  const out: DiscoveredFile[] = [];
  for (const rel of relPaths) {
    const r = check(rel);
    if (r.file) out.push(r.file);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Files CodePlumb may parse, sorted by path. Opens only the first 4 KB of a source file of a language with a head check, and never a sensitive file. */
export function discoverFiles(
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  ws: WorkspaceRecord[],
): DiscoveredFile[] {
  const root = paths.root;
  // A candidate is rejected when any ancestor directory is a symlink or resolves outside the root.
  try {
    fs.realpathSync(root);
  } catch {
    return [];
  }
  const check = createFileFilter(root, config, ws);

  const out: DiscoveredFile[] = [];
  let tooLarge = 0;
  for (const rel of listRepoFiles(root)) {
    const r = check(rel);
    if (r.tooLarge) tooLarge++;
    else if (r.file) out.push(r.file);
  }
  // One command lists the files several times (indexing, recipe checks); the same count is said once.
  if (tooLarge > 0 && warnedTooLarge.get(root) !== tooLarge) {
    warnedTooLarge.set(root, tooLarge);
    process.stderr.write(`codeplumb: skipped ${tooLarge} file(s) larger than 1 MB\n`);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
