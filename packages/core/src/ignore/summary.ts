import fs from "node:fs";
import path from "node:path";
import { BUILTIN_EXCLUDES, type CodePlumbConfig, matchesAny } from "../config/index.js";
import { indexableCandidates, listRepoFiles } from "../discover/index.js";
import { cleanUntrustedText } from "../text/untrusted.js";
import { HEAD_BYTES, hasGeneratedHeader, isMinifiedName, looksMinified } from "./signals.js";

/** Directories are grouped at most this many segments deep. */
export const SUMMARY_DEPTH = 4;
/** At most this many directories, manifests and `.gitignore` lines are listed. */
export const SUMMARY_MAX_DIRS = 25;
export const SUMMARY_MAX_MANIFESTS = 20;
export const SUMMARY_MAX_GITIGNORE = 40;
/** Files whose first bytes are read per directory for the content signals. */
const SAMPLE_PER_DIR = 6;
const MANIFEST_READ_MAX = 256 * 1024;
const TEXT_MAX = 100;

export interface DirSummary {
  path: string;
  files: number;
  bytes: number;
  /** The most common extensions with their file counts (at most 3). */
  ext: Record<string, number>;
  /** `minified/sampled`, only when at least one sampled file reads as minified. */
  minified?: string;
  /** `generated/sampled`, only when at least one sampled file has a generated header. */
  generated?: string;
  /** Another listed directory holding at least half of this one's module names (a source folder and its output). */
  twin?: string;
}

export interface ManifestSummary {
  path: string;
  /** Short facts read from the file (`files`, `main`, `outDir`); plain text. */
  hints?: string[];
}

export interface TreeSummary {
  files: number;
  ignored_entries: number;
  dirs: DirSummary[];
  dirs_total: number;
  manifests: ManifestSummary[];
  gitignore: string[];
  vendor_markers: string[];
}

const clean = (s: string): string => cleanUntrustedText(s, TEXT_MAX);

const MANIFEST_NAMES = new Set([
  "package.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "deps.edn",
]);
const isManifest = (p: string): boolean => {
  const b = p.slice(p.lastIndexOf("/") + 1);
  return MANIFEST_NAMES.has(b) || b.endsWith(".csproj") || (b.startsWith("tsconfig") && b.endsWith(".json"));
};

function readText(abs: string, max: number): string | undefined {
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > max) return undefined;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

function readHead(abs: string): string | undefined {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(abs).isFile()) return undefined;
    fd = fs.openSync(abs, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The string value after `"key":` in JSON-ish text (tsconfig allows comments), by string scan, or undefined. */
function jsonStringValue(text: string, key: string): string | undefined {
  const at = text.indexOf(`"${key}"`);
  if (at < 0) return undefined;
  const colon = text.indexOf(":", at + key.length + 2);
  if (colon < 0) return undefined;
  let i = colon + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r"))
    i++;
  if (text[i] !== '"') return undefined;
  const end = text.indexOf('"', i + 1);
  return end < 0 ? undefined : text.slice(i + 1, end);
}

function manifestHints(root: string, rel: string): string[] | undefined {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  const text = readText(path.join(root, rel), MANIFEST_READ_MAX);
  if (text === undefined) return undefined;
  const hints: string[] = [];
  if (base === "package.json") {
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      if (Array.isArray(j.files))
        hints.push(
          `files: ${j.files
            .filter((f): f is string => typeof f === "string")
            .slice(0, 5)
            .join(", ")}`,
        );
      if (typeof j.main === "string") hints.push(`main: ${j.main}`);
    } catch {
      // unreadable package.json: no hints
    }
  } else if (base.startsWith("tsconfig")) {
    const out = jsonStringValue(text, "outDir");
    if (out !== undefined) hints.push(`outDir: ${out}`);
  }
  return hints.length > 0 ? hints.map(clean) : undefined;
}

const stem = (p: string): string => {
  const b = p.slice(p.lastIndexOf("/") + 1);
  const dot = b.indexOf(".");
  return dot > 0 ? b.slice(0, dot) : b;
};

/** Names that suggest build output or vendored code: such directories are listed first. */
const SUSPECT =
  /(?:^|\/)(?:dist|build|out|output|lib|public|static|assets|vendor|third_party|generated|gen|target|bin|obj|min|compiled)(?:\/|$)/;

export interface IgnoreScan {
  summary: TreeSummary;
  /** Top-level directories and the directories of manifests: what `sync` compares to find new ones. */
  dirSet: string[];
}

/**
 * The tree summary the host agent reads to propose ignores (spec section 5): per-directory counts, bytes, extension
 * mix and content signals, manifests, the root `.gitignore`, vendor markers. No source text leaves the repo; every
 * path and name is untrusted data. Reads at most 4 KB of at most 6 files per listed directory.
 */
export function scanTree(root: string, config: CodePlumbConfig): IgnoreScan {
  const applied = config.ignored ?? [];
  const candidates = indexableCandidates(root, config).filter((p) => !matchesAny(applied, p));
  const groups = new Map<string, string[]>();
  const top = new Set<string>();
  for (const p of candidates) {
    const segs = p.split("/").slice(0, -1);
    const key = segs.length === 0 ? "." : segs.slice(0, SUMMARY_DEPTH).join("/");
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
    if (segs[0] !== undefined) top.add(segs[0]);
  }

  const all = listRepoFiles(root).filter((p) => !matchesAny(BUILTIN_EXCLUDES, p));
  const manifestPaths = all.filter(isManifest).sort();
  const dirSet = new Set<string>(top);
  for (const m of manifestPaths) {
    const d = path.posix.dirname(m);
    if (d !== ".") dirSet.add(d);
  }

  const dirs: DirSummary[] = [];
  for (const [key, files] of groups) {
    const sorted = [...files].sort();
    let bytes = 0;
    const ext = new Map<string, number>();
    for (const f of sorted) {
      try {
        bytes += fs.lstatSync(path.join(root, f)).size;
      } catch {
        // deleted but tracked
      }
      const e = path.posix.extname(f) || "(none)";
      ext.set(e, (ext.get(e) ?? 0) + 1);
    }
    let min = 0;
    let gen = 0;
    let sampled = 0;
    for (const f of sorted.slice(0, SAMPLE_PER_DIR)) {
      const head = readHead(path.join(root, f));
      if (head === undefined) continue;
      sampled++;
      if (isMinifiedName(f) || looksMinified(head)) min++;
      if (hasGeneratedHeader(head)) gen++;
    }
    const d: DirSummary = {
      path: clean(key),
      files: sorted.length,
      bytes,
      ext: Object.fromEntries([...ext.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)),
    };
    if (min > 0) d.minified = `${min}/${sampled}`;
    if (gen > 0) d.generated = `${gen}/${sampled}`;
    dirs.push(d);
  }

  // Twins: a directory whose module names are at least half shared with another (different) directory.
  const names = new Map<string, Set<string>>();
  for (const [key, files] of groups) names.set(key, new Set(files.map(stem)));
  for (const d of dirs) {
    const mine = [...(names.get(d.path) ?? [])];
    if (mine.length < 2) continue;
    let best: { path: string; share: number } | undefined;
    for (const [other, set] of names) {
      if (other === d.path) continue;
      const share = mine.filter((n) => set.has(n)).length / mine.length;
      if (share >= 0.5 && (best === undefined || share > best.share)) best = { path: other, share };
    }
    if (best !== undefined) d.twin = clean(best.path);
  }

  const rank = (d: DirSummary): number =>
    (d.minified !== undefined ? 4 : 0) +
    (d.generated !== undefined ? 4 : 0) +
    (d.twin !== undefined ? 2 : 0) +
    (SUSPECT.test(`${d.path}/`) ? 3 : 0);
  dirs.sort((a, b) => rank(b) - rank(a) || b.files - a.files || (a.path < b.path ? -1 : 1));

  const gi = (readText(path.join(root, ".gitignore"), MANIFEST_READ_MAX) ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .slice(0, SUMMARY_MAX_GITIGNORE)
    .map(clean);

  const markers = all
    .filter((p) => p === "vendor/modules.txt" || p.endsWith("/vendor/modules.txt") || p.startsWith(".yarn/"))
    .map((p) => (p.startsWith(".yarn/") ? ".yarn/" : p))
    .filter((p, i, a) => a.indexOf(p) === i)
    .slice(0, 5)
    .map(clean);

  const summary: TreeSummary = {
    files: candidates.length,
    ignored_entries: applied.length,
    dirs: dirs.slice(0, SUMMARY_MAX_DIRS),
    dirs_total: dirs.length,
    manifests: manifestPaths.slice(0, SUMMARY_MAX_MANIFESTS).map((m) => {
      const hints = manifestHints(root, m);
      return hints ? { path: clean(m), hints } : { path: clean(m) };
    }),
    gitignore: gi,
    vendor_markers: markers,
  };
  return { summary, dirSet: [...dirSet].sort() };
}

const SEEN_FILE = "ignore-seen.json";

/** The directory set recorded at the last submit, or undefined when none was (a first run). Never throws. */
export function readSeenDirs(dataDir: string): string[] | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, SEEN_FILE), "utf8")) as { dirs?: unknown };
    return Array.isArray(j.dirs) ? j.dirs.filter((d): d is string => typeof d === "string") : undefined;
  } catch {
    return undefined;
  }
}

export function writeSeenDirs(dataDir: string, dirs: readonly string[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, SEEN_FILE), `${JSON.stringify({ dirs })}\n`);
}

/** Directories in `now` that `seen` lacks. With no `seen` (first run) every directory is new. */
export function newDirs(seen: readonly string[] | undefined, now: readonly string[]): string[] {
  const s = new Set(seen ?? []);
  return now.filter((d) => !s.has(d));
}
