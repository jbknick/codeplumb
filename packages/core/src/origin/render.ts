import {
  type BugOriginExplanation,
  type BugOriginReport,
  type Candidate,
  canonicalReportJson,
} from "@codeplumb/protocol";

/** How many candidates the text lists before it offers `--all` (Likely and Possible together). */
const SHOWN = 9;
const TITLE_MAX = 80;

/**
 * Text that is safe to print on one line of a terminal. Escape sequences (CSI, OSC and the two-character forms) are
 * removed whole; every other control character, line separator and tab becomes a space; characters that reorder or hide
 * text (bidirectional overrides and isolates, zero-width characters, the byte order mark) are removed; runs of white
 * space collapse to one space and the ends are trimmed. Names, paths and titles come from git history and the working
 * tree, so every one of them goes through this before it is printed.
 */
export function plainText(text: string): string {
  return (
    text
      // OSC (up to BEL or ST), CSI, and two-character escape sequences.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences is the point
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: same
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: same
      .replace(/\u001b[@-Z\\-_]?/g, "")
      // Format characters (bidirectional overrides and isolates, zero-width characters, the byte order mark) are removed.
      .replace(/\p{Cf}/gu, "")
      // Other control characters and line or paragraph separators become spaces.
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** A title for one line: plain, at most 80 characters, `...` when cut (never in the middle of a surrogate pair). */
function titleText(raw: string): string {
  const t = plainText(raw);
  const chars = [...t];
  return chars.length <= TITLE_MAX ? t : `${chars.slice(0, TITLE_MAX - 3).join("")}...`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const short = (sha: string): string => sha.slice(0, 7);
const day = (iso: string): string => iso.slice(0, 10);

function header(r: BugOriginReport): string {
  const { fix } = r;
  if (fix.kind === "pr") return `Bug origin for PR #${fix.pr} (${short(fix.base)}..${short(fix.head ?? "")})`;
  if (fix.kind === "range") return `Bug origin for range ${short(fix.base)}..${short(fix.head ?? "")}`;
  return `Bug origin for the working tree (against ${short(fix.base)})`;
}

function summary(r: BugOriginReport): string {
  const files = r.targets.length > 0 ? new Set(r.targets.map((t) => t.path)).size : r.target_files.length;
  const fixed = `Fixed ${plural(r.targets_total, "function", "functions")} in ${plural(files, "file", "files")}`;
  const { mode, fixed_lines: fixedLines, blamed_lines: blamed } = r.blame;
  if (mode === "none") return `${fixed}; no earlier lines could be blamed.`;
  if (mode === "adjacent")
    return `${fixed}; the fix only adds code, so blame covers ${plural(blamed, "line", "lines")} around it.`;
  return `${fixed}; blame covers ${blamed} of ${plural(fixedLines, "changed line", "changed lines")}.`;
}

function percent(share: number, lines: number): string {
  const p = Math.round(share * 100);
  return p === 0 && lines > 0 ? "<1%" : `${p}%`;
}

function evidence(c: Candidate, adjacentMode: boolean): string {
  const parts: string[] = [];
  if (c.blame !== null)
    parts.push(
      `last wrote ${percent(c.blame.share, c.blame.lines)} of the ${adjacentMode ? "lines around the fix" : "fixed lines"}`,
    );
  const name = c.via[0] === undefined ? "" : plainText(c.via[0].name);
  const hop = c.hop ?? 0;
  if (c.match === "changed")
    parts.push(name === "" ? "edited the fixed function" : `edited the fixed function ${name}`);
  else if (c.match === "direct")
    parts.push(`edited code ${name === "" ? "the fix" : name} calls (1 step away)`);
  else if (c.match === "potential")
    parts.push(`edited code ${name === "" ? "the fix" : name} depends on (${hop} steps away)`);
  else if (c.match === "file") parts.push("edited a file the fix changed");
  return parts.join("; ");
}

function label(c: Candidate, titles: boolean): string {
  const id = c.pr === null ? `commit ${short(c.sha)}` : `#${c.pr}`;
  const title = titles ? titleText(c.untrusted_title) : "";
  return title === "" ? id : `${id} ${title}`;
}

/** Whole UTC calendar days from the date of `from` to the date of `to`. */
function calendarDays(from: string, to: string): number {
  return Math.round((Date.parse(`${day(to)}T00:00:00Z`) - Date.parse(`${day(from)}T00:00:00Z`)) / 86_400_000);
}

function merged(c: Candidate, fixDate: string): string {
  const days = calendarDays(c.merged_at, fixDate);
  if (days < 0) return `merged ${day(c.merged_at)}`;
  const when = days === 0 ? "the same day as the fix" : `${plural(days, "day", "days")} before the fix`;
  return `merged ${day(c.merged_at)}, ${when}`;
}

export interface RenderOptions {
  /** List every possible cause, not only the first few. */
  all: boolean;
  /** Wording a model wrote for this report and `checkExplanation` accepted: a summary, a why and a next step, caveats. */
  explanation?: BugOriginExplanation;
  /** Print the title of each candidate (default true). Off, a candidate is named by its number or commit only. */
  titles?: boolean;
}

/**
 * The report as plain text: no I/O, no color, no clock. Every untrusted field (titles, names, paths) is made safe for a
 * terminal. Likely causes get three lines each, possible causes one; the list shows the first nine candidates unless
 * `all` is set. With an `explanation`, its summary follows the first line, a candidate it has an entry for gets a `why`
 * and a `next` line, and the caveats close the text; the explanation is plain text on one line per field.
 */
export function renderOriginText(report: BugOriginReport, opts: RenderOptions): string {
  const adjacent = report.blame.mode === "adjacent";
  const titles = opts.titles !== false;
  const expl = opts.explanation;
  const entries = new Map((expl?.entries ?? []).map((e) => [e.key, e]));
  const explained = (c: Candidate, indent: string): string[] => {
    const e = entries.get(c.key);
    return e === undefined
      ? []
      : [`${indent}why: ${plainText(e.why)}`, `${indent}next: ${plainText(e.next_step)}`];
  };
  const out: string[] = [header(report)];
  if (expl !== undefined) out.push(`Summary: ${plainText(expl.summary)}`);
  out.push(summary(report), "");
  let n = 0;
  if (report.no_likely_reason !== null) {
    out.push("No likely cause found.");
    // The report has no separate reason for a fix with no code in it: no function, no file and no changed line left
    // after tests and generated files are set aside.
    const noCode =
      report.targets_total === 0 && report.target_files.length === 0 && report.blame.fixed_lines === 0;
    out.push(
      report.no_likely_reason === "weak_evidence"
        ? "Only weak evidence was found; the list below is context."
        : noCode
          ? "The fix changed no existing code (it only added files, or touched only tests or generated files), so there is nothing to trace back."
          : "No earlier change touched the fixed code.",
    );
  } else {
    out.push("Likely causes (leads to check, not verdicts)");
    for (const c of report.likely) {
      n += 1;
      out.push(`  ${n}. ${label(c, titles)}`);
      out.push(`     ${evidence(c, adjacent)}`);
      out.push(`     ${merged(c, report.fix.date)}`);
      out.push(...explained(c, "     "));
    }
  }
  if (report.possible.length > 0) {
    const room = opts.all ? report.possible.length : Math.max(0, SHOWN - report.likely.length);
    const shown = report.possible.slice(0, room);
    out.push("", "Possible causes");
    for (const c of shown) {
      n += 1;
      out.push(`  ${n}. ${label(c, titles)}   ${evidence(c, adjacent)}`);
      out.push(...explained(c, "     "));
    }
    const more = report.possible.length - shown.length;
    if (more > 0) out.push(`  +${more} more (--all)`);
  }
  const notes: string[] = [];
  if (report.limits.history_skipped > 0)
    notes.push(
      `Note: ${plural(report.limits.history_skipped, "history lookup was", "history lookups were")} skipped (time limit or a git error); the list may be incomplete.`,
    );
  if (report.truncated)
    notes.push("Note: more candidates or evidence exist than are shown (the report is capped).");
  if (notes.length > 0) out.push("", ...notes);
  if (report.context !== null)
    out.push(
      "",
      `Potentially affected by this fix: ${plural(report.context.direct, "direct consumer", "direct consumers")}, ${report.context.potential} more within three steps (context, not causes).`,
    );
  if (expl !== undefined && expl.caveats.length > 0)
    out.push("", ...expl.caveats.map((c) => `Caveat: ${plainText(c)}`));
  return `${out.join("\n")}\n`;
}

/** The report as JSON: the canonical key order, two-space indent, a trailing newline. The same report gives the same bytes. */
export function renderOriginJson(report: BugOriginReport): string {
  return `${JSON.stringify(JSON.parse(canonicalReportJson(report)), null, 2)}\n`;
}
