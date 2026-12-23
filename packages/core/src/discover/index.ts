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

/**
 * Sensitive path patterns (spec section 5). Matched by path only, never by content.
 * Exported so the MCP server and hooks reuse the same list.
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
  return matchesAny(SENSITIVE_PATTERNS, normalize(repoRelPath), true);
}

/**
 * Path-only indexability: extension, built-in excludes, sensitive files, user excludes, minified names and the globs of
 * `.codeplumb/ignore.json`.
 * `discoverFiles` additionally applies filesystem rules (nested git dirs, size).
 */
export function isIndexable(repoRelPath: string, config: CodePlumbConfig): boolean {
  const p = safeNormalize(repoRelPath);
  if (p === null) return false;
  const mod = languageOfPath(p); // file rules of the language modules
  if (mod === undefined || mod.skipPath?.(p)) return false;
  if (isSensitive(p)) return false;
  if (matchesAny(BUILTIN_EXCLUDES, p)) return false;
  if (matchesAny(config.exclude, p)) return false;
  if (isMinifiedName(p)) return false;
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
export type DiscoverySkip = "generated-header" | "minified" | "too-large";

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

/** Why discovery would skip the file on disk (the path rules are `isIndexable`'s), or undefined. */
export function skipReasonOfFile(root: string, rel: string): DiscoverySkip | undefined {
  const abs = path.join(root, rel);
  try {
    const st = fs.statSync(abs);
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
  const res = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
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

/** Files CodePlumb may parse, sorted by path. Opens only the first 4 KB of a source file of a language with a head check, and never a sensitive file. */
export function discoverFiles(
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  ws: WorkspaceRecord[],
): DiscoveredFile[] {
  const root = paths.root;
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

  // A candidate is rejected when any ancestor directory is a symlink or resolves outside the root.
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return [];
  }
  const dirCache = new Map<string, boolean>([["", true]]);
  const dirSafe = (dir: string): boolean => {
    const cached = dirCache.get(dir);
    if (cached !== undefined) return cached;
    let ok = false;
    const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    if (dirSafe(parent)) {
      try {
        const abs = path.join(root, dir);
        if (!fs.lstatSync(abs).isSymbolicLink()) {
          const real = fs.realpathSync(abs);
          ok = real === realRoot || real.startsWith(realRoot + path.sep);
        }
      } catch {
        ok = false;
      }
    }
    dirCache.set(dir, ok);
    return ok;
  };

  const out: DiscoveredFile[] = [];
  let tooLarge = 0;
  for (const rel of listRepoFiles(root)) {
    if (!isIndexable(rel, config)) continue;
    if (inNestedRepo(rel)) continue;
    const dir = path.posix.dirname(rel);
    if (!dirSafe(dir === "." ? "" : dir)) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(root, rel));
    } catch {
      continue; // tracked but deleted
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_FILE_BYTES) {
      tooLarge++;
      continue;
    }
    if (skippedByContent(root, rel)) continue;
    out.push({ path: rel, workspaceId: workspaceForPath(ws, rel).id, size: st.size, mtimeMs: st.mtimeMs });
  }
  if (tooLarge > 0) process.stderr.write(`codeplumb: skipped ${tooLarge} file(s) larger than 1 MB\n`);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
