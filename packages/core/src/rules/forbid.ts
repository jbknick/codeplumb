import picomatch from "picomatch";
import { RegexRunner } from "../recipe/helpers/bounded-regex.js";
import { codeColumns } from "../text/codeColumns.js";
import { PatternRunner, patternGrammar } from "./patternRunner.js";
import { type ForbidRule, forbidPattern, type JudgmentRule } from "./schema.js";

/** A line that a forbid rule matched and that the change added. `message` is repo-written text: print it through `cleanUntrustedText`. */
export interface ForbidHit {
  rule: string;
  path: string;
  line: number;
  message: string;
  /** What to use instead, when the rule says. Repo-written: print it through `cleanUntrustedText`. */
  use?: string;
}

const matchers = new Map<string, (p: string) => boolean>();
function globMatcher(glob: string): (p: string) => boolean {
  let m = matchers.get(glob);
  if (!m) {
    m = picomatch(glob, { dot: true });
    matchers.set(glob, m);
  }
  return m;
}

/** True when one of the rule's globs matches the repo-relative posix path. */
export function ruleAppliesTo(rule: { files: readonly string[] }, path: string): boolean {
  return rule.files.some((g) => globMatcher(g)(path));
}

export type DropReason = "timeout" | "invalid" | "unavailable";

/**
 * One `RegexRunner` for a whole run (a settle, a check, a pre-commit or a backtest), created only when a rule needs
 * it. A rule whose regex or pattern timed out is dropped for the rest of the run, with one log line. Call `close` in `finally`.
 */
export class ForbidRunner {
  private runner: RegexRunner | undefined;
  private patternRunner: PatternRunner | undefined;
  private readonly dropped = new Map<string, DropReason>();

  constructor(
    private readonly onLog?: (message: string) => void,
    private readonly jobBudgetMs?: number,
    private readonly runBudgetMs?: number,
    /** The startup allowance of `pattern` rules (`PATTERN_STARTUP_MS` when not given). */
    private readonly patternStartupMs?: number,
  ) {}

  get(): RegexRunner {
    this.runner ??= new RegexRunner(this.jobBudgetMs, this.runBudgetMs);
    return this.runner;
  }

  /** The runner of `pattern` rules, with budgets of the same sizes as the regex runner's. */
  patterns(): PatternRunner {
    this.patternRunner ??= new PatternRunner(this.jobBudgetMs, this.runBudgetMs, this.patternStartupMs);
    return this.patternRunner;
  }

  /** Why a rule was dropped, or undefined when it was not. */
  dropReason(id: string): DropReason | undefined {
    return this.dropped.get(id);
  }

  isDropped(id: string): boolean {
    return this.dropped.has(id);
  }

  drop(id: string, why: DropReason): void {
    if (this.dropped.has(id)) return;
    this.dropped.set(id, why);
    try {
      this.onLog?.(`forbid rule ${id.slice(0, 64)} skipped for this run (${why})`);
    } catch {
      // logging never blocks
    }
  }

  close(): void {
    this.patternRunner?.close();
    this.patternRunner = undefined;
    this.runner?.close();
    this.runner = undefined;
  }
}

/** `^` and `$` anchor to a line, not to the file: the `m` flag is always on (#391). */
function lineFlags(flags: string | undefined): string {
  const f = flags ?? "";
  return f.includes("m") ? f : `${f}m`;
}

/**
 * An `imports` rule drops a match inside a comment or a string only on a line of at most this many characters. A
 * longer line is minified or generated code, where one misread quote would hide every later import: the hit stays.
 */
export const FORBID_FILTER_MAX_LINE = 500;

/**
 * True when the text before `col` has a `/` that starts neither `//` nor `/*` and does not end `*\/` (a regex literal
 * or a division, whose quotes `codeColumns` cannot read). A line that does is not trusted to say the match is in a
 * string, so the hit stays. A line that starts with `//` or `*` is a comment line and is never suspect.
 */
function regexLooking(line: string, col: number): boolean {
  const lead = line.trimStart();
  if (lead.startsWith("//") || lead.startsWith("*")) return false;
  for (let i = 0; i < col; i++)
    if (
      line[i] === "/" &&
      line[i + 1] !== "/" &&
      line[i + 1] !== "*" &&
      line[i - 1] !== "/" &&
      line[i - 1] !== "*"
    )
      return true;
  return false;
}

interface Occurrence {
  line: number;
  text: string;
}

/** The start offset of every match of the rule in `text`. Undefined when the rule was dropped. */
function matchOffsets(
  runner: ForbidRunner,
  rule: ForbidRule,
  text: string,
  path: string,
): number[] | undefined {
  // Before `forbidPattern`: a `pattern` rule has no regex, and an empty one matches everything.
  if (rule.pattern !== undefined) {
    const grammar = patternGrammar(rule.pattern.lang, path);
    if (grammar === undefined) return [];
    const r = runner.patterns().run(rule.pattern.rule, grammar, text);
    if (r.ok) return r.matches;
    runner.drop(rule.id, r.reason);
    return undefined;
  }
  const pattern = forbidPattern(rule);
  const r = runner.get().run(pattern.regex, lineFlags(pattern.flags), text);
  if (r.ok) return r.matches.map((m) => m.index);
  runner.drop(rule.id, r.reason);
  return undefined;
}

/** Every match of the rule in `text` (an `imports` rule: only where the keyword is code), as the line of its start and the text of that line. Undefined when the rule timed out or is unusable. */
function occurrences(
  runner: ForbidRunner,
  rule: ForbidRule,
  text: string,
  path: string,
): Occurrence[] | undefined {
  const matches = matchOffsets(runner, rule, text, path);
  if (matches === undefined) return undefined;
  const lines = text.split("\n");
  const out: Occurrence[] = [];
  // Offsets of line starts, to turn a match index into a line number.
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  let codeLine = -1; // the line `columns` was computed for: a long line with many matches is scanned once
  let columns: boolean[] = [];
  for (const index of matches) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= index) lo = mid;
      else hi = mid - 1;
    }
    const full = lines[lo] ?? "";
    if (rule.imports !== undefined) {
      // An `imports` rule: the keyword must be code, not inside a comment or a string on its line (`codeColumns`).
      if (full.length <= FORBID_FILTER_MAX_LINE) {
        if (codeLine !== lo) {
          codeLine = lo;
          columns = codeColumns(full);
        }
        const col = index - (starts[lo] ?? 0);
        if (columns[col] === false && !regexLooking(full, col)) continue;
      }
    }
    out.push({ line: lo + 1, text: full.trim() });
  }
  return out;
}

/** How many uses of a forbid rule a set of files still has (`forbidUses`). */
export interface ForbidUses {
  rule: string;
  /** Matches in all files the rule's globs cover; 0 when `timedOut`. */
  uses: number;
  /** Files with at least one match; 0 when `timedOut`. */
  files: number;
  /** The rule ran out of time: `uses` and `files` mean nothing. Other rules are unaffected. */
  timedOut: boolean;
  /** Set, with `timedOut` false, when the rule could not run at all: `uses` and `files` mean nothing either. */
  skipped?: "invalid" | "unavailable";
}

/**
 * The uses each forbid rule still has in `files` (repo-relative posix paths with their text; the caller limits them to
 * indexable, non-excluded files). One pass: each file is looked at once for all rules, and only by the rules whose
 * `files` globs match it. Every form of rule goes through the same `occurrences` as the turn-end check. A rule
 * whose regex or pattern times out gets `timedOut: true` (one that cannot run, `skipped`) and no numbers, and is skipped for the rest of the run; the others go on.
 */
export function forbidUses(
  runner: ForbidRunner,
  rules: readonly ForbidRule[],
  files: Iterable<{ path: string; text: string }>,
): ForbidUses[] {
  const rows: ForbidUses[] = rules.map((rule) => ({ rule: rule.id, uses: 0, files: 0, timedOut: false }));
  for (const f of files) {
    rules.forEach((rule, i) => {
      const row = rows[i];
      if (row === undefined || row.timedOut || row.skipped || !ruleAppliesTo(rule, f.path)) return;
      const found = occurrences(runner, rule, f.text, f.path);
      if (found === undefined) {
        const why = runner.dropReason(rule.id);
        if (why === "invalid" || why === "unavailable") row.skipped = why;
        else row.timedOut = true;
        row.uses = 0;
        row.files = 0;
        return;
      }
      row.uses += found.length;
      if (found.length > 0) row.files++;
    });
  }
  return rows;
}

/**
 * Matches of one rule that `text` has and `headText` does not: per distinct line text, the count above the count at
 * HEAD (a second copy of an existing bad line counts), the later ones reported. `headText` undefined is a new file.
 * `path` (and `headPath` after a rename) picks the grammar of a `pattern` rule. Undefined when the rule was dropped.
 */
export function addedMatches(
  runner: ForbidRunner,
  rule: ForbidRule,
  text: string,
  headText: string | undefined,
  path: string,
  headPath: string = path,
): number[] | undefined {
  if (runner.isDropped(rule.id)) return undefined;
  const now = occurrences(runner, rule, text, path);
  if (now === undefined || now.length === 0) return now === undefined ? undefined : [];
  const before = headText === undefined ? [] : occurrences(runner, rule, headText, headPath);
  if (before === undefined) return undefined;
  const old = new Map<string, number>();
  for (const o of before) old.set(o.text, (old.get(o.text) ?? 0) + 1);
  const lines: number[] = [];
  for (const o of now) {
    const n = old.get(o.text) ?? 0;
    if (n > 0) old.set(o.text, n - 1);
    else lines.push(o.line);
  }
  return lines;
}

/**
 * The forbid findings of one source file: for each rule whose `files` match `path`, its matches on lines
 * the change added (see `addedMatches`). `headText` is the file at HEAD (undefined for a new file). The runner is
 * only started when a rule matches the path. A timed-out rule finds nothing and never blocks. `headPath` is the path
 * `headText` was read at, when the file was renamed: a rule counts a line as already there only when that old path is
 * also in the rule's scope (a file moved into a rule's scope has every match new for it).
 */
export function forbidFindings(
  runner: ForbidRunner,
  rules: readonly ForbidRule[],
  path: string,
  text: string,
  headText: string | undefined,
  headPath: string = path,
): ForbidHit[] {
  const out: ForbidHit[] = [];
  for (const rule of rules) {
    if (!ruleAppliesTo(rule, path)) continue;
    const before = headPath === path || ruleAppliesTo(rule, headPath) ? headText : undefined;
    const lines = addedMatches(runner, rule, text, before, path, headPath);
    for (const line of lines ?? [])
      out.push({
        rule: rule.id,
        path,
        line,
        message: rule.message,
        ...(rule.use === undefined ? {} : { use: rule.use }),
      });
  }
  return out;
}

/** The forbid and judgment rules whose globs match `path`. */
export function rulesMatching(
  rules: { forbid: readonly ForbidRule[]; judgment: readonly JudgmentRule[] },
  path: string,
): { forbid: ForbidRule[]; judgment: JudgmentRule[] } {
  return {
    forbid: rules.forbid.filter((r) => ruleAppliesTo(r, path)),
    judgment: rules.judgment.filter((r) => ruleAppliesTo(r, path)),
  };
}

/** The longest one example may take; all examples of a rule together have the run budget. */
const EXAMPLE_JOB_BUDGET_MS = 2000;
const EXAMPLE_RUN_BUDGET_MS = 10_000;
const EXAMPLE_STARTUP_MS = 10_000;

export interface ForbidExampleResult {
  /** The `bad` examples that did not match and the `good` ones that did. */
  failed: { kind: "bad" | "good"; example: string }[];
  /** Set when the examples could not all be run: `failed` is then partial. */
  error?: DropReason;
}

/** Runs a `pattern` rule's examples: every `bad` must match and no `good` may. Another rule has no examples. */
export function checkForbidExamples(rule: ForbidRule): ForbidExampleResult {
  const out: ForbidExampleResult = { failed: [] };
  const pattern = rule.pattern;
  if (pattern === undefined) return out;
  const runner = new ForbidRunner(
    undefined,
    EXAMPLE_JOB_BUDGET_MS,
    EXAMPLE_RUN_BUDGET_MS,
    EXAMPLE_STARTUP_MS,
  );
  // A `ts` example may be JavaScript with JSX, which only the TSX grammar reads.
  const paths =
    pattern.lang === "ts"
      ? ["example.ts", "example.jsx"]
      : [
          `example.${{ tsx: "tsx", go: "go", java: "java", python: "py", csharp: "cs", rust: "rs" }[pattern.lang]}`,
        ];
  try {
    for (const kind of ["bad", "good"] as const)
      for (const example of pattern.examples[kind]) {
        let matched = false;
        for (const path of paths) {
          const found = occurrences(runner, rule, example, path);
          if (found === undefined) {
            out.error = runner.dropReason(rule.id) ?? "unavailable";
            return out;
          }
          matched ||= found.length > 0;
        }
        if (matched !== (kind === "bad")) out.failed.push({ kind, example });
      }
  } finally {
    runner.close();
  }
  return out;
}
