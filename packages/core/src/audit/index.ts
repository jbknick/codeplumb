import { isExcludedPath, kindFamily } from "../dup/filters.js";
import { healthOfCheckout } from "../health/checkout.js";
import { duplicateGroups, knownFunctionIds } from "../health/compute.js";
import { HUB_FAN_IN } from "../health/constants.js";
import { sizeLimitOfCheckout } from "../health/sizes.js";
import { isFileId, isSymId, pathOfFileId, repoOfId } from "../ids.js";
import { matchAny, type SelectableNode } from "../overlay/select.js";
import type { Group } from "../overlay/types.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { detectCandidates } from "../recipe/detect.js";
import { recipeDrift, staleRuleIds } from "../recipe/drift.js";
import { loadRecipe } from "../recipe/load.js";
import { loadRecipeLock, RECIPE_ENGINE_VERSION, ruleStates } from "../recipe/lock.js";
import { CONSUMER_KINDS } from "../review/consumers.js";
import { auditCandidates, staleRefs } from "../rules/audit.js";
import { components, effectiveImports } from "../rules/cycles.js";
import { loadRules, rulesBoundaryGroups } from "../rules/load.js";
import type { Store } from "../store/index.js";
import { cleanUntrustedText } from "../text/untrusted.js";
import type { EdgeKind, SymbolRecord } from "../types.js";
import { workspaceForPath } from "../workspace/index.js";

const CYCLE_EXAMPLES_MAX = 5;
const CYCLE_PATHS_MAX = 10;
const CROSSING_EXAMPLES_MAX = 5;
const UNCOVERED_EXAMPLES_MAX = 5;
const STALE_REF_EXAMPLES_MAX = 10;
const TOP_HUBS_MAX = 5;
const PATH_MAX = 200;
const NAME_MAX = 80;
const REF_MAX = 120;

const BOUNDARY_EDGES: EdgeKind[] = ["imports", ...CONSUMER_KINDS];

export interface AuditCycleExample {
  paths: string[];
  total_files: number;
}

export interface AuditCrossingExample {
  src_group: string;
  dst_group: string;
  src_path: string;
  src_line: number;
  src_name: string;
  dst_path: string;
  dst_line: number;
  dst_name: string;
}

export interface AuditUncoveredExample {
  probe: string;
  path: string;
  line: number;
  sites: number;
}

export interface AuditStaleRefExample {
  path: string;
  line: number;
  kind: "path" | "script";
  untrusted_ref: string;
}

export interface AuditHubExample {
  name: string;
  kind: string;
  path: string;
  line: number;
  fan_in: number;
}

export interface AuditReport {
  repo: string;
  sha: string;
  committed_at: string;
  readiness: {
    score: number;
    label: "strong" | "moderate" | "needs_attention";
    highlights: string[];
  };
  duplication: {
    functions: number;
    dup_groups: number;
    dup_functions: number;
    dup_rate: number;
    duplicate_lines: number;
  };
  cycles: {
    count: number;
    examples: AuditCycleExample[];
  };
  boundaries: {
    configured_groups: number;
    crossings: number;
    workspace_coupling_out: number;
    workspace_coupling_in: number;
    rules_unreadable: boolean;
    examples: AuditCrossingExample[];
  };
  file_sizes: {
    limit_lines: number;
    large_files: number | null;
    max_file_lines: number | null;
  };
  recipe: {
    state: "none" | "approved" | "stale" | "unapproved";
    approved: number;
    stale: number;
    unapproved: number;
    uncovered_groups: number;
    uncovered_sites: number;
    uncovered_examples: AuditUncoveredExample[];
  };
  instructions: {
    files_checked: number;
    stale_refs: number;
    examples: AuditStaleRefExample[];
  };
  hubs: {
    threshold: number;
    count: number;
    max_fan_in: number;
    top: AuditHubExample[];
  };
  badge: {
    markdown: string;
    url: string;
  };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sanitize = (text: string, max: number): string => cleanUntrustedText(text, max);

const commonPrefix = (a: string, b: string): number => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
};

function isBoundaryGroup(g: Group): boolean {
  return g.mayUse !== null || (g.mayUseMatch === "any" && (g.mayNotUse?.length ?? 0) > 0);
}

function anyCrossings(g: Group, mine: Set<string>, theirs: Set<string>): { deny: string[]; list?: string } {
  if (g.mayUse !== null && theirs.has(g.id)) return { deny: [] };
  const deny = (g.mayNotUse ?? []).filter((h) => theirs.has(h) && !mine.has(h));
  if (g.mayUse === null || deny.length > 0 || theirs.size === 0 || g.mayUse.some((h) => theirs.has(h)))
    return { deny };
  const near = [...theirs].sort(
    (a, b) => commonPrefix(b, g.id) - commonPrefix(a, g.id) || cmp(a, b),
  )[0] as string;
  return { deny, list: near };
}

function computeDuplicateLines(store: Store, groups: string[][]): number {
  let total = 0;
  for (const members of groups) {
    const sized = members
      .map((id) => {
        const sym = store.getSymbol(id);
        const loc = sym ? (sym.loc > 0 ? sym.loc : Math.max(1, sym.endLine - sym.startLine + 1)) : 0;
        return { id, loc };
      })
      .sort((a, b) => b.loc - a.loc || cmp(a.id, b.id));
    // Exclude the largest/canonical copy in each group; sum the extra duplicated copies.
    for (let i = 1; i < sized.length; i++) total += sized[i]?.loc ?? 0;
  }
  return total;
}

function computeCycles(store: Store): AuditReport["cycles"] {
  const fileIds = store.effectiveFiles().map((f) => f.id);
  const graph = effectiveImports(store)(fileIds);
  const sccs = components(graph)
    .filter((c) => c.length >= 2)
    .map((c) => c.map((fid) => pathOfFileId(fid)).sort(cmp))
    .sort((a, b) => cmp(a.join("\0"), b.join("\0")));
  return {
    count: sccs.length,
    examples: sccs.slice(0, CYCLE_EXAMPLES_MAX).map((paths) => ({
      paths: paths.slice(0, CYCLE_PATHS_MAX).map((p) => sanitize(p, PATH_MAX)),
      total_files: paths.length,
    })),
  };
}

function computeBoundaryCrossings(
  store: Store,
  root: string,
): {
  configured_groups: number;
  crossings: number;
  rules_unreadable: boolean;
  examples: AuditCrossingExample[];
} {
  const loaded = loadRules(root);
  const groups = rulesBoundaryGroups(loaded.rules);
  const boundaries = groups.filter(isBoundaryGroup);
  if (boundaries.length === 0) {
    return {
      configured_groups: groups.length,
      crossings: 0,
      rules_unreadable: loaded.errors.length > 0,
      examples: [],
    };
  }

  const workspaces = store.listWorkspaces();
  const groupName = new Map(groups.map((g) => [g.id, sanitize(g.name, NAME_MAX)]));
  const info = new Map<string, { node: SelectableNode[]; sym?: SymbolRecord; path: string } | null>();
  const describe = (id: string) => {
    let v = info.get(id);
    if (v !== undefined) return v;
    v = null;
    if (isSymId(id)) {
      const sym = store.getSymbol(id);
      if (sym) v = { node: [], sym, path: pathOfFileId(sym.fileId) };
    } else if (isFileId(id)) {
      v = { node: [], path: pathOfFileId(id) };
    }
    if (v) {
      const ws = workspaces.length > 0 ? workspaceForPath(workspaces, v.path).id : undefined;
      const base = { ...(ws ? { workspace: ws } : {}), path: v.path };
      v.node = [
        ...(v.sym ? [{ id, kind: v.sym.kind as string, ...base }] : []),
        { id: v.sym ? v.sym.fileId : id, kind: "file", ...base },
      ];
    }
    info.set(id, v);
    return v;
  };
  const memberOf = new Map<string, Set<string>>();
  const groupsOf = (id: string): Set<string> => {
    let s = memberOf.get(id);
    if (s) return s;
    s = new Set();
    const d = describe(id);
    if (d) for (const g of groups) if (d.node.some((n) => matchAny(g.selectors, n))) s.add(g.id);
    memberOf.set(id, s);
    return s;
  };

  const crossingPairs = (srcId: string, dstId: string): [string, string][] => {
    const mine = groupsOf(srcId);
    const theirs = groupsOf(dstId);
    const out: [string, string][] = [];
    const denied = new Map<string, string>();
    for (const g of boundaries) {
      if (!mine.has(g.id)) continue;
      if (g.mayUseMatch === "any") {
        const r = anyCrossings(g, mine, theirs);
        for (const h of r.deny) if ((denied.get(h) ?? g.id) >= g.id) denied.set(h, g.id);
        if (r.list !== undefined) out.push([g.id, r.list]);
        continue;
      }
      for (const h of groups) {
        if (h.id !== g.id && theirs.has(h.id) && !mine.has(h.id) && !(g.mayUse ?? []).includes(h.id))
          out.push([g.id, h.id]);
      }
    }
    for (const [h, g] of denied) out.push([g, h]);
    return out;
  };

  const seen = new Set<string>();
  const rows: AuditCrossingExample[] = [];
  for (const e of store.effectiveEdges({ kind: BOUNDARY_EDGES })) {
    if (e.src === e.dst) continue;
    const s = describe(e.src);
    const d = describe(e.dst);
    if (!s || !d) continue;
    const srcLine = e.kind === "imports" ? 0 : (s.sym?.startLine ?? 0);
    const dstLine = e.kind === "imports" ? 0 : (d.sym?.startLine ?? 0);
    const srcName = e.kind === "imports" ? s.path : (s.sym?.name ?? s.path);
    const dstName = e.kind === "imports" ? d.path : (d.sym?.name ?? d.path);
    for (const [srcGroupId, dstGroupId] of crossingPairs(e.src, e.dst)) {
      const key = `${srcGroupId}\0${dstGroupId}\0${s.path}\0${srcLine}\0${d.path}\0${dstLine}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        src_group: groupName.get(srcGroupId) ?? sanitize(srcGroupId, NAME_MAX),
        dst_group: groupName.get(dstGroupId) ?? sanitize(dstGroupId, NAME_MAX),
        src_path: sanitize(s.path, PATH_MAX),
        src_line: srcLine,
        src_name: sanitize(srcName, NAME_MAX),
        dst_path: sanitize(d.path, PATH_MAX),
        dst_line: dstLine,
        dst_name: sanitize(dstName, NAME_MAX),
      });
    }
  }
  rows.sort(
    (a, b) =>
      cmp(a.src_group, b.src_group) ||
      cmp(a.dst_group, b.dst_group) ||
      cmp(a.src_path, b.src_path) ||
      a.src_line - b.src_line ||
      cmp(a.dst_path, b.dst_path) ||
      a.dst_line - b.dst_line,
  );
  return {
    configured_groups: groups.length,
    crossings: rows.length,
    rules_unreadable: loaded.errors.length > 0,
    examples: rows.slice(0, CROSSING_EXAMPLES_MAX),
  };
}

function computeRecipeSummary(store: Store, paths: CodePlumbPaths): AuditReport["recipe"] {
  const recipe = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  const lock = loadRecipeLock(paths.root, { layer: "working" }).lock;
  const statesMap = recipe ? ruleStates(recipe, lock) : new Map<string, string>();
  const states = [...statesMap.values()];
  const approvedIds = new Set([...statesMap.entries()].filter(([, s]) => s === "approved").map(([id]) => id));
  const approved = approvedIds.size;
  const unapproved = states.length - approved;
  const stale = new Set(lock && lock.engine !== RECIPE_ENGINE_VERSION ? approvedIds : []);
  if (recipe && approvedIds.size > 0) {
    for (const id of staleRuleIds(recipeDrift(store, paths, "working"))) {
      if (approvedIds.has(id)) stale.add(id);
    }
  }
  const candidates = detectCandidates(store, lock);
  const uncoveredSites = candidates.reduce((sum, c) => sum + c.sites, 0);
  const uncoveredExamples: AuditUncoveredExample[] = [];
  for (const c of candidates.slice(0, UNCOVERED_EXAMPLES_MAX)) {
    const first = c.examples[0] ?? "";
    const sep = first.lastIndexOf(":");
    const p = sep > 0 ? first.slice(0, sep) : first;
    const line = sep > 0 ? Number(first.slice(sep + 1)) : 0;
    uncoveredExamples.push({
      probe: sanitize(c.probe, NAME_MAX),
      path: sanitize(p, PATH_MAX),
      line: Number.isFinite(line) && line > 0 ? line : 0,
      sites: c.sites,
    });
  }
  let state: AuditReport["recipe"]["state"] = "none";
  if (recipe) {
    if (approved === 0) state = "unapproved";
    else if (stale.size > 0) state = "stale";
    else state = "approved";
  }
  return {
    state,
    approved,
    stale: stale.size,
    unapproved,
    uncovered_groups: candidates.length,
    uncovered_sites: uncoveredSites,
    uncovered_examples: uncoveredExamples,
  };
}

function computeInstructionSummary(root: string): AuditReport["instructions"] {
  const found = auditCandidates(root);
  const allRules = found.flatMap((entry) => entry.rules);
  const byId = new Map(allRules.map((r) => [r.id, r]));
  const stale = staleRefs(root, allRules)
    .map((ref) => {
      const rule = byId.get(ref.ruleId);
      return {
        path: sanitize(rule?.path ?? "", PATH_MAX),
        line: rule?.line ?? 0,
        kind: ref.kind,
        untrusted_ref: sanitize(ref.untrusted_ref, REF_MAX),
      };
    })
    .sort(
      (a, b) =>
        cmp(a.path, b.path) ||
        a.line - b.line ||
        cmp(a.kind, b.kind) ||
        cmp(a.untrusted_ref, b.untrusted_ref),
    );
  return {
    files_checked: found.length,
    stale_refs: stale.length,
    examples: stale.slice(0, STALE_REF_EXAMPLES_MAX),
  };
}

function computeTopHubs(store: Store, repo: string): AuditReport["hubs"] {
  const files = new Map(store.effectiveFiles().map((f) => [f.id, f]));
  const fns = new Map<string, { sym: SymbolRecord; path: string }>();
  for (const s of store.effectiveSymbols()) {
    if (kindFamily(s.kind) === null) continue;
    const f = files.get(s.fileId);
    if (!f || isExcludedPath(f.path)) continue;
    if (repoOfId(s.id) !== repo) continue;
    fns.set(s.id, { sym: s, path: f.path });
  }
  const fanSources = new Map<string, Set<string>>();
  for (const e of store.effectiveEdges({ kind: [...CONSUMER_KINDS] })) {
    if (e.src === e.dst) continue;
    if (!fns.has(e.src) || !fns.has(e.dst)) continue;
    let set = fanSources.get(e.dst);
    if (!set) {
      set = new Set();
      fanSources.set(e.dst, set);
    }
    set.add(e.src);
  }
  const ranked: AuditHubExample[] = [];
  let count = 0;
  let maxFanIn = 0;
  for (const [id, entry] of fns) {
    const fanIn = fanSources.get(id)?.size ?? 0;
    if (fanIn > maxFanIn) maxFanIn = fanIn;
    if (fanIn > HUB_FAN_IN) count++;
    if (fanIn > 0) {
      ranked.push({
        name: sanitize(entry.sym.name, NAME_MAX),
        kind: entry.sym.kind,
        path: sanitize(entry.path, PATH_MAX),
        line: entry.sym.startLine,
        fan_in: fanIn,
      });
    }
  }
  ranked.sort((a, b) => b.fan_in - a.fan_in || cmp(a.path, b.path) || cmp(a.name, b.name) || a.line - b.line);
  return {
    threshold: HUB_FAN_IN,
    count,
    max_fan_in: maxFanIn,
    top: ranked.slice(0, TOP_HUBS_MAX),
  };
}

function buildReadiness(report: Omit<AuditReport, "readiness" | "badge">): AuditReport["readiness"] {
  let score = 100;
  score -= Math.min(25, Math.round(report.duplication.dup_rate * 100));
  score -= Math.min(20, report.cycles.count * 5);
  score -= Math.min(20, report.boundaries.crossings * 2);
  score -= Math.min(10, report.recipe.uncovered_groups * 2);
  score -= Math.min(15, report.instructions.stale_refs * 3);
  score -= Math.min(10, report.hubs.count * 2);
  score = Math.max(0, Math.min(100, score));
  const label: AuditReport["readiness"]["label"] =
    score >= 80 ? "strong" : score >= 55 ? "moderate" : "needs_attention";

  const highlights: string[] = [];
  if (report.cycles.count > 0)
    highlights.push(`${report.cycles.count} import cycle${report.cycles.count === 1 ? "" : "s"}`);
  if (report.boundaries.crossings > 0)
    highlights.push(
      `${report.boundaries.crossings} boundary crossing${report.boundaries.crossings === 1 ? "" : "s"}`,
    );
  if (report.duplication.dup_groups > 0)
    highlights.push(
      `${(report.duplication.dup_rate * 100).toFixed(1)}% duplication (${report.duplication.dup_groups} group${report.duplication.dup_groups === 1 ? "" : "s"}, ${report.duplication.duplicate_lines} extra line${report.duplication.duplicate_lines === 1 ? "" : "s"})`,
    );
  if (report.instructions.stale_refs > 0)
    highlights.push(
      `${report.instructions.stale_refs} stale instruction reference${report.instructions.stale_refs === 1 ? "" : "s"}`,
    );
  if (report.recipe.uncovered_groups > 0)
    highlights.push(
      `${report.recipe.uncovered_groups} uncovered recipe pattern${report.recipe.uncovered_groups === 1 ? "" : "s"} (${report.recipe.uncovered_sites} site${report.recipe.uncovered_sites === 1 ? "" : "s"})`,
    );
  if (report.hubs.count > 0)
    highlights.push(
      `${report.hubs.count} oversized hub${report.hubs.count === 1 ? "" : "s"} (>${report.hubs.threshold} direct consumers)`,
    );
  if (highlights.length === 0) highlights.push("No major structural risks detected.");
  return { score, label, highlights };
}

function buildBadge(score: number): AuditReport["badge"] {
  const color = score >= 80 ? "brightgreen" : score >= 55 ? "yellow" : "orange";
  const url = `https://img.shields.io/badge/AI--readiness-${score}%2F100-${color}`;
  return {
    url,
    markdown: `[![CodePlumb AI-Readiness](${url})](https://codeplumb.dev)`,
  };
}

/**
 * Deterministic, read-only, offline architecture & AI-readiness summary for a repository.
 * Makes zero network or model calls and modifies nothing in the target repository.
 * All repository-derived strings pass through `cleanUntrustedText`.
 */
export function computeAudit(store: Store, paths: CodePlumbPaths): AuditReport {
  const health = healthOfCheckout(store, paths.root);
  const limit = sizeLimitOfCheckout(paths.root);
  const repoScope = health.scopes.find((s) => s.kind === "repo");
  const knownFns = knownFunctionIds(store);
  const dupGroups = duplicateGroups(store, knownFns);
  const duplicateLines = computeDuplicateLines(store, dupGroups);
  const boundaryData = computeBoundaryCrossings(store, paths.root);

  const base: Omit<AuditReport, "readiness" | "badge"> = {
    repo: sanitize(health.repo, NAME_MAX),
    sha: sanitize(health.sha, 40),
    committed_at: health.committed_at,
    duplication: {
      functions: repoScope?.metrics.functions ?? 0,
      dup_groups: repoScope?.metrics.dup_groups ?? dupGroups.length,
      dup_functions: repoScope?.metrics.dup_functions ?? 0,
      dup_rate: repoScope?.metrics.dup_rate ?? 0,
      duplicate_lines: duplicateLines,
    },
    cycles: computeCycles(store),
    boundaries: {
      configured_groups: boundaryData.configured_groups,
      crossings: boundaryData.crossings,
      workspace_coupling_out: repoScope?.metrics.cross_out ?? 0,
      workspace_coupling_in: repoScope?.metrics.cross_in ?? 0,
      rules_unreadable: boundaryData.rules_unreadable || limit.rulesUnreadable,
      examples: boundaryData.examples,
    },
    file_sizes: {
      limit_lines: limit.maxLines,
      large_files: repoScope?.metrics.large_files ?? null,
      max_file_lines: repoScope?.metrics.max_file_lines ?? null,
    },
    recipe: computeRecipeSummary(store, paths),
    instructions: computeInstructionSummary(paths.root),
    hubs: computeTopHubs(store, health.repo),
  };

  const readiness = buildReadiness(base);
  const badge = buildBadge(readiness.score);
  return { ...base, readiness, badge };
}

const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

const mdCell = (text: string): string => sanitize(text, PATH_MAX).replaceAll("|", "\\|");

const READINESS_LABEL: Record<AuditReport["readiness"]["label"], string> = {
  strong: "strong",
  moderate: "moderate",
  needs_attention: "needs attention",
};

/** Compact plain-text summary for `codeplumb audit`. */
export function formatAuditText(report: AuditReport): string {
  const lines = [
    `CodePlumb Audit: ${sanitize(report.repo, NAME_MAX)} (${report.sha.slice(0, 7)})`,
    `AI-Readiness: ${report.readiness.score}/100 (${READINESS_LABEL[report.readiness.label]})`,
    "",
    `Duplication:       ${pct(report.duplication.dup_rate)} (${report.duplication.dup_groups} groups, ${report.duplication.dup_functions}/${report.duplication.functions} functions, ${report.duplication.duplicate_lines} extra lines)`,
    `Import cycles:     ${report.cycles.count}`,
    `Boundary crossing: ${report.boundaries.crossings} (${report.boundaries.configured_groups} rule groups; workspace coupling ${report.boundaries.workspace_coupling_out})`,
    `File sizes:        ${report.file_sizes.large_files === null ? "-" : report.file_sizes.large_files} over ${report.file_sizes.limit_lines} lines (max ${report.file_sizes.max_file_lines === null ? "-" : report.file_sizes.max_file_lines})`,
    `Recipe coverage:   ${report.recipe.state} (${report.recipe.approved} approved, ${report.recipe.stale} stale, ${report.recipe.uncovered_groups} uncovered pattern groups / ${report.recipe.uncovered_sites} sites)`,
    `Instruction refs:  ${report.instructions.stale_refs} stale across ${report.instructions.files_checked} files`,
    `Blast-radius hubs: ${report.hubs.count} over ${report.hubs.threshold} direct consumers (max fan-in ${report.hubs.max_fan_in})`,
  ];
  if (report.boundaries.rules_unreadable) {
    lines.push("Note: .codeplumb/rules.json could not be read; defaults were used.");
  }
  if (report.hubs.top.length > 0) {
    lines.push("", "Top blast-radius hubs:");
    for (const h of report.hubs.top) {
      lines.push(
        `  ${String(h.fan_in).padStart(4)}  ${sanitize(h.name, NAME_MAX)} (${h.kind}, ${sanitize(h.path, PATH_MAX)}:${h.line})`,
      );
    }
  }
  if (report.cycles.examples.length > 0) {
    lines.push("", "Import cycle examples:");
    for (const c of report.cycles.examples) {
      const more = c.total_files > c.paths.length ? ` (+${c.total_files - c.paths.length} more)` : "";
      lines.push(`  - ${c.paths.map((p) => sanitize(p, PATH_MAX)).join(" <-> ")}${more}`);
    }
  }
  if (report.boundaries.examples.length > 0) {
    lines.push("", "Boundary crossing examples:");
    for (const x of report.boundaries.examples) {
      lines.push(
        `  - ${sanitize(x.src_group, NAME_MAX)} -> ${sanitize(x.dst_group, NAME_MAX)}: ${sanitize(x.src_path, PATH_MAX)}:${x.src_line} -> ${sanitize(x.dst_path, PATH_MAX)}:${x.dst_line}`,
      );
    }
  }
  if (report.instructions.examples.length > 0) {
    lines.push("", "Stale instruction references:");
    for (const s of report.instructions.examples) {
      lines.push(
        `  - ${sanitize(s.path, PATH_MAX)}:${s.line} (${s.kind}): ${sanitize(s.untrusted_ref, REF_MAX)}`,
      );
    }
  }
  lines.push("", `Badge: ${report.badge.markdown}`);
  return `${lines.join("\n")}\n`;
}

/** Copyable Markdown summary and README badge snippet for `codeplumb audit --markdown`. */
export function formatAuditMarkdown(report: AuditReport): string {
  const lines = [
    `## CodePlumb Architecture & AI-Readiness Audit`,
    "",
    report.badge.markdown,
    "",
    `**Score:** ${report.readiness.score}/100 (${READINESS_LABEL[report.readiness.label]}) · **Repo:** \`${mdCell(report.repo)}\` · **Commit:** \`${sanitize(report.sha.slice(0, 7), 12)}\``,
    "",
    "| Signal | Value |",
    "| --- | --- |",
    `| Duplication rate | ${pct(report.duplication.dup_rate)} (${report.duplication.dup_groups} groups, ${report.duplication.duplicate_lines} extra lines) |`,
    `| Import cycles | ${report.cycles.count} |`,
    `| Boundary crossings | ${report.boundaries.crossings} (${report.boundaries.configured_groups} groups; workspace coupling ${report.boundaries.workspace_coupling_out}) |`,
    `| Large files (>${report.file_sizes.limit_lines} lines) | ${report.file_sizes.large_files === null ? "-" : report.file_sizes.large_files} (max ${report.file_sizes.max_file_lines === null ? "-" : report.file_sizes.max_file_lines}) |`,
    `| Recipe coverage | ${report.recipe.state} (${report.recipe.approved} approved, ${report.recipe.stale} stale, ${report.recipe.uncovered_groups} uncovered patterns) |`,
    `| Stale instruction refs | ${report.instructions.stale_refs} across ${report.instructions.files_checked} files |`,
    `| Blast-radius hubs (>${report.hubs.threshold} direct) | ${report.hubs.count} (max fan-in ${report.hubs.max_fan_in}) |`,
  ];
  if (report.hubs.top.length > 0) {
    lines.push("", "### Top blast-radius hubs", "");
    for (const h of report.hubs.top) {
      lines.push(
        `- \`${mdCell(h.name)}\` (${sanitize(h.kind, 20)}, \`${mdCell(h.path)}:${h.line}\`) — ${h.fan_in} direct consumers`,
      );
    }
  }
  if (report.cycles.examples.length > 0) {
    lines.push("", "### Import cycles", "");
    for (const c of report.cycles.examples) {
      const more = c.total_files > c.paths.length ? ` and ${c.total_files - c.paths.length} more` : "";
      lines.push(`- ${c.paths.map((p) => `\`${mdCell(p)}\``).join(" ↔ ")}${more}`);
    }
  }
  if (report.boundaries.examples.length > 0) {
    lines.push("", "### Boundary crossings", "");
    for (const x of report.boundaries.examples) {
      lines.push(
        `- \`${mdCell(x.src_group)}\` → \`${mdCell(x.dst_group)}\`: \`${mdCell(x.src_path)}:${x.src_line}\` → \`${mdCell(x.dst_path)}:${x.dst_line}\``,
      );
    }
  }
  if (report.instructions.examples.length > 0) {
    lines.push("", "### Stale instruction references", "");
    for (const s of report.instructions.examples) {
      lines.push(`- \`${mdCell(s.path)}:${s.line}\` (${s.kind}): \`${mdCell(s.untrusted_ref)}\``);
    }
  }
  lines.push(
    "",
    "### README badge",
    "",
    "```markdown",
    report.badge.markdown,
    "```",
    "",
    "<sub>Generated offline with zero model calls by `codeplumb audit`. Read-only; no source left this machine.</sub>",
  );
  return `${lines.join("\n")}\n`;
}
