import fs from "node:fs";
import {
  BACKTEST_DEFAULT_COMMITS,
  BACKTEST_MAX_COMMITS,
  type BacktestResult,
  backtestForbid,
  blockNote,
  blockRefusal,
  type CheckMode,
  cleanUntrustedText,
  existingUses,
  type ForbidRule,
  ForbidRuleSchema,
  type ForbidUses,
  type ImportReport,
  importRules,
  indexedLangs,
  loadRules,
  needsV2,
  openStore,
  plainText,
  precisionTable,
  type RuleGroup,
  type RuleStats,
  type Rules,
  readCatches,
  resolvePaths,
  ruleStats,
  rulesPath,
  setRuleMode,
  writeRules,
} from "@codeplumb/core";
import type { Command } from "commander";
import { table } from "./lookup.js";
import { type LintCliOptions, runRulesLint } from "./rulesLint.js";
import { runRulesSuggest } from "./rulesSuggest.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

const MODES: readonly string[] = ["off", "warn", "block"];

/** The languages of the repo's index, `[]` when there is no index. */
function indexedLanguages(paths: ReturnType<typeof resolvePaths>): string[] {
  if (!fs.existsSync(paths.dbPath)) return [];
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    return indexedLangs(store);
  } finally {
    store.close();
  }
}

/**
 * `codeplumb rules mode <target> <mode>`: returns the process exit code. A block that no indexed language could
 * carry is refused and the file stays as it was.
 */
export function runRulesMode(target: string, mode: string): number {
  if (!MODES.includes(mode)) {
    process.stderr.write("codeplumb: mode must be off, warn or block\n");
    return EXIT_ERROR;
  }
  const paths = resolvePaths(process.cwd());
  const current = load(paths.root);
  let next: Rules;
  try {
    next = setRuleMode(current, target, mode as CheckMode);
  } catch (err) {
    return fail(err);
  }
  if (JSON.stringify(next) === JSON.stringify(current)) {
    writeStdout("Nothing to change.\n");
    return EXIT_OK;
  }
  if (mode === "block") {
    const langs = indexedLanguages(paths);
    const refusal = blockRefusal(langs, precisionTable());
    if (refusal) {
      for (const n of refusal) process.stderr.write(`${n}\n`);
      process.stderr.write(".codeplumb/rules.json not changed.\n");
      return EXIT_ERROR;
    }
    for (const l of langs) {
      const n = blockNote(l, precisionTable());
      if (n !== undefined) process.stderr.write(`${n}\n`);
    }
  }
  writeRules(paths.root, next);
  const isCheck = target in current.checks;
  writeStdout(isCheck ? `Set checks.${target} to ${mode}.\n` : `Set group ${target} mode to ${mode}.\n`);
  if (current.version === 1 && needsV2(next)) writeStdout(".codeplumb/rules.json is now version 2.\n");
  return EXIT_OK;
}

export interface RuleRow {
  id: string;
  mayUse: string[] | null;
  /** Set for a deny-only group (`mayUse` null): what it may not use. */
  mayNotUse?: string[];
  confidence: number | null;
  approved: boolean;
  violations: { to: string; edges: number }[];
}

function load(root: string): Rules {
  const { rules, errors } = loadRules(root);
  if (errors[0]) throw new Error(`${errors[0]} (${rulesPath(root)})`);
  return rules;
}

export function ruleRows(rules: Rules): RuleRow[] {
  return rules.groups.map((g) => ({
    id: g.id,
    mayUse: g.mayUse,
    ...(g.mayUse === null && g.mayNotUse !== undefined && g.mayNotUse.length > 0
      ? { mayNotUse: g.mayNotUse }
      : {}),
    confidence: g.confidence ?? null,
    approved: g.approved,
    violations: g.violations ?? [],
  }));
}

/** A plain-text table of the rules: id, mayUse, confidence, approved, violations. Group ids are schema-limited. */
export function ruleTable(rows: readonly RuleRow[]): string[] {
  if (rows.length === 0) return ["No rules. Run codeplumb init to infer them."];
  const cells = rows.map((r) => [
    r.id,
    r.mayUse === null
      ? r.mayNotUse === undefined
        ? "-"
        : `not:${r.mayNotUse.join(",")}`
      : r.mayUse.length === 0
        ? "(none)"
        : r.mayUse.join(","),
    r.confidence === null ? "-" : r.confidence.toFixed(2),
    r.approved ? "yes" : "no",
    r.violations.length === 0 ? "-" : r.violations.map((v) => `${v.to}(${v.edges})`).join(","),
  ]);
  const head = ["id", "mayUse", "confidence", "approved", "violations"];
  const width = head.map((h, i) => Math.max(h.length, ...cells.map((c) => (c[i] as string).length)));
  const line = (c: string[]) =>
    c
      .map((x, i) => x.padEnd(width[i] as number))
      .join("  ")
      .trimEnd();
  return [line(head), ...cells.map(line)];
}

/** Marks groups approved: the named ids, or every group at or above `above`. Returns the ids changed. */
export function approveRules(rules: Rules, ids: readonly string[], above?: number): string[] {
  const known = new Set(rules.groups.map((g) => g.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) throw new Error(`Unknown rule id: ${missing.join(", ")}`);
  const changed: string[] = [];
  rules.groups = rules.groups.map((g): RuleGroup => {
    const pick = ids.includes(g.id) || (above !== undefined && (g.confidence ?? 0) >= above);
    if (!pick || g.approved) return g;
    changed.push(g.id);
    return { ...g, approved: true };
  });
  return changed;
}

/** Removes a group and its id from the other groups' `mayUse` and `mayNotUse`. */
export function rejectRule(rules: Rules, id: string): void {
  if (!rules.groups.some((g) => g.id === id)) throw new Error(`Unknown rule id: ${id}`);
  rules.groups = rules.groups
    .filter((g) => g.id !== id)
    .map((g) =>
      g.mayUse?.includes(id) || g.mayNotUse?.includes(id)
        ? {
            ...g,
            mayUse: g.mayUse?.filter((m) => m !== id) ?? null,
            ...(g.mayNotUse === undefined ? {} : { mayNotUse: g.mayNotUse.filter((m) => m !== id) }),
          }
        : g,
    );
}

/** The lines `rules import` and `init` print: what was read, the diff, then the warnings. */
export function importLines(report: ImportReport, dryRun = false): string[] {
  if (report.files.length === 0 && report.warnings.length === 0) {
    return [
      "No boundary-rule config found (eslint-boundaries, dependency-cruiser, Nx, import-linter, ArchUnit, sonar).",
    ];
  }
  const out: string[] = [];
  for (const f of report.files)
    out.push(`${f.file} (${f.tool}): ${f.groups.length} group${f.groups.length === 1 ? "" : "s"}`);
  out.push(...report.lines);
  for (const w of report.warnings) out.push(`warning: ${w}`);
  const n = report.added.length + report.updated.length;
  if (dryRun) out.push(`Dry run: nothing written (${n} group${n === 1 ? "" : "s"} would change).`);
  else if (report.written) out.push(`Imported ${n} group${n === 1 ? "" : "s"}. Review: codeplumb rules`);
  else out.push("Nothing to change.");
  return out;
}

export interface BacktestOptions {
  rule?: string;
  /** A forbid rule as JSON text, or the path of a file that holds one. */
  file?: string;
  commits?: string;
  json?: boolean;
}

/** The forbid rule a backtest runs: `--rule <id>` from rules.json, or `--file` (one rule as JSON text, or a file of it). */
function backtestRule(root: string, o: BacktestOptions): ForbidRule {
  if ((o.rule === undefined) === (o.file === undefined)) throw new Error("Give --rule <id> or --file <json>");
  if (o.rule !== undefined) {
    const found = load(root).forbid.find((r) => r.id === o.rule);
    if (found === undefined) throw new Error(`Unknown forbid rule: ${cleanUntrustedText(o.rule, 64)}`);
    return found;
  }
  const raw = o.file as string;
  const text = raw.trimStart().startsWith("{") ? raw : fs.readFileSync(raw, "utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("--file does not hold valid JSON");
  }
  const r = ForbidRuleSchema.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(
      `--file is not a forbid rule: ${i ? `${i.path.join(".") || "(root)"}: ${i.message}` : "invalid"}`,
    );
  }
  return r.data;
}

/** `codeplumb rules backtest`: how often a forbid rule would have fired over the last commits. Returns the exit code. */
export function runRulesBacktest(o: BacktestOptions, cwd: string = process.cwd()): number {
  const root = resolvePaths(cwd).root;
  const rule = backtestRule(root, o);
  const n = o.commits === undefined ? BACKTEST_DEFAULT_COMMITS : Number(o.commits);
  if (!Number.isInteger(n) || n < 1 || n > BACKTEST_MAX_COMMITS)
    throw new Error(`--commits needs a whole number from 1 to ${BACKTEST_MAX_COMMITS}`);
  const [res] = backtestForbid(root, [rule], n) as [BacktestResult];
  const { skipped, ...out } = res;
  if (o.json) writeStdout(`${JSON.stringify(out, null, 2)}\n`);
  else {
    const lines = [
      `Rule ${out.rule}: ${out.hits.length} hit${out.hits.length === 1 ? "" : "s"} in ${out.commitsWithHits} of ${out.commits} commits.`,
      ...out.hits.slice(0, 50).map((h) => `  ${h.sha.slice(0, 8)}  ${plainText(h.path)}:${h.line}`),
    ];
    if (out.hits.length > 50) lines.push(`  ... ${out.hits.length - 50} more (use --json)`);
    if (skipped !== undefined)
      lines.push(
        rule.pattern === undefined
          ? "The rule's regex ran out of time, so the result is partial."
          : skipped === "timeout"
            ? "The rule's pattern ran out of time, so the result is partial."
            : "The rule's pattern could not run, so the result is partial.",
      );
    if (out.notScanned !== undefined)
      lines.push(
        `${out.notScanned} changed file${out.notScanned === 1 ? "" : "s"} matching the rule's files ${out.notScanned === 1 ? "is" : "are"} not source files, which forbid rules do not check, so the rule would not fire on ${out.notScanned === 1 ? "it" : "them"}.`,
      );
    writeStdout(`${lines.join("\n")}\n`);
  }
  return EXIT_OK;
}

/** The text of `codeplumb rules stats`. */
/** A rule's row plus, for a forbid rule, how many uses it still has in the repository. */
export type RuleStatsRow = RuleStats & {
  uses?: number | null;
  files?: number | null;
  timed_out?: boolean;
  skipped?: ForbidUses["skipped"];
};

export function formatRuleStats(rows: readonly RuleStatsRow[]): string {
  if (rows.length === 0) return "No forbid rules and no catches logged yet.\n";
  const counted = rows.some((r) => r.timed_out !== undefined);
  const num = (n: number | null | undefined): string => (n === null || n === undefined ? "-" : String(n));
  return `${table(
    ["RULE", "FIRED", "FIXED", "OVERRIDDEN", "DISPUTED", ...(counted ? ["USES", "FILES"] : [])],
    rows.map((r) => [
      plainText(r.rule),
      String(r.fired),
      String(r.fixed),
      String(r.overridden),
      String(r.disputed),
      ...(counted ? [num(r.uses), num(r.files)] : []),
    ]),
  )}\n`;
}

/**
 * `codeplumb rules stats`: per rule, how often it fired, was fixed, left in place or disputed (local catch log), and
 * for each forbid rule the uses it still has in the work tree (`uses`, `files`; `timed_out` when it ran out of time, `skipped` when it could not run).
 */
export function runRulesStats(o: { json?: boolean }, cwd: string = process.cwd()): number {
  const paths = resolvePaths(cwd);
  const rules = load(paths.root); // a rules file that cannot be read is an error, as for the other subcommands
  const ids = [...rules.forbid, ...rules.judgment, ...(rules.lint ?? [])].map((r) => r.id);
  const base = ruleStats(readCatches(paths.logsDir), ids);
  const counts = new Map<string, ForbidUses>(existingUses(paths.root, rules.forbid).map((u) => [u.rule, u]));
  const rows: RuleStatsRow[] = base.map((r) => {
    const u = counts.get(r.rule);
    if (u === undefined) return r;
    if (u.skipped !== undefined)
      return { ...r, uses: null, files: null, timed_out: false, skipped: u.skipped };
    return u.timedOut
      ? { ...r, uses: null, files: null, timed_out: true }
      : { ...r, uses: u.uses, files: u.files, timed_out: false };
  });
  writeStdout(o.json ? `${JSON.stringify(rows, null, 2)}\n` : formatRuleStats(rows));
  return EXIT_OK;
}

export function registerRules(program: Command): void {
  const rules = program
    .command("rules")
    .description("List, approve or reject the boundary rules in .codeplumb/rules.json");

  rules
    .command("list", { isDefault: true })
    .description("Print the rules: id, mayUse, confidence, approved, violations")
    .option("--json", "print the rows as JSON")
    .action((opts: { json?: boolean }) => {
      try {
        const rows = ruleRows(load(resolvePaths(process.cwd()).root));
        writeStdout(opts.json ? `${JSON.stringify(rows, null, 2)}\n` : `${ruleTable(rows).join("\n")}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("approve")
    .description("Approve rules by id, or every rule with confidence at or above a threshold")
    .argument("[ids...]", "rule ids")
    .option("--all-above <n>", "approve every rule with confidence >= n (0 to 1)")
    .action((ids: string[], opts: { allAbove?: string }) => {
      try {
        let above: number | undefined;
        if (opts.allAbove !== undefined) {
          above = Number(opts.allAbove);
          if (!Number.isFinite(above) || above < 0 || above > 1) {
            throw new Error("--all-above needs a number from 0 to 1");
          }
        }
        if (ids.length === 0 && above === undefined) throw new Error("Give rule ids or --all-above <0..1>");
        const root = resolvePaths(process.cwd()).root;
        const current = load(root);
        const changed = approveRules(current, ids, above);
        if (changed.length > 0) writeRules(root, current);
        writeStdout(`Approved ${changed.length} rule${changed.length === 1 ? "" : "s"}.\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("reject")
    .description("Remove a rule (the group is deleted from rules.json)")
    .argument("<id>", "rule id")
    .action((id: string) => {
      try {
        const root = resolvePaths(process.cwd()).root;
        const current = load(root);
        rejectRule(current, id);
        writeRules(root, current);
        writeStdout(`Rejected ${id}.\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("mode")
    .description("Set a check (cycles, duplicates, suppressions, crossings) or a group to off, warn or block")
    .argument("<target>", "check name or group id")
    .argument("<mode>", "off, warn or block (a group takes warn or block)")
    .action((target: string, mode: string) => {
      try {
        process.exitCode = runRulesMode(target, mode);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("backtest")
    .description("Run a forbid rule over the last commits and list where it would have fired")
    .option("--rule <id>", "a forbid rule of .codeplumb/rules.json")
    .option("--file <json>", "one forbid rule as JSON text, or the path of a file that holds it")
    .option("--commits <n>", `first-parent commits to look at (1 to ${BACKTEST_MAX_COMMITS})`)
    .option("--json", "print JSON")
    .action((opts: BacktestOptions) => {
      try {
        process.exitCode = runRulesBacktest(opts);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("lint")
    .description(
      "Run the installed linters of the recorded lint rules (asks first, once per repository on each machine: a linter runs this repository's code)",
    )
    .option("--changed", "files that differ from HEAD, and untracked ones (the default)")
    .option("--files <path...>", "these files")
    .option("--rule <id>", "one lint rule of .codeplumb/rules.json")
    .option("--verify <id>", "check the recorded examples of one lint rule")
    .option("--json", "print JSON")
    .option("--allow", "only ask whether linters may run here; nothing is linted")
    .action(async (opts: LintCliOptions) => {
      process.exitCode = await runRulesLint(opts);
    });

  rules
    .command("suggest")
    .description(
      "Suggest curated linters or plugins for this repo's languages that are not yet installed (prints install commands; never installs)",
    )
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      try {
        process.exitCode = runRulesSuggest(opts);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("stats")
    .description(
      "Per rule: how often it fired, was fixed, was left in place or was disputed (local catch log)",
    )
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      try {
        process.exitCode = runRulesStats(opts);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  rules
    .command("import")
    .description(
      "Import boundary rules from eslint-plugin-boundaries, dependency-cruiser, Nx, import-linter, ArchUnit or sonar-architecture.json (config is never run)",
    )
    .option(
      "--from <tool>",
      "eslint-boundaries, dependency-cruiser, nx, import-linter, archunit, sonar or auto",
      "auto",
    )
    .option("--dry-run", "print what would change and write nothing")
    .action((opts: { from: string; dryRun?: boolean }) => {
      try {
        const root = resolvePaths(process.cwd()).root;
        const report = importRules(root, { from: opts.from, dryRun: opts.dryRun === true });
        writeStdout(`${importLines(report, opts.dryRun === true).join("\n")}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
