import type { Adapter, AdapterNode } from "../adapters/framework.js";
import { recipeAdapter } from "../adapters/recipe.js";
import { fileId, pathOfFileId, workspaceNameOfId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import type { EdgeRecord } from "../types.js";
import { detectCandidates } from "./detect.js";
import { recipeDrift, staleRuleIds } from "./drift.js";
import { loadRecipe } from "./load.js";
import { loadRecipeLock, ruleStates } from "./lock.js";
import { withRecipeStore } from "./nodes.js";

/**
 * Conventions (spec sections 15 and 18): the approved and stale rules of the recipe that apply in a workspace, each
 * with one real example site, and the uncovered probe sites next to them. Read-only and deterministic; it holds rule
 * ids, kinds, paths, lines and counts only. Paths and workspace names come from the repository and are untrusted text.
 */

/** Rules listed in one answer; `conventions_total` counts all. */
export const CONVENTIONS_MAX = 12;
/** Uncovered sites listed in one answer. */
export const UNCOVERED_MAX = 5;

export interface Convention {
  rule_id: string;
  kind: string;
  /** Workspace name (the package name). Untrusted. */
  workspace: string;
  sites: number;
  /** The first match of the rule in path order in the workspace; null for a rule with no match there. */
  example: { path: string; line: number } | null;
  state: "approved" | "stale";
}

export interface UncoveredSite {
  probe: string;
  path: string;
  line: number;
}

export interface Conventions {
  conventions: Convention[];
  conventions_total?: number;
  uncovered: UncoveredSite[];
}

interface RuleSite {
  file: string;
  line: number;
  ws: string;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** The kind a rule makes: its emit kind, with the file-based emits named as what they make. */
function kindOf(emitKind: string): string {
  return emitKind === "fileRoute"
    ? "route"
    : emitKind === "fileEndpoint"
      ? "endpoint"
      : emitKind === "query"
        ? "read"
        : emitKind;
}

const normDir = (dir: string): string => dir.replace(/^\.\/?/, "").replace(/\/+$/, "");

/** The workspace id of a repo-relative path: the file's own, else the workspace with the longest directory above it. */
function workspaceOfPath(store: Store, path: string): string | null {
  const own = store.effectiveFile(fileId(store.repo(), path))?.workspaceId;
  if (own) return own;
  let best: string | null = null;
  let bestLen = -1;
  for (const w of store.listWorkspaces()) {
    const d = normDir(w.dir);
    if ((d === "" || path === d || path.startsWith(`${d}/`)) && d.length > bestLen) {
      best = w.id;
      bestLen = d.length;
    }
  }
  return best;
}

/** `path:line` evidence of a read or write edge. */
function splitEvidence(ev: string): { file: string; line: number } | null {
  const i = ev.lastIndexOf(":");
  const line = i > 0 ? Number(ev.slice(i + 1)) : Number.NaN;
  return Number.isInteger(line) && line > 0 ? { file: ev.slice(0, i), line } : null;
}

/** What each rule of the recipe makes in the working tree: the nodes and the table reads and writes, with their places. */
async function ruleSites(
  paths: CodePlumbPaths,
  store: Store,
  loaded: ReturnType<typeof loadRecipe>,
): Promise<Map<string, RuleSite[]>> {
  const nodes: AdapterNode[] = [];
  const edges: EdgeRecord[] = [];
  const tap: Adapter<never> = {
    ...(recipeAdapter as Adapter<never>),
    link(ctx) {
      const out = (recipeAdapter as Adapter<never>).link?.(ctx) ?? {};
      nodes.push(...(out.nodes ?? []));
      edges.push(...(out.edges ?? []));
      return out;
    },
  };
  const out = new Map<string, RuleSite[]>();
  const add = (id: string, s: RuleSite): void => {
    const list = out.get(id);
    if (list) list.push(s);
    else out.set(id, [s]);
  };
  await withRecipeStore(
    paths,
    loaded,
    (inner) => {
      const pathOf = new Map(inner.effectiveFiles().map((f) => [f.id, f.path]));
      for (const n of nodes) {
        const file = (typeof n.data.file === "string" ? n.data.file : undefined) ?? pathOf.get(n.fileId);
        if (file === undefined) continue;
        const site = { file, line: num(n.data.line) ?? 1, ws: n.ws };
        for (const r of n.rules ?? []) add(r, site);
      }
      for (const e of edges) {
        if (e.kind !== "reads" && e.kind !== "writes") continue;
        const ws = workspaceOfPath(store, pathOf.get(e.fileId) ?? pathOfFileId(e.fileId)) ?? "";
        for (const ev of e.evidence) {
          const at = splitEvidence(ev);
          if (at) for (const r of e.rules ?? []) add(r, { file: at.file, line: at.line, ws });
        }
      }
    },
    tap,
  );
  for (const list of out.values()) {
    list.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  }
  return out;
}

/**
 * The approved and stale rules that apply to `kind` and `path`, with the number of their sites in the workspace of
 * `path` (every site without a path) and the first one as an example. A rule the lock does not approve is never
 * listed and never counts as coverage. `uncovered` lists up to five probe sites no approved rule covers.
 */
export async function recipeConventions(
  store: Store,
  paths: CodePlumbPaths,
  opts: { kind?: string; path?: string } = {},
): Promise<Conventions> {
  const full = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false });
  const lock = loadRecipeLock(paths.root, { layer: "working" }).lock;
  if (!full.recipe || !lock) return { conventions: [], uncovered: [] };
  const states = ruleStates(full.recipe, lock);
  const stale = new Set(staleRuleIds(recipeDrift(store, paths, "working")));
  const rules = full.recipe.rules.filter((r) => states.get(r.id) === "approved");
  const wanted = opts.kind === undefined ? rules : rules.filter((r) => kindOf(r.emit.kind) === opts.kind);

  const scope = opts.path === undefined ? null : workspaceOfPath(store, opts.path.replace(/^\.\//, ""));
  const loaded = loadRecipe(paths.root, { layer: "working" });
  const sites = wanted.length > 0 ? await ruleSites(paths, store, loaded) : new Map<string, RuleSite[]>();

  const all: Convention[] = [];
  for (const rule of wanted) {
    let mine = sites.get(rule.id) ?? [];
    if (opts.path !== undefined) mine = mine.filter((s) => s.ws === scope);
    if (opts.path !== undefined && mine.length === 0) continue;
    const first = mine[0];
    const ws = scope ?? first?.ws;
    all.push({
      rule_id: rule.id,
      kind: kindOf(rule.emit.kind),
      workspace: ws ? workspaceNameOfId(ws) : "",
      sites: mine.length,
      example: first ? { path: first.file, line: first.line } : null,
      state: stale.has(rule.id) ? "stale" : "approved",
    });
  }
  all.sort((a, b) => (a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0));

  const uncovered: UncoveredSite[] = [];
  for (const c of detectCandidates(store, lock)) {
    if (opts.path !== undefined && c.workspace !== scope) continue;
    const at = c.examples[0];
    const i = at === undefined ? -1 : at.lastIndexOf(":");
    if (at !== undefined && i > 0)
      uncovered.push({ probe: c.probe, path: at.slice(0, i), line: Number(at.slice(i + 1)) });
    if (uncovered.length >= UNCOVERED_MAX) break;
  }
  return {
    conventions: all.slice(0, CONVENTIONS_MAX),
    ...(all.length > CONVENTIONS_MAX ? { conventions_total: all.length } : {}),
    uncovered,
  };
}

/**
 * How many places near `files` the radius may miss: uncovered site groups with a site in one of the files, plus the
 * rules that are stale. 0 with no recipe or no lock.
 */
export function conventionGaps(store: Store, paths: CodePlumbPaths, files: readonly string[]): number {
  if (files.length === 0) return 0;
  const drift = recipeDrift(store, paths, "working", { files: new Set(files) });
  const uncovered = drift.filter((d) => d.reason === "uncovered_sites").length;
  return uncovered + staleRuleIds(drift).length;
}

/** The note `codeplumb_impact` and `codeplumb_trace` add when `conventionGaps` is above 0. Fixed text with the count. */
export const conventionGapNote = (n: number): string =>
  `${n} uncovered recipe site group${n === 1 ? "" : "s"} or stale rule${n === 1 ? "" : "s"} touch these files: the radius through routes and tables may be incomplete there. Call codeplumb_conventions.`;
