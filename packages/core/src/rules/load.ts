import fs from "node:fs";
import path from "node:path";
import type { Group } from "../overlay/types.js";
import {
  CHECK_NAMES,
  emptyRules,
  needsV2,
  normalizeRules,
  RULES_FILE,
  RULES_MIN_CONFIDENCE,
  type RuleGroup,
  type Rules,
  RulesSchema,
} from "./schema.js";

export interface LoadedRules {
  rules: Rules;
  errors: string[];
}

const cache = new Map<string, { mtimeMs: number; size: number; result: LoadedRules }>();

export function rulesPath(root: string): string {
  return path.join(root, RULES_FILE);
}

/**
 * Reads `<root>/.codeplumb/rules.json`. A missing file gives empty rules and no errors; invalid JSON or schema gives
 * empty rules and one error string. Never throws. Cached by mtime and size, so a hook pays one `stat` per call.
 */
export function loadRules(root: string): LoadedRules {
  const file = rulesPath(root);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    cache.delete(file);
    return { rules: emptyRules(), errors: [] };
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result;
  const result = parse(file);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

function parse(file: string): LoadedRules {
  const bad = (msg: string): LoadedRules => ({ rules: emptyRules(), errors: [`${RULES_FILE}: ${msg}`] });
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return bad(`cannot read or parse (${e instanceof Error ? e.message : String(e)})`);
  }
  const problem = rulesProblem(json);
  if (problem !== undefined) return bad(problem);
  return { rules: RulesSchema.parse(json), errors: [] };
}

/**
 * The first schema problem of a parsed rules file as one line, or undefined when it is valid. A problem inside a
 * group names the group by id (`rule src-db`), since the path alone only holds its position in the array.
 */
export function rulesProblem(json: unknown): string | undefined {
  const r = RulesSchema.safeParse(json);
  if (r.success) return undefined;
  const i = r.error.issues[0];
  if (!i) return "invalid";
  const base = `${i.path.join(".") || "(root)"}: ${i.message}`;
  const list = i.path[0];
  if (
    (list !== "groups" && list !== "forbid" && list !== "judgment" && list !== "lint") ||
    typeof i.path[1] !== "number"
  )
    return base;
  const entries = (json as Record<string, unknown> | null)?.[list];
  const id = Array.isArray(entries) ? (entries[i.path[1]] as { id?: unknown } | null)?.id : undefined;
  return typeof id === "string" && id !== "" ? `${base} (rule ${id.slice(0, 80)})` : base;
}

/** Writes the file with stable key order, 2-space indent and a trailing newline. Throws on an invalid `rules`. */
export function writeRules(root: string, rules: Rules): void {
  const version = needsV2(rules) ? 2 : rules.version;
  const r = normalizeRules({ ...rules, version });
  const group = (g: RuleGroup) => ({
    id: g.id,
    name: g.name,
    selectors: g.selectors,
    mayUse: g.mayUse,
    ...(g.mayUseMatch !== undefined ? { mayUseMatch: g.mayUseMatch } : {}),
    ...(g.mayNotUse !== undefined ? { mayNotUse: g.mayNotUse } : {}),
    ...(g.mode !== undefined ? { mode: g.mode } : {}),
    ...(g.public !== undefined ? { public: g.public } : {}),
    source: g.source,
    ...(g.confidence !== undefined ? { confidence: g.confidence } : {}),
    approved: g.approved,
    ...(g.violations !== undefined
      ? { violations: g.violations.map((v) => ({ to: v.to, edges: v.edges })) }
      : {}),
  });
  const checks =
    r.version === 2
      ? Object.fromEntries(CHECK_NAMES.map((c) => [c, r.checks[c]]))
      : { cycles: r.checks.cycles, duplicates: r.checks.duplicates, suppressions: r.checks.suppressions };
  const out = {
    version: r.version,
    groups: r.groups.map(group),
    // Empty lists are left out, and so is `checks.forbid` while it is the default, so a file without forbid rules is unchanged.
    ...(r.forbid.length > 0
      ? {
          forbid: r.forbid.map((f) => ({
            id: f.id,
            files: f.files,
            ...(f.regex === undefined ? {} : { regex: f.regex }),
            ...(f.imports === undefined ? {} : { imports: f.imports }),
            ...(f.pattern === undefined ? {} : { pattern: f.pattern }),
            ...(f.flags === undefined || f.flags === "" ? {} : { flags: f.flags }),
            message: f.message,
            ...(f.use === undefined ? {} : { use: f.use }),
            ...(f.source === undefined ? {} : { source: f.source }),
          })),
        }
      : {}),
    ...(r.judgment.length > 0
      ? {
          judgment: r.judgment.map((j) => ({
            id: j.id,
            files: j.files,
            text: j.text,
            ...(j.source === undefined ? {} : { source: j.source }),
          })),
        }
      : {}),
    ...(r.lint !== undefined && r.lint.length > 0
      ? {
          lint: r.lint.map((l) => ({
            id: l.id,
            tool: l.tool,
            rule: l.rule,
            files: l.files,
            message: l.message,
            ...(l.source === undefined ? {} : { source: l.source }),
            ...(l.examples === undefined
              ? {}
              : { examples: { path: l.examples.path, bad: l.examples.bad, good: l.examples.good } }),
          })),
        }
      : {}),
    ...(r.version === 2 && r.size !== undefined
      ? { size: { maxLines: r.size.maxLines, minGrowth: r.size.minGrowth } }
      : {}),
    checks: {
      ...checks,
      ...(r.checks.forbid === "warn" ? {} : { forbid: r.checks.forbid }),
      ...(r.version === 2 && r.checks.size !== undefined ? { size: r.checks.size } : {}),
      ...(r.checks.lint === "off" ? { lint: r.checks.lint } : {}),
    },
  };
  const file = rulesPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  cache.delete(file);
}

/** True when a rules group may drive the boundary check: approved, or inferred with enough confidence. */
export function ruleGroupCounts(g: RuleGroup): boolean {
  return g.approved || (g.confidence ?? 0) >= RULES_MIN_CONFIDENCE;
}

/** The counting rules groups as overlay-shaped groups (the boundary check's input). */
export function rulesBoundaryGroups(rules: Rules): Group[] {
  return rules.groups.filter(ruleGroupCounts).map((g) => ({
    id: g.id,
    name: g.name,
    selectors: g.selectors,
    mayUse: g.mayUse,
    ...(g.mayUseMatch !== undefined ? { mayUseMatch: g.mayUseMatch } : {}),
    ...(g.mayNotUse !== undefined ? { mayNotUse: g.mayNotUse } : {}),
  }));
}
