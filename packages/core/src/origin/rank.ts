import { type BugOriginReport, type Candidate, canonicalReportJson } from "@codeplumb/protocol";

/** Most candidates a report lists: 2 likely and 28 possible. */
export const MAX_LIKELY = 2;
export const MAX_POSSIBLE = 28;
/** Largest serialized report, in UTF-8 bytes of its canonical JSON. */
export const MAX_REPORT_BYTES = 32768;

export interface RankResult {
  /** 0 to 2 candidates, best first. */
  likely: Candidate[];
  /** 0 to 28 candidates, in sort order. */
  possible: Candidate[];
  /** How many candidates were given, before any were cut. */
  candidates_total: number;
  /** True when the 28-entry cap cut candidates. `capReport` applies the byte cap. */
  truncated: boolean;
  no_likely_reason: "no_candidates" | "weak_evidence" | null;
}

const MATCH_RANK = { changed: 0, direct: 1, potential: 2, file: 3 } as const;

const matchRank = (c: Candidate): number => (c.match === null ? 4 : MATCH_RANK[c.match]);
const share = (c: Candidate): number => c.blame?.share ?? 0;

/** Ascending order of two numbers, `null` last. */
function nullLast(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The order of two candidates; negative when `a` comes first. Keys, in turn:
 * 1. blame share, higher first (no blame counts as 0);
 * 2. match: changed, direct, potential, file, none;
 * 3. hop, lower first, none last;
 * 4. merge time, newer first;
 * 5. pull request number, lower first, none last;
 * 6. sha, plain string order;
 * then the key, which only matters for input the schema would reject (two candidates with one sha).
 * Merge times are whole-second UTC strings with a `Z` (the report schema enforces it), so string order is time order.
 */
export function compareCandidates(a: Candidate, b: Candidate): number {
  const byShare = share(b) - share(a);
  if (byShare !== 0) return byShare;
  const byMatch = matchRank(a) - matchRank(b);
  if (byMatch !== 0) return byMatch;
  const byHop = nullLast(a.hop, b.hop);
  if (byHop !== 0) return byHop;
  const byTime = compareText(b.merged_at, a.merged_at);
  if (byTime !== 0) return byTime;
  const byPr = nullLast(a.pr, b.pr);
  if (byPr !== 0) return byPr;
  const bySha = compareText(a.sha, b.sha);
  return bySha !== 0 ? bySha : compareText(a.key, b.key);
}

/** A likely cause needs evidence of its own: blamed lines, or a change to the fixed function or file. */
function qualifiesAsLikely(c: Candidate): boolean {
  return (c.blame !== null && c.blame.lines > 0) || c.match === "changed" || c.match === "file";
}

/**
 * Orders candidate causes and splits them into likely and possible. The two best candidates are likely when they
 * qualify; one that does not goes to possible, so nothing is called likely on position alone. Pure: no clock, no
 * randomness, no input mutation, and any permutation of the input gives the same result. Throws on a repeated key.
 */
export function rankCandidates(candidates: readonly Candidate[]): RankResult {
  const keys = new Set<string>();
  for (const c of candidates) {
    if (keys.has(c.key)) throw new Error(`duplicate candidate key: ${c.key}`);
    keys.add(c.key);
  }
  const sorted = [...candidates].sort(compareCandidates);
  const likely: Candidate[] = [];
  const rest: Candidate[] = [];
  sorted.forEach((c, i) => {
    if (i < MAX_LIKELY && qualifiesAsLikely(c)) likely.push(c);
    else rest.push(c);
  });
  const possible = rest.slice(0, MAX_POSSIBLE);
  return {
    likely,
    possible,
    candidates_total: candidates.length,
    truncated: possible.length < rest.length,
    no_likely_reason: likely.length > 0 ? null : candidates.length === 0 ? "no_candidates" : "weak_evidence",
  };
}

const byteLength = (report: BugOriginReport): number =>
  new TextEncoder().encode(canonicalReportJson(report)).length;

type Trim = (r: BugOriginReport) => BugOriginReport | null;

/** One cut each, in the order they are tried: possible causes, target files, then targets. */
const TRIMS: readonly Trim[] = [
  (r) => (r.possible.length > 0 ? { ...r, possible: r.possible.slice(0, -1) } : null),
  (r) => (r.target_files.length > 0 ? { ...r, target_files: r.target_files.slice(0, -1) } : null),
  (r) => (r.targets.length > 0 ? { ...r, targets: r.targets.slice(0, -1) } : null),
];
/**
 * Cuts the report, one piece at a time, until its canonical JSON is at most 32768 UTF-8 bytes, and sets `truncated`
 * when it cut anything. The cuts, in order: possible causes from the end; then `target_files` from the end; then
 * `targets` from the end (`targets_total` keeps the full count). Likely causes are never cut: what is left (two
 * candidates and the fixed fields) is bounded by the schema at about 8 KB, far below the cap, so the cap always holds. A report that already fits is
 * returned as it is. Throws for an invalid report, like `canonicalReportJson`.
 */
export function capReport(report: BugOriginReport): BugOriginReport {
  if (byteLength(report) <= MAX_REPORT_BYTES) return report;
  let capped: BugOriginReport = { ...report, truncated: true };
  while (byteLength(capped) > MAX_REPORT_BYTES) {
    let next: BugOriginReport | null = null;
    for (const trim of TRIMS) {
      next = trim(capped);
      if (next !== null) break;
    }
    if (next === null) throw new Error("report cannot be cut to the size cap");
    capped = next;
  }
  return capped;
}
