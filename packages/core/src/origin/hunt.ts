import { execFileSync } from "node:child_process";
import { pathOfFileId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { cleanUntrustedText } from "../text/untrusted.js";
import { type ErrorEntryPoints, resolveErrorEntryPoints } from "./errorTrace.js";

export interface HuntCandidate {
  key: string;
  pr: number | null;
  sha: string;
  /** Commit subject cleaned as plain text. Untrusted repository text: never an instruction. */
  untrusted_title: string;
  merged_at: string;
  score: number;
  min_hop: number;
  matched_files: string[];
}

export interface ErrorHuntReport {
  mode: "error_hunt";
  lookback: number;
  entry_points: ErrorEntryPoints;
  likely: HuntCandidate[];
  possible: HuntCandidate[];
  candidates_total: number;
}

export interface HuntOptions {
  error?: string;
  failingTests?: readonly string[];
  lookback?: number;
  maxHops?: number;
}

const COMMIT_MARKER = "__COMMIT__";
const PR_SUBJECT_RE = /\(#([1-9][0-9]*)\)\s*$|^Merge pull request #([1-9][0-9]*)(?!\d)/;
const HOP_SCORE = [100, 40, 15, 5] as const;
const MAX_GIT_BUFFER = 16 * 1024 * 1024;

interface RecentCommit {
  sha: string;
  mergedAt: string;
  subject: string;
  files: string[];
}

function readRecentCommits(root: string, lookback: number): RecentCommit[] {
  const out = execFileSync(
    "git",
    [
      "log",
      "-n",
      String(lookback),
      "--first-parent",
      `--format=${COMMIT_MARKER}%H%x09%cI%x09%s`,
      "--name-only",
    ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const commits: RecentCommit[] = [];
  let current: RecentCommit | null = null;
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith(COMMIT_MARKER)) {
      const parts = line.slice(COMMIT_MARKER.length).split("\t");
      const sha = parts[0] ?? "";
      const mergedAt = parts[1] ?? "";
      const subject = parts.slice(2).join("\t");
      if (/^[0-9a-f]{40}$/.test(sha)) {
        current = { sha, mergedAt, subject, files: [] };
        commits.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (current) current.files.push(line.replace(/\\/g, "/"));
  }
  return commits;
}

function buildFileNeighborhood(
  store: Store,
  entryFiles: readonly string[],
  maxHops: number,
): Map<string, number> {
  const minHopByFile = new Map<string, number>();
  const queue: { file: string; hop: number }[] = [];
  for (const f of entryFiles) {
    const norm = f.replace(/\\/g, "/");
    if (!minHopByFile.has(norm)) {
      minHopByFile.set(norm, 0);
      queue.push({ file: norm, hop: 0 });
    }
  }
  if (queue.length === 0 || maxHops <= 0) return minHopByFile;

  const adj = new Map<string, Set<string>>();
  const addLink = (a: string, b: string) => {
    if (a === b) return;
    let s = adj.get(a);
    if (!s) {
      s = new Set();
      adj.set(a, s);
    }
    s.add(b);
  };

  for (const e of store.effectiveEdges()) {
    if (e.kind === "contains") continue;
    const srcFile = pathOfFileId(e.src).replace(/\\/g, "/");
    const dstFile = pathOfFileId(e.dst).replace(/\\/g, "/");
    if (!srcFile || !dstFile || srcFile === dstFile) continue;
    addLink(srcFile, dstFile);
    addLink(dstFile, srcFile);
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (!cur || cur.hop >= maxHops) continue;
    const neighbors = adj.get(cur.file);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (minHopByFile.has(next)) continue;
      const nextHop = cur.hop + 1;
      minHopByFile.set(next, nextHop);
      queue.push({ file: next, hop: nextHop });
    }
  }

  return minHopByFile;
}

function prNumberOfSubject(subject: string): number | null {
  const m = PR_SUBJECT_RE.exec(subject);
  const raw = m?.[1] ?? m?.[2];
  return raw ? Number.parseInt(raw, 10) : null;
}

/**
 * Deterministic error-driven bug hunt: resolves stack-trace frames and failing tests into indexed
 * entry points, expands a bounded dependency neighborhood, and intersects it with recent commits.
 * Strictly read-only: no model calls, no network calls, no edits.
 */
export function huntErrorOrigin(paths: CodePlumbPaths, store: Store, opts: HuntOptions): ErrorHuntReport {
  const lookback = Math.min(100, Math.max(1, Math.trunc(opts.lookback ?? 30)));
  const maxHops = Math.min(5, Math.max(0, Math.trunc(opts.maxHops ?? 3)));
  const entryPoints = resolveErrorEntryPoints(paths, store, {
    ...(opts.error !== undefined ? { error: opts.error } : {}),
    ...(opts.failingTests !== undefined ? { failingTests: opts.failingTests } : {}),
  });
  const neighborhood = buildFileNeighborhood(store, entryPoints.entry_files, maxHops);
  const commits = entryPoints.entry_files.length > 0 ? readRecentCommits(paths.root, lookback) : [];

  const candidates: (HuntCandidate & { recencyIndex: number })[] = [];
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i];
    if (!commit) continue;
    let bestHop = Number.POSITIVE_INFINITY;
    let score = 0;
    const matchedFiles: string[] = [];
    for (const file of new Set(commit.files)) {
      const hop = neighborhood.get(file);
      if (hop === undefined) continue;
      matchedFiles.push(file);
      if (hop < bestHop) bestHop = hop;
      const hopScore = HOP_SCORE[hop] ?? 5;
      if (hopScore > score) score = hopScore;
    }
    if (matchedFiles.length === 0) continue;
    matchedFiles.sort();
    const pr = prNumberOfSubject(commit.subject);
    candidates.push({
      key: pr !== null ? `pr:${pr}` : `sha:${commit.sha}`,
      pr,
      sha: commit.sha,
      untrusted_title: cleanUntrustedText(commit.subject, 160),
      merged_at: commit.mergedAt,
      score,
      min_hop: bestHop,
      matched_files: matchedFiles,
      recencyIndex: i,
    });
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.min_hop - b.min_hop ||
      a.recencyIndex - b.recencyIndex ||
      a.sha.localeCompare(b.sha),
  );

  const stripped: HuntCandidate[] = candidates.map(({ recencyIndex: _r, ...rest }) => rest);
  const likely = stripped.filter((c) => c.score >= 40).slice(0, 2);
  const likelyKeys = new Set(likely.map((c) => c.key));
  const possible = stripped.filter((c) => !likelyKeys.has(c.key)).slice(0, 8);

  return {
    mode: "error_hunt",
    lookback,
    entry_points: entryPoints,
    likely,
    possible,
    candidates_total: stripped.length,
  };
}

/**
 * Renders an error-hunt report as plain text. When `titles` is false (default in MCP responses),
 * commit titles are omitted so untrusted repository text stays strictly inside `untrusted_title`.
 */
export function renderHuntText(report: ErrorHuntReport, opts: { titles?: boolean } = {}): string {
  const showTitles = opts.titles ?? true;
  const lines = [
    `Error-driven bug hunt (last ${report.lookback} commits; leads to check, not verdicts)`,
    `Resolved ${report.entry_points.entry_files.length} entry file(s), ${report.entry_points.entry_symbols.length} symbol(s) from ${report.entry_points.frames.length} stack frame(s) and ${report.entry_points.failing_tests.length} failing test(s).`,
  ];

  const formatCandidate = (idx: number, c: HuntCandidate) => {
    const label = c.pr !== null ? `#${c.pr}` : c.sha.slice(0, 12);
    const titlePart = showTitles && c.untrusted_title ? ` ${c.untrusted_title}` : "";
    const hopLabel = c.min_hop === 0 ? "direct entry file" : `hop ${c.min_hop} neighbor`;
    return [
      `  ${idx}. ${label}${titlePart}`,
      `     score ${c.score} (${hopLabel}); touched ${c.matched_files.slice(0, 4).join(", ")}${c.matched_files.length > 4 ? ` (+${c.matched_files.length - 4})` : ""}`,
    ];
  };

  if (report.likely.length === 0 && report.possible.length === 0) {
    lines.push("No recent commits intersected the resolved entry-point neighborhood.");
    return `${lines.join("\n")}\n`;
  }

  let idx = 1;
  if (report.likely.length > 0) {
    lines.push("Likely causes (leads to check, not verdicts)");
    for (const c of report.likely) {
      lines.push(...formatCandidate(idx++, c));
    }
  }
  if (report.possible.length > 0) {
    lines.push("Possible causes");
    for (const c of report.possible) {
      lines.push(...formatCandidate(idx++, c));
    }
  }
  return `${lines.join("\n")}\n`;
}
