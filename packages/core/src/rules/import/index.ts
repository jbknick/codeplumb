import { loadRules, writeRules } from "../load.js";
import type { RuleChecks, RuleGroup, Rules } from "../schema.js";
import { archUnit } from "./archUnit.js";
import { depCruiser } from "./depCruiser.js";
import { eslintBoundaries } from "./eslintBoundaries.js";
import { importLinter } from "./importLinter.js";
import { nx } from "./nx.js";
import { MAX_GROUPS } from "./shared.js";
import { sonarArchitecture } from "./sonarArchitecture.js";
import type { ImportResult, RuleImporter } from "./types.js";

export { exportedLiteral } from "./jsliteral.js";
export type { ImportResult, RuleImporter } from "./types.js";

/** Every importer, in the order `auto` runs them. A new importer is a new file here plus one line in this list. */
export const IMPORTERS: readonly RuleImporter[] = [
  eslintBoundaries,
  depCruiser,
  nx,
  importLinter,
  archUnit,
  sonarArchitecture,
];

export interface ImportedFile {
  tool: string;
  file: string;
  /** Ids of the groups this file gave. */
  groups: string[];
}

export interface ImportReport {
  files: ImportedFile[];
  /** The diff, one line per group: `+ id`, `~ id`, `= id`, `skipped: id (...)`, and `checks.cycles`. */
  lines: string[];
  warnings: string[];
  added: string[];
  updated: string[];
  skipped: string[];
  /** The merged rules (what is written unless this is a dry run). */
  rules: Rules;
  changed: boolean;
  written: boolean;
}

export interface ImportOptions {
  /** An importer id, or `auto` (default): every importer that finds a config. */
  from?: string;
  dryRun?: boolean;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function importerNames(): string[] {
  return ["auto", ...IMPORTERS.map((i) => i.id)];
}

function run(importer: RuleImporter, root: string): { file: string; result: ImportResult }[] {
  let files: string[] = [];
  try {
    files = importer.detect(root);
  } catch {
    files = [];
  }
  return files.map((file) => {
    try {
      return { file, result: importer.import(file, root) };
    } catch (e) {
      const why = e instanceof Error ? e.message.split("\n")[0] : String(e);
      return { file, result: { groups: [], warnings: [`${file}: import failed (${why})`] } };
    }
  });
}

/**
 * Reads the boundary rules other tools already have into `.codeplumb/rules.json` as `imported:<tool>` groups, approved.
 * Manual groups win on an id clash. Deterministic and idempotent. Config files are never run. Throws only on an
 * unknown importer name or an invalid existing rules file.
 */
export function importRules(root: string, opts: ImportOptions = {}): ImportReport {
  const from = opts.from ?? "auto";
  const chosen = from === "auto" ? IMPORTERS : IMPORTERS.filter((i) => i.id === from);
  if (chosen.length === 0) throw new Error(`Unknown importer: ${from} (use ${importerNames().join(", ")})`);
  const loaded = loadRules(root);
  if (loaded.errors[0]) throw new Error(loaded.errors[0]);
  const existing = loaded.rules;

  const warnings: string[] = [];
  const files: ImportedFile[] = [];
  const lines: string[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  const claimed = new Map<string, string>();
  const byId = new Map<string, RuleGroup>(existing.groups.map((g) => [g.id, g]));
  const checks: Partial<RuleChecks> = {};

  for (const importer of chosen) {
    for (const { file, result } of run(importer, root)) {
      warnings.push(...result.warnings);
      Object.assign(checks, result.checks);
      const ids: string[] = [];
      for (const g of [...result.groups].sort((a, b) => cmp(a.id, b.id))) {
        const prior = byId.get(g.id);
        const mine = claimed.get(g.id);
        if (prior?.source === "manual" || (prior?.approved === true && prior.source === "inferred")) {
          skipped.push(
            `skipped: ${g.id} (${prior.source === "manual" ? "manual" : "approved"} group exists)`,
          );
          continue;
        }
        if (mine !== undefined) {
          skipped.push(`skipped: ${g.id} (already imported from ${mine})`);
          continue;
        }
        claimed.set(g.id, importer.id);
        ids.push(g.id);
        byId.set(g.id, g);
        if (prior === undefined) added.push(g.id);
        else if (JSON.stringify(prior) !== JSON.stringify(g)) updated.push(g.id);
      }
      files.push({ tool: importer.id, file, groups: ids });
    }
  }

  let groups = [...byId.values()].sort((a, b) => cmp(a.id, b.id));
  if (groups.length > MAX_GROUPS) {
    // Only new imported groups are trimmed (the last added first); existing ones are never dropped.
    const drop = new Set(
      added
        .slice()
        .reverse()
        .slice(0, groups.length - MAX_GROUPS),
    );
    groups = groups
      .filter((g) => !drop.has(g.id))
      .map((g) =>
        !(g.mayUse?.some((m) => drop.has(m)) || g.mayNotUse?.some((m) => drop.has(m)))
          ? g
          : dropRefs(g, drop),
      );
    for (const id of drop) added.splice(added.indexOf(id), 1);
    for (const f of files) f.groups = f.groups.filter((id) => !drop.has(id));
    warnings.push(`rules.json holds at most ${MAX_GROUPS} groups: left out ${[...drop].sort().join(", ")}`);
  }
  const merged: Rules = { ...existing, groups, checks: { ...existing.checks, ...checks } };

  const changedChecks = (Object.keys(checks) as (keyof RuleChecks)[]).filter(
    (k) => existing.checks[k] !== checks[k],
  );
  for (const id of [...added].sort()) lines.push(`+ ${id} (imported:${claimed.get(id)})`);
  for (const id of [...updated].sort()) lines.push(`~ ${id} (imported:${claimed.get(id)})`);
  lines.push(...skipped);
  for (const k of changedChecks) lines.push(`~ checks.${k}: ${existing.checks[k]} -> ${checks[k]}`);

  const changed = added.length + updated.length + changedChecks.length > 0;
  const written = changed && opts.dryRun !== true;
  if (written) writeRules(root, merged);
  return { files, lines, warnings, added, updated, skipped, rules: merged, changed, written };
}

/** A group without references to the dropped ids; a deny-only group left with no deny is no rule (`mayUse: null`). */
function dropRefs(g: RuleGroup, drop: ReadonlySet<string>): RuleGroup {
  const { mayNotUse, mayUseMatch, ...rest } = g;
  const deny = mayNotUse?.filter((m) => !drop.has(m)) ?? [];
  const mayUse = g.mayUse === null ? null : g.mayUse.filter((m) => !drop.has(m));
  const keepMatch = mayUseMatch !== undefined && (mayUse !== null || deny.length > 0);
  return {
    ...rest,
    mayUse,
    ...(keepMatch ? { mayUseMatch } : {}),
    ...(deny.length > 0 ? { mayNotUse: deny } : {}),
  };
}
