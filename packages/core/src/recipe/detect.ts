import { existsSync } from "node:fs";
import { pathOfFileId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { openStore, type Store } from "../store/index.js";
import type { AdapterNodeRecord, EdgeRecord, WorkspaceRecord } from "../types.js";
import { dismissedMetaKey, gapsMetaKey, readRecipeList, readTemplateSites } from "./draft.js";
import { recipeDrift, staleRuleIds } from "./drift.js";
import { loadRecipe } from "./load.js";
import { loadRecipeLock, RECIPE_ENGINE_VERSION, type RecipeLock, ruleStates } from "./lock.js";
import { coveredSites, type RecipeSite } from "./probes.js";
import { missingRouters } from "./templates.js";
import { type FlaggedRule, flaggedRules, flagText } from "./work.js";

/**
 * Recipe detection (spec section 10, `codeplumb recipe detect`): turns the probe sites no recipe node covers into
 * candidates and queue items. Deterministic and local; it never calls a model. Paths and names it prints come from the
 * repository and are plain text, never instructions.
 */

/** Sites a group needs to be a candidate; a SQL text or a schema file is a candidate on its own. */
export const MIN_SITES = 3;
const SINGLE_SITE_PROBES = new Set(["sql-text", "schema-block", "schema-decl"]);
const EXAMPLES = 3;

export interface RecipeCandidate {
  shapeKey: string;
  probe: string;
  dependency: string;
  workspace: string;
  sites: number;
  /** The first few sites as `path:line`, in path order. */
  examples: string[];
}

/** One per workspace with any site: its declared dependencies and site totals per probe. */
export interface ExploreCandidate {
  workspace: string;
  name: string;
  dependencies: string[];
  sites: number;
  probes: Record<string, number>;
}

export interface RecipeDetection {
  candidates: RecipeCandidate[];
  explore: ExploreCandidate[];
}

interface SiteRow {
  file_id: string;
  probe: string;
  shape_key: string;
  dependency: string;
  start_line: number;
  end_line: number;
}

interface SiteInfo extends RecipeSite {
  workspace: string;
}

const norm = (dir: string): string => dir.replace(/^\.\/?/, "").replace(/\/+$/, "");

function workspaceOf(
  path: string,
  fromFile: string | null | undefined,
  ws: readonly WorkspaceRecord[],
): string {
  if (fromFile) return fromFile;
  let best = "";
  let bestLen = -1;
  for (const w of ws) {
    const d = norm(w.dir);
    if ((d === "" || path === d || path.startsWith(`${d}/`)) && d.length > bestLen) {
      best = w.id;
      bestLen = d.length;
    }
  }
  return best;
}

/**
 * `path` to the lines of the request sites that the template rules still `proposed` in this repo cover, for the files
 * that are as they were when the lines were read (same content hash). A rule the lock names is approved: its own edges
 * cover its sites, and it holds nothing.
 */
function heldTemplateSites(store: Store, lock: RecipeLock | null): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const sites = readTemplateSites(store);
  if (sites.size === 0) return out;
  const proposed = new Set(
    (
      store.db
        .prepare(
          "SELECT rule_id FROM recipe_rules WHERE repo = ? AND state = 'proposed' AND origin = 'template'",
        )
        .all(store.repo()) as { rule_id: string }[]
    ).map((r) => r.rule_id),
  );
  const hashOf = new Map(store.mainFiles().map((f) => [f.path, f.contentHash]));
  for (const [id, byPath] of sites) {
    if (!proposed.has(id) || lock?.rules[id]) continue;
    for (const [path, e] of byPath) {
      if (hashOf.get(path) !== e.hash) continue;
      out.set(path, [...(out.get(path) ?? []), ...e.lines]);
    }
  }
  return out;
}

/** Every main-layer site of the store's repo, with its workspace; covered ones are removed. */
function uncoveredSites(
  store: Store,
  lock: RecipeLock | null = null,
): { sites: SiteInfo[]; all: SiteInfo[] } {
  const rows = store.db
    .prepare(
      `SELECT file_id, probe, shape_key, dependency, start_line, end_line FROM recipe_sites
       WHERE layer = 'main' AND repo = ? ORDER BY file_id, probe, start_line`,
    )
    .all(store.repo()) as SiteRow[];
  if (rows.length === 0) return { sites: [], all: [] };
  const workspaces = store.listWorkspaces();
  const wsOfFile = new Map(store.mainFiles().map((f) => [f.id, f.workspaceId]));
  const all: SiteInfo[] = rows.map((r) => ({
    fileId: r.file_id,
    probe: r.probe as RecipeSite["probe"],
    shapeKey: r.shape_key,
    dependency: r.dependency,
    startLine: r.start_line,
    endLine: r.end_line,
    workspace: workspaceOf(pathOfFileId(r.file_id), wsOfFile.get(r.file_id), workspaces),
  }));
  const nodes: AdapterNodeRecord[] = store.mainAdapterNodes();
  const edges: EdgeRecord[] = store
    .mainEdges()
    .filter((e) => e.kind === "reads" || e.kind === "writes" || e.kind === "requests");
  const covered = coveredSites(all, nodes, edges);
  // A request site a kept template rule covers is covered while the rule waits for review: the same file, and a line the
  // rule's call is on within the site's lines, as an edge of an approved rule would cover it. A rule that is no longer
  // proposed (rejected) holds nothing, so its sites are candidates again on the next run.
  const held = heldTemplateSites(store, lock);
  if (held.size > 0) {
    for (const s of all) {
      if (s.probe !== "http-request") continue;
      const lines = held.get(pathOfFileId(s.fileId));
      if (lines?.some((l) => l >= s.startLine && l <= s.endLine)) covered.add(s);
    }
  }
  return { sites: all.filter((s) => !covered.has(s)), all };
}

/** Groups the uncovered main-layer sites by shape key; a group below the minimum, or a dismissed key, is no candidate. */
export function detectCandidates(
  store: Store,
  lock: RecipeLock | null,
  scan: { sites: SiteInfo[]; all: SiteInfo[] } = uncoveredSites(store, lock),
): RecipeCandidate[] {
  const dismissed = new Set(lock?.dismissed ?? []);
  const groups = new Map<string, SiteInfo[]>();
  for (const s of scan.sites) {
    const g = groups.get(s.shapeKey);
    if (g) g.push(s);
    else groups.set(s.shapeKey, [s]);
  }
  const out: RecipeCandidate[] = [];
  for (const [key, g] of groups) {
    const first = g[0] as SiteInfo;
    if (dismissed.has(key) || g.length < (SINGLE_SITE_PROBES.has(first.probe) ? 1 : MIN_SITES)) continue;
    out.push({
      shapeKey: key,
      probe: first.probe,
      dependency: first.dependency,
      workspace: first.workspace,
      sites: g.length,
      examples: g.slice(0, EXAMPLES).map((s) => `${pathOfFileId(s.fileId)}:${s.startLine}`),
    });
  }
  return out.sort((a, b) => b.sites - a.sites || a.shapeKey.localeCompare(b.shapeKey));
}

/** One explore candidate per workspace that has any probe site (covered or not). */
export function detectExplore(
  store: Store,
  scan: { sites: SiteInfo[]; all: SiteInfo[] } = uncoveredSites(store),
): ExploreCandidate[] {
  const { all } = scan;
  const byWs = new Map<string, Record<string, number>>();
  for (const s of all) {
    const p = byWs.get(s.workspace) ?? {};
    p[s.probe] = (p[s.probe] ?? 0) + 1;
    byWs.set(s.workspace, p);
  }
  const wsById = new Map(store.listWorkspaces().map((w) => [w.id, w]));
  return [...byWs.entries()]
    .map(([id, probes]) => ({
      workspace: id,
      name: wsById.get(id)?.name ?? id,
      dependencies: [...(wsById.get(id)?.deps ?? [])].sort(),
      sites: Object.values(probes).reduce((a, b) => a + b, 0),
      probes,
    }))
    .sort((a, b) => a.workspace.localeCompare(b.workspace));
}

export function detectRecipe(store: Store, lock: RecipeLock | null): RecipeDetection {
  const scan = uncoveredSites(store, lock);
  return { candidates: detectCandidates(store, lock, scan), explore: detectExplore(store, scan) };
}

/** `recipe_work.target` of a shape candidate, and of an explore item (the table's `task` has no `explore`; it is a `draft`). */
export const candidateTarget = (key: string): string => `shape:${key}`;
export const exploreTarget = (ws: string): string => `explore:${ws}`;

export interface RecipeWorkSync {
  added: number;
  done: number;
}

/**
 * Inserts one `draft` item per new candidate and per explore candidate, and marks items `done` whose candidate is
 * gone. An item that already exists is left as it is (a claimed or failed one keeps its state); a `done` item whose
 * candidate came back is `pending` again. Running it twice adds nothing.
 */
export function syncRecipeWork(store: Store, detection: RecipeDetection): RecipeWorkSync {
  const repo = store.repo();
  const wanted = new Map<string, { target: string; reasons: string; priority: number }>();
  // Skips a worker recorded (dismissed or gap) keep their candidate closed, even when the lock is not committed yet.
  const skipped = new Set([
    ...readRecipeList(store, dismissedMetaKey(repo)),
    ...readRecipeList(store, gapsMetaKey(repo)),
  ]);
  for (const c of detection.candidates) {
    if (skipped.has(c.shapeKey)) continue;
    const target = candidateTarget(c.shapeKey);
    wanted.set(`draft:${repo}:${target}`, {
      target,
      priority: c.sites,
      reasons: JSON.stringify({
        probe: c.probe,
        dependency: c.dependency,
        workspace: c.workspace,
        sites: c.sites,
        examples: c.examples,
      }),
    });
  }
  for (const e of detection.explore) {
    if (skipped.has(e.workspace)) continue;
    const target = exploreTarget(e.workspace);
    wanted.set(`draft:${repo}:${target}`, {
      target,
      priority: 0,
      reasons: JSON.stringify({ dependencies: e.dependencies, sites: e.sites, probes: e.probes }),
    });
  }
  return store.tx(() => {
    const db = store.db;
    const get = db.prepare("SELECT status FROM recipe_work WHERE id = ?");
    const insert = db.prepare(
      "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, 'draft', ?, ?, ?, 'pending')",
    );
    const reopen = db.prepare(
      "UPDATE recipe_work SET status = 'pending', reasons = ?, priority = ?, claimed_by = NULL, claimed_at = NULL WHERE id = ?",
    );
    let added = 0;
    for (const [id, w] of wanted) {
      const row = get.get(id) as { status: string } | undefined;
      if (!row) {
        insert.run(id, repo, w.target, w.reasons, w.priority);
        added++;
      } else if (row.status === "done") {
        reopen.run(w.reasons, w.priority, id);
        added++;
      }
    }
    const open = db
      .prepare(
        "SELECT id FROM recipe_work WHERE repo = ? AND task = 'draft' AND status != 'done' AND (target LIKE 'shape:%' OR target LIKE 'explore:%')",
      )
      .all(repo) as { id: string }[];
    const finish = db.prepare("UPDATE recipe_work SET status = 'done', claimed_by = NULL WHERE id = ?");
    let done = 0;
    for (const { id } of open) {
      if (wanted.has(id)) continue;
      finish.run(id);
      done++;
    }
    return { added, done };
  });
}

const where = (c: RecipeCandidate): string => (c.dependency === "local" ? "local code" : c.dependency);

/** The text lines of `recipe detect` and `init`: one per candidate, one per explore candidate. Empty when none. */
export function detectionLines(d: RecipeDetection): string[] {
  const lines: string[] = [];
  for (const c of d.candidates) {
    const n = c.sites;
    lines.push(
      `recipe candidate: ${c.probe} in ${c.workspace || "."} (${where(c)}), ${n} ${n === 1 ? "site" : "sites"}, e.g. ${c.examples.join(", ")}`,
    );
  }
  for (const e of d.explore) {
    const deps = e.dependencies.length === 0 ? "no dependencies" : e.dependencies.join(", ");
    lines.push(`recipe explore: ${e.name || e.workspace || "."}, ${e.sites} sites; dependencies: ${deps}`);
  }
  return lines;
}

/** Detection plus the queue sync for the main layer: what `recipe detect` and `init` run. */
export function detectAndSync(
  store: Store,
  paths: Pick<CodePlumbPaths, "root">,
): RecipeDetection & RecipeWorkSync {
  const lock = loadRecipeLock(paths.root, { layer: "main" }).lock;
  const d = detectRecipe(store, lock);
  return { ...d, ...syncRecipeWork(store, d) };
}

export interface RecipeStatus {
  /** `stale` rules are approved ones with a drift signal; they still apply, so they are counted in `approved` too. */
  rules: { total: number; approved: number; stale: number; unapproved: number };
  work: { pending: number; claimed: number; failed: number; done: number };
  candidates: number;
  promoted_pending: number;
  /** Rules waiting for a person after a `revise`; absent when there is none. */
  flagged?: FlaggedRule[];
  data_dir: string;
  indexed: boolean;
}

/** `recipe status`: reads the recipe, the lock and the store; writes nothing and creates no data directory. */
export function recipeStatus(paths: CodePlumbPaths): RecipeStatus {
  const recipe = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  const lock = loadRecipeLock(paths.root, { layer: "working" }).lock;
  const states = recipe ? [...ruleStates(recipe, lock).values()] : [];
  const approved = states.filter((s) => s === "approved").length;
  const approvedIds = new Set(
    recipe ? [...ruleStates(recipe, lock)].filter(([, s]) => s === "approved").map(([id]) => id) : [],
  );
  const stale = new Set(lock && lock.engine !== RECIPE_ENGINE_VERSION ? approvedIds : []);
  const out: RecipeStatus = {
    rules: { total: states.length, approved, stale: 0, unapproved: states.length - approved },
    work: { pending: 0, claimed: 0, failed: 0, done: 0 },
    candidates: 0,
    promoted_pending: 0,
    data_dir: paths.dataDir,
    indexed: existsSync(paths.dbPath),
  };
  out.rules.stale = stale.size;
  out.rules.approved = approved - stale.size;
  if (!out.indexed) return out;
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const rows = store.db
      .prepare("SELECT status, COUNT(*) AS n FROM recipe_work WHERE repo = ? GROUP BY status")
      .all(store.repo()) as { status: keyof RecipeStatus["work"]; n: number }[];
    for (const r of rows) if (r.status in out.work) out.work[r.status] = r.n;
    out.candidates = detectCandidates(store, lock).length;
    const templateIds = (
      store.db
        .prepare(
          "SELECT rule_id FROM recipe_rules WHERE repo = ? AND origin = 'template' AND state <> 'rejected' ORDER BY rowid",
        )
        .all(store.repo()) as { rule_id: string }[]
    ).map((r) => r.rule_id);
    const unrouted = missingRouters(templateIds, recipe?.rules.filter((r) => approvedIds.has(r.id)) ?? []);
    const flagged = flaggedRules(store)
      .filter((r) => !approvedIds.has(r.rule_id))
      .map((r) => {
        const needed_by = unrouted.find((m) => m.router === r.rule_id)?.needed_by;
        return needed_by ? { ...r, needed_by } : r;
      });
    if (flagged.length > 0) out.flagged = flagged;
    for (const id of staleRuleIds(recipeDrift(store, paths, "working")))
      if (approvedIds.has(id)) stale.add(id);
    out.rules.stale = stale.size;
    out.rules.approved = approved - stale.size;
    out.promoted_pending = (
      store.db
        .prepare(
          "SELECT COUNT(*) AS n FROM recipe_rules WHERE repo = ? AND state = 'approved' AND promoted = 0",
        )
        .get(store.repo()) as { n: number }
    ).n;
  } finally {
    store.close();
  }
  out.rules.stale = stale.size;
  return out;
}

/** The text form of `recipe status`. */
export function recipeStatusText(s: RecipeStatus): string {
  const w = s.work;
  return `${[
    `rules:            ${s.rules.total} (${s.rules.approved} approved, ${s.rules.stale} stale, ${s.rules.unapproved} unapproved)`,
    `work:             ${w.pending} pending, ${w.claimed} claimed, ${w.failed} failed, ${w.done} done`,
    `candidates:       ${s.candidates}`,
    `promoted pending: ${s.promoted_pending}`,
    ...(s.flagged
      ? [
          ...s.flagged.flatMap((r) => [
            `flagged:          ${r.rule_id}: ${flagText(r)}`,
            ...(r.needed_by
              ? [
                  `                  ${r.needed_by.join(", ")} make nothing without the router rule ${r.rule_id}, which is not in the recipe`,
                ]
              : []),
          ]),
          "                  no author redrafts a template rule: a person decides. `codeplumb recipe reject <rule-id>` drops one;",
          '                  to keep one, add its `rule` to "rules" in .codeplumb/recipe.json, with its `shell` keys (the helpers)',
          "                  if the file is new or lacks them (`recipe status --json` has both), then run `codeplumb recipe adopt <rule-id>`",
        ]
      : []),
    `indexed:          ${s.indexed ? "yes" : "no"}`,
    `data:             ${s.data_dir}`,
  ].join("\n")}\n`;
}
