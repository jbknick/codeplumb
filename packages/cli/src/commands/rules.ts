import {
  type ImportReport,
  importRules,
  loadRules,
  type RuleGroup,
  type Rules,
  resolvePaths,
  rulesPath,
  writeRules,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

export interface RuleRow {
  id: string;
  mayUse: string[] | null;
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
    r.mayUse === null ? "-" : r.mayUse.length === 0 ? "(none)" : r.mayUse.join(","),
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

/** Removes a group and its id from the other groups' `mayUse`. */
export function rejectRule(rules: Rules, id: string): void {
  if (!rules.groups.some((g) => g.id === id)) throw new Error(`Unknown rule id: ${id}`);
  rules.groups = rules.groups
    .filter((g) => g.id !== id)
    .map((g) => (g.mayUse?.includes(id) ? { ...g, mayUse: g.mayUse.filter((m) => m !== id) } : g));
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
