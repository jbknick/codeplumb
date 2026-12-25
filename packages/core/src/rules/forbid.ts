import picomatch from "picomatch";
import { RegexRunner } from "../recipe/helpers/bounded-regex.js";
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

/**
 * One `RegexRunner` for a whole run (a settle, a check, a pre-commit or a backtest), created only when a rule needs
 * it. A rule whose regex timed out is dropped for the rest of the run, with one log line. Call `close` in `finally`.
 */
export class ForbidRunner {
  private runner: RegexRunner | undefined;
  private readonly dropped = new Set<string>();

  constructor(
    private readonly onLog?: (message: string) => void,
    private readonly jobBudgetMs?: number,
    private readonly runBudgetMs?: number,
  ) {}

  get(): RegexRunner {
    this.runner ??= new RegexRunner(this.jobBudgetMs, this.runBudgetMs);
    return this.runner;
  }

  isDropped(id: string): boolean {
    return this.dropped.has(id);
  }

  drop(id: string, why: string): void {
    if (this.dropped.has(id)) return;
    this.dropped.add(id);
    try {
      this.onLog?.(`forbid rule ${id.slice(0, 64)} skipped for this run (${why})`);
    } catch {
      // logging never blocks
    }
  }

  close(): void {
    this.runner?.close();
    this.runner = undefined;
  }
}

/** `^` and `$` anchor to a line, not to the file: the `m` flag is always on (#391). */
function lineFlags(flags: string | undefined): string {
  const f = flags ?? "";
  return f.includes("m") ? f : `${f}m`;
}

interface Occurrence {
  line: number;
  text: string;
}

/** Every match of the rule in `text`, as the line of its start and the text of that line. Undefined when the regex timed out or is unusable. */
function occurrences(runner: ForbidRunner, rule: ForbidRule, text: string): Occurrence[] | undefined {
  const pattern = forbidPattern(rule);
  const r = runner.get().run(pattern.regex, lineFlags(pattern.flags), text);
  if (!r.ok) {
    runner.drop(rule.id, r.reason);
    return undefined;
  }
  const lines = text.split("\n");
  const out: Occurrence[] = [];
  // Offsets of line starts, to turn a match index into a line number.
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  for (const m of r.matches) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= m.index) lo = mid;
      else hi = mid - 1;
    }
    out.push({ line: lo + 1, text: (lines[lo] ?? "").trim() });
  }
  return out;
}

/**
 * Matches of one rule that `text` has and `headText` does not: per distinct line text, the count above the count at
 * HEAD (a second copy of an existing bad line counts), the later ones reported. `headText` undefined is a new file.
 * Undefined when the regex timed out.
 */
export function addedMatches(
  runner: ForbidRunner,
  rule: ForbidRule,
  text: string,
  headText: string | undefined,
): number[] | undefined {
  if (runner.isDropped(rule.id)) return undefined;
  const now = occurrences(runner, rule, text);
  if (now === undefined || now.length === 0) return now === undefined ? undefined : [];
  const before = headText === undefined ? [] : occurrences(runner, rule, headText);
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
 * The forbid findings of one source file: for each rule whose `files` match `path`, the matches of its regex on lines
 * the change added (see `addedMatches`). `headText` is the file at HEAD (undefined for a new file). The runner is
 * only started when a rule matches the path. A timed-out rule finds nothing and never blocks.
 */
export function forbidFindings(
  runner: ForbidRunner,
  rules: readonly ForbidRule[],
  path: string,
  text: string,
  headText: string | undefined,
): ForbidHit[] {
  const out: ForbidHit[] = [];
  for (const rule of rules) {
    if (!ruleAppliesTo(rule, path)) continue;
    const lines = addedMatches(runner, rule, text, headText);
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
