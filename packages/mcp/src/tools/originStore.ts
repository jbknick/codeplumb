import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CodePlumbPaths } from "@codeplumb/core";
import {
  type BugOriginExplanation,
  BugOriginExplanationSchema,
  type BugOriginReport,
  BugOriginReportSchema,
  canonicalReportJson,
} from "@codeplumb/protocol";
import { MAX_RESPONSE_CHARS } from "../envelope.js";

/** Most reports kept in the folder; the oldest (by modification time) go first. */
export const MAX_STORED_REPORTS = 50;

const REPORT_FILE = /^([0-9a-f]{64})\.json$/;
const EXPLAINED_SUFFIX = ".explained.json";

const dirOf = (paths: CodePlumbPaths): string => join(paths.dataDir, "origins");
const reportFile = (paths: CodePlumbPaths, id: string): string => join(dirOf(paths), `${id}.json`);
const explainedFile = (paths: CodePlumbPaths, id: string): string =>
  join(dirOf(paths), `${id}${EXPLAINED_SUFFIX}`);

/** A temporary file this old belongs to a write that died. */
const STALE_TMP_MS = 60 * 60 * 1000;
const TMP_FILE = /\.tmp$/;

/** Removes `.tmp` files older than an hour from the folder (leftovers of a write that was killed). */
function sweepTmp(dir: string): void {
  const limit = Date.now() - STALE_TMP_MS;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!TMP_FILE.test(name)) continue;
    try {
      if (statSync(join(dir, name)).mtimeMs < limit) rmSync(join(dir, name), { force: true });
    } catch {
      // removed by another process between the listing and the stat
    }
  }
}

/** A file that appears whole or not at all: written beside the target, then renamed over it. */
function writeAtomic(file: string, text: string): void {
  sweepTmp(dirname(file));
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Deletes the oldest reports (and their explained files) until at most `MAX_STORED_REPORTS` remain. */
function prune(paths: CodePlumbPaths): void {
  const dir = dirOf(paths);
  const reports: { id: string; mtime: number }[] = [];
  for (const name of readdirSync(dir)) {
    const m = REPORT_FILE.exec(name);
    if (m === null) continue;
    try {
      reports.push({ id: m[1] as string, mtime: statSync(join(dir, name)).mtimeMs });
    } catch {
      // removed by another process between the listing and the stat
    }
  }
  reports.sort((a, b) => a.mtime - b.mtime || (a.id < b.id ? -1 : 1));
  for (const old of reports.slice(0, Math.max(0, reports.length - MAX_STORED_REPORTS))) {
    rmSync(reportFile(paths, old.id), { force: true });
    rmSync(explainedFile(paths, old.id), { force: true });
  }
}

/**
 * Keeps the report in `<data>/origins/<id>.json` as its canonical JSON. A file that already holds the id is left as it
 * is (it has the same bytes) but its modification time is renewed, so a report in use is not the next one pruned; then
 * the folder is pruned to `MAX_STORED_REPORTS`.
 */
export function storeReport(paths: CodePlumbPaths, id: string, report: BugOriginReport): void {
  mkdirSync(dirOf(paths), { recursive: true, mode: 0o700 });
  const file = reportFile(paths, id);
  try {
    statSync(file);
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    writeAtomic(file, `${canonicalReportJson(report)}\n`);
  }
  prune(paths);
}

/** The stored report for `id`, or `undefined` when there is none or the file does not hold a report. */
export function loadReport(paths: CodePlumbPaths, id: string): BugOriginReport | undefined {
  try {
    const parsed = BugOriginReportSchema.safeParse(JSON.parse(readFileSync(reportFile(paths, id), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The stored report with its explanation (`<id>.explained.json`), or `undefined` when there is none or it is not valid. */
export function loadExplained(
  paths: CodePlumbPaths,
  id: string,
): { report: BugOriginReport; explanation: BugOriginExplanation } | undefined {
  try {
    const raw = JSON.parse(readFileSync(explainedFile(paths, id), "utf8")) as Record<string, unknown>;
    const report = BugOriginReportSchema.safeParse(raw.report);
    const explanation = BugOriginExplanationSchema.safeParse(raw.explanation);
    return report.success && explanation.success
      ? { report: report.data, explanation: explanation.data }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Writes `<data>/origins/<id>.explained.json` (`{ report, explanation }`); a second call for the same id replaces it. */
export function storeExplained(
  paths: CodePlumbPaths,
  id: string,
  report: BugOriginReport,
  explanation: BugOriginExplanation,
): void {
  mkdirSync(dirOf(paths), { recursive: true, mode: 0o700 });
  writeAtomic(
    explainedFile(paths, id),
    `${JSON.stringify({ report: JSON.parse(canonicalReportJson(report)), explanation })}\n`,
  );
}

const size = (v: unknown): number => JSON.stringify(v).length;
const CANDIDATE_LINE = /^ {2}\d+\. /;
const SECTION_LINE = /^(Possible causes|Likely causes.*)$/;
const CUT_NOTE = "Note: the list is shortened here; report_id names the full report.";

/**
 * `text` cut so that its JSON string form is at most `budget` characters, at a candidate boundary: whole candidates
 * stay, a trailing section heading or blank line goes, and a note says it was cut. `undefined` when even the first
 * lines do not fit. A text that fits is returned as it is.
 */
export function cutText(text: string, budget: number): { text: string; cut: boolean } | undefined {
  if (size(text) <= budget) return { text, cut: false };
  const lines = text.split("\n");
  const starts = lines.flatMap((l, i) => (CANDIDATE_LINE.test(l) ? [i] : []));
  // A cut point is the start of a candidate: the candidates before it stay whole. Longest list first.
  const points = starts.length > 0 ? [...starts].reverse() : [Math.min(3, lines.length)];
  for (const end of points) {
    const kept = lines.slice(0, end);
    while (kept.length > 0) {
      const last = kept[kept.length - 1] as string;
      if (last === "" || SECTION_LINE.test(last)) kept.pop();
      else break;
    }
    const candidate = `${kept.join("\n")}\n\n${CUT_NOTE}\n`;
    if (kept.length > 0 && size(candidate) <= budget) return { text: candidate, cut: true };
  }
  return undefined;
}

/**
 * What a tool returns for a report: the full result when it fits `MAX_RESPONSE_CHARS`, else a shortened one. `notes`
 * (lines for the caller to show) ride along in every form. When even the likely causes cannot be listed in full, they
 * are kept with their keys, ranks and evidence but a short title and no `via`, so an explanation can still be written;
 * only when that does not fit either is `report_too_large_to_explain: true` returned with the counts alone.
 */
export function fitOrigin(
  id: string,
  report: BugOriginReport,
  text: string,
  notes: readonly string[] = [],
): Record<string, unknown> {
  const extra = notes.length > 0 ? { notes } : {};
  const full = { report_id: id, report, text, ...extra };
  if (size(full) <= MAX_RESPONSE_CHARS) return full;
  const base = {
    v: report.v,
    fix: report.fix,
    blame: report.blame,
    targets_total: report.targets_total,
    likely: report.likely,
    candidates_total: report.candidates_total,
    truncated: report.truncated,
    no_likely_reason: report.no_likely_reason,
    context: report.context,
    limits: report.limits,
  };
  const compact = report.likely.map((c) => ({
    ...c,
    untrusted_title: c.untrusted_title.slice(0, 60),
    via: [],
  }));
  const stages = [
    ...[3, 2, 1, 0].map((shown) => ({ likely: report.likely, possible: report.possible.slice(0, shown) })),
    { likely: compact, possible: [] },
  ];
  for (const stage of stages) {
    const part = { ...base, ...stage };
    const head = { report_id: id, report: part, report_truncated: true, text: "", ...extra };
    const cut = cutText(text, MAX_RESPONSE_CHARS - size(head) + 2);
    if (cut !== undefined) return { ...head, text: cut.text };
  }
  // Nothing fits with a list: the counts and the first line of the text, and a marker the skill handles.
  return {
    report_id: id,
    report: { ...base, fix: { ...report.fix, untrusted_title: null }, likely: [], possible: [] },
    report_truncated: true,
    report_too_large_to_explain: true,
    text: `${text.split("\n", 1)[0]}\n`,
    ...extra,
  };
}
