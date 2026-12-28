import { loadConfig } from "../config/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { readTemplateSites, type TemplateSites, writeTemplateSites } from "./draft.js";
import { whenApplies } from "./engine.js";
import { type GateDeps, type GateName, type GateReport, runGate } from "./gate.js";
import { loadRecipe, parseRecipe } from "./load.js";
import { loadRecipeLock, ruleHash, ruleStates } from "./lock.js";
import { HELPER_NAMES, type RecipeRule, ruleSignature } from "./schema.js";
import axios from "./templates/axios.json" with { type: "json" };
import chi from "./templates/chi.json" with { type: "json" };
import drizzle from "./templates/drizzle.json" with { type: "json" };
import gin from "./templates/gin.json" with { type: "json" };
import hono from "./templates/hono.json" with { type: "json" };
import honoOpenapi from "./templates/hono-openapi.json" with { type: "json" };
import ky from "./templates/ky.json" with { type: "json" };
import platformFetch from "./templates/platform-fetch.json" with { type: "json" };
import tanstack from "./templates/tanstack.json" with { type: "json" };
import { ruleTarget } from "./work.js";

/**
 * Rule templates (spec section 5, "Recipe templates"): recipe data for known dependencies, so `init` can propose rules
 * without a model. A template is `{ id, dependency, shell, rules }`; the rules are copied rule by rule, with their
 * examples, from the reference recipes of `fixtures/pnpm-turbo`, `fixtures/adapters` and `fixtures/go-recipes`, and from
 * nowhere else (never `docs/recipes/`, whose repos are held out for the generation eval). Framework names live in this
 * data only; the engine has none.
 */
export interface RecipeTemplate {
  id: string;
  /**
   * The workspace dependencies that make the template apply (any one of them). An empty list stands for a platform
   * function that needs no dependency: the template is offered to every app workspace, and the gate decides.
   */
  dependency: string[];
  shell: Record<string, unknown>;
  rules: Record<string, unknown>[];
}

export const RECIPE_TEMPLATES: readonly RecipeTemplate[] = [
  hono,
  honoOpenapi,
  tanstack,
  drizzle,
  chi,
  gin,
  platformFetch,
  axios,
  ky,
] as RecipeTemplate[];

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const ruleId = (r: Record<string, unknown>): string => String(r.id);
const whenOf = (r: unknown): RecipeRule["when"] => (r as { when?: RecipeRule["when"] } | null)?.when;
const whenDeps = (r: unknown): string[] => {
  const when = (r as { when?: { dependency?: unknown } } | null)?.when;
  return asArray(when?.dependency).filter((d): d is string => typeof d === "string");
};

export interface TemplateProposal {
  /** Rule ids stored as `proposed`, per template id. */
  proposed: Record<string, string[]>;
  /** Rule ids that failed the gate and were dropped. */
  dropped: string[];
  /** Why each dropped rule failed, in the gate's terms: the template, the failed gates and the counts the gate read. */
  droppedWhy: DroppedRule[];
}

export interface DroppedRule {
  rule: string;
  template: string;
  failed: GateName[];
  /** The places the rule matched in this repository. */
  matches: number;
  /** The matches that made a record (a node, an edge or a request site with a readable path). */
  emits: number;
  /** `init` names the rule: it matched somewhere, or its template is the repository's own dependency and proposed nothing. */
  named: boolean;
}

/** The recipe text of one template: its shell and the given rules. */
const templateText = (t: RecipeTemplate, rules: Record<string, unknown>[]): string =>
  JSON.stringify({ ...t.shell, rules });

/**
 * For each workspace dependency of the repo that has a template and that no approved rule names in `when.dependency`
 * (and, for a template with no dependency, when the repo has an app workspace), runs the template's rules through the gate (origin `template`) and stores the passing ones as `proposed` rules of
 * origin `template`, each with a `review` work item. A failing rule is dropped (`templateLines` says so). A rule id that already has a
 * row (proposed, approved or rejected) is left alone, so a second run adds nothing. Calls no model.
 */
export async function proposeFromTemplates(
  store: Store,
  paths: CodePlumbPaths,
  deps: GateDeps = {},
): Promise<TemplateProposal> {
  const out: TemplateProposal = { proposed: {}, dropped: [], droppedWhy: [] };
  const workspaces = store.listWorkspaces();
  const have = new Set(workspaces.flatMap((w) => w.deps));
  // An app workspace, or the one workspace of a single-package repo that is not a library.
  const hasApp =
    workspaces.some((w) => w.kind === "app") ||
    (workspaces.length === 1 && workspaces[0]?.kind !== "package");
  const repo = store.repo();

  const approved = new Set<string>();
  // The rules the repository already holds (approved in the recipe, or stored as proposed or approved; a rejected one too,
  // so it is not proposed again under another name) and, below, the rules proposed in this run: their signatures, each with the `when` of every holder. A
  // template rule that makes the same records is left out only where a holder covers it (see `covered`).
  const held = new Map<string, RecipeRule["when"][]>();
  const hold = (r: unknown) => {
    const sig = ruleSignature(r);
    held.set(sig, [...(held.get(sig) ?? []), whenOf(r)]);
  };
  // Every workspace that passes the candidate's `when` also passes the `when` of a held rule that makes the same records.
  const covered = (r: unknown): boolean => {
    const holders = held.get(ruleSignature(r));
    if (!holders) return false;
    const where = workspaces.filter((w) => whenApplies(whenOf(r), w, workspaces));
    return where.length > 0 && where.every((w) => holders.some((h) => whenApplies(h, w, workspaces)));
  };
  const working = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  if (working) {
    const states = ruleStates(working, loadRecipeLock(paths.root, { layer: "working" }).lock);
    for (const r of working.rules)
      if (states.get(r.id) === "approved") {
        hold(r);
        for (const d of whenDeps(r)) approved.add(d);
      }
  }
  const rows = store.db.prepare("SELECT rule_id, state, body FROM recipe_rules WHERE repo = ?").all(repo) as {
    rule_id: string;
    state: string;
    body: string;
  }[];
  const stored = new Set(rows.map((r) => r.rule_id));
  for (const r of rows) {
    if (r.state !== "approved" && r.state !== "proposed" && r.state !== "rejected") continue;
    try {
      const body = JSON.parse(r.body);
      hold(body);
      if (r.state === "approved") for (const d of whenDeps(body)) approved.add(d);
    } catch {
      // an unreadable body names no dependency
    }
  }
  const takenIds = new Set([...stored, ...(working?.rules.map((r) => r.id) ?? [])]);
  // A template rule is vetted data: it needs one match in this repository, not the model-rule minimum.
  const minMatches = Math.min(1, loadConfig(paths).recipes.minMatches);

  // The files as the index holds them: a site is held for the content hash of its file.
  const hashOf = new Map(store.mainFiles().map((f) => [f.path, f.contentHash]));
  const sitesOf = (all: readonly RequestSiteAt[], id: string): SiteLines => {
    const by = new Map<string, { hash: string; lines: number[] }>();
    for (const q of all) {
      const hash = hashOf.get(q.file);
      if (q.rule !== id || hash === undefined) continue;
      const e = by.get(q.file) ?? { hash, lines: [] };
      if (!e.lines.includes(q.line)) e.lines.push(q.line);
      by.set(q.file, e);
    }
    for (const e of by.values()) e.lines.sort((a, b) => a - b);
    return by;
  };
  const siteHolds = readTemplateSites(store);

  for (const t of RECIPE_TEMPLATES) {
    const named = t.dependency.filter((d) => have.has(d));
    if (t.dependency.length === 0 ? !hasApp : named.length === 0) continue;
    if (named.some((d) => approved.has(d))) continue;
    // A rule that finds and records what a held or already proposed rule does (the `openapi-mount` rule is the `hono-mount`
    // rule under another name) in every workspace it applies to is left out, without a line: it is not a dropped rule, and
    // keeping both would make the later one fail the gate's `yield` at `recipe adopt`. Where the holder does not apply
    // (a workspace that lists only `@hono/zod-openapi`), the rule is kept.
    const rules = t.rules.filter((r) => !takenIds.has(ruleId(r)) && !covered(r));
    if (rules.length === 0) continue;
    const text = templateText(t, rules);
    const parsed = parseRecipe(text).recipe;
    if (!parsed) continue;
    const requestSites: RequestSiteAt[] = [];
    const report: GateReport = await runGate(
      paths,
      text,
      { origin: "template", ruleIds: rules.map(ruleId), minMatches, requestSites },
      deps,
    );
    const passed = report.rules.filter((g) => g.passed);
    for (const g of report.rules) {
      if (g.passed) continue;
      out.dropped.push(g.id);
      out.droppedWhy.push({
        rule: g.id,
        template: t.id,
        failed: g.failed,
        // The count the yield read: the calls the receiver check turned away are not matches. (A rule whose every match
        // was turned away reports the matches it had.)
        matches: g.failed.includes("yield") ? g.matches - g.rejected || g.matches : g.matches,
        emits: g.emits,
        named: g.matches > 0 || (t.dependency.length > 0 && passed.length === 0),
      });
    }
    if (passed.length === 0) continue;
    const insertRule = store.db.prepare(
      `INSERT OR IGNORE INTO recipe_rules(repo, rule_id, revision, rule_hash, body, shell, state, origin, gate, drafted_by, promoted)
       VALUES (?, ?, 1, ?, ?, ?, 'proposed', 'template', ?, ?, 0)`,
    );
    const insertWork = store.db.prepare(
      `INSERT OR IGNORE INTO recipe_work(id, repo, task, target, reasons, priority, status)
       VALUES (?, ?, 'review', ?, ?, 0, 'pending')`,
    );
    store.tx(() => {
      for (const g of passed) {
        const rule = parsed.rules.find((r) => r.id === g.id);
        const raw = rules.find((r) => ruleId(r) === g.id);
        if (!rule || !raw) continue;
        insertRule.run(
          repo,
          g.id,
          ruleHash(rule),
          JSON.stringify(raw),
          JSON.stringify(t.shell),
          JSON.stringify(g),
          `template:${t.id}`,
        );
        insertWork.run(
          `review:${repo}:rule:${g.id}`,
          repo,
          ruleTarget(g.id, 1),
          JSON.stringify({ origin: "template", template: t.id }),
        );
        hold(raw);
        out.proposed[t.id] = [...(out.proposed[t.id] ?? []), g.id];
        // The sites a kept rule covers: `init` keeps them from the candidate detector while the rule waits for review.
        siteHolds.set(g.id, sitesOf(requestSites, g.id));
      }
    });
  }
  await refreshHeldSites(
    store,
    paths,
    deps,
    minMatches,
    new Set(Object.values(out.proposed).flat()),
    siteHolds,
    sitesOf,
  );
  writeTemplateSites(store, siteHolds);
  return out;
}

type SiteLines = Map<string, { hash: string; lines: number[] }>;
type RequestSiteAt = { rule: string; file: string; line: number };

/**
 * A rule that is still proposed from an earlier run has its sites read again for the files as they are now: an edited file
 * that still holds the covered calls is covered again, and a rule that no longer passes the gate holds nothing.
 */
async function refreshHeldSites(
  store: Store,
  paths: CodePlumbPaths,
  deps: GateDeps,
  minMatches: number,
  fresh: ReadonlySet<string>,
  holds: TemplateSites,
  sitesOf: (all: readonly RequestSiteAt[], id: string) => SiteLines,
): Promise<void> {
  const all = store.db
    .prepare(
      "SELECT rule_id, body, shell FROM recipe_rules WHERE repo = ? AND state = 'proposed' AND origin = 'template' ORDER BY rowid",
    )
    .all(store.repo()) as { rule_id: string; body: string; shell: string }[];
  // A rule the lock names is adopted (its row stays `proposed`): detection ignores its holds, so none are read again.
  const locked = loadRecipeLock(paths.root, { layer: "working" }).lock?.rules ?? {};
  const rows = all.filter((r) => !Object.hasOwn(locked, r.rule_id));
  const live = new Set(rows.map((r) => r.rule_id));
  for (const id of [...holds.keys()]) if (!live.has(id)) holds.delete(id);
  const byShell = new Map<string, { ids: string[]; rules: unknown[] }>();
  for (const r of rows) {
    if (fresh.has(r.rule_id)) continue;
    let body: unknown;
    try {
      body = JSON.parse(r.body);
    } catch {
      holds.delete(r.rule_id);
      continue;
    }
    const g = byShell.get(r.shell) ?? { ids: [], rules: [] };
    g.ids.push(r.rule_id);
    g.rules.push(body);
    byShell.set(r.shell, g);
  }
  for (const [shell, g] of byShell) {
    const requestSites: RequestSiteAt[] = [];
    const report = await runGate(
      paths,
      JSON.stringify({ ...(JSON.parse(shell) as object), rules: g.rules }),
      { origin: "template", ruleIds: g.ids, minMatches, requestSites, takenIds: [] },
      deps,
    );
    for (const id of g.ids) {
      if (report.rules.find((x) => x.id === id)?.passed) holds.set(id, sitesOf(requestSites, id));
      else holds.delete(id);
    }
  }
}

/** The dropped rules `templateLines` names; the rest are counted. */
const DROPPED_LINES = 5;

/** The counts behind one failed gate, in the gate's terms. Fixed text and numbers only. */
function failedText(d: DroppedRule, gate: GateName): string {
  const n = (c: number, one: string, many: string) => `${c} ${c === 1 ? one : many}`;
  if (gate === "min_matches") return `min_matches (${n(d.matches, "match", "matches")}, at least 1 needed)`;
  if (gate === "yield")
    return `yield (${n(d.matches, "match", "matches")}, ${n(d.emits, "record", "records")}, at least half of the matches must make one)`;
  return gate;
}

/**
 * One line per template that proposed rules, then one per dropped rule (the rule, the failed gates and the counts the
 * gate read; at most `DROPPED_LINES`, then a count of the rest). A rule is named when it matched somewhere in this
 * repository, or when its template is keyed on a dependency of the repository and proposed nothing (an axios instance
 * whose base comes from the environment matches no rule). A rule with no match in a template that proposed others, and
 * a rule of a platform-function template that matched nowhere, are not named: most repositories never call `fetch`.
 */
export const templateLines = (p: TemplateProposal): string[] => {
  const lines = Object.entries(p.proposed).map(
    ([id, ids]) => `recipe template: ${id}, ${ids.length} ${ids.length === 1 ? "rule" : "rules"} proposed`,
  );
  // The rules that matched somewhere come first (the ones that say something); `sort` is stable, so each group keeps its order.
  const why = (p.droppedWhy ?? [])
    .filter((d) => d.named)
    .sort((a, b) => Number(b.matches > 0) - Number(a.matches > 0));
  for (const d of why.slice(0, DROPPED_LINES))
    lines.push(
      `recipe template: ${d.template}, rule ${d.rule} dropped: ${d.failed.map((g) => failedText(d, g)).join("; ")}`,
    );
  if (why.length > DROPPED_LINES)
    lines.push(`recipe template: ${why.length - DROPPED_LINES} more rules dropped`);
  return lines;
};

/**
 * The recipe text the proposed template rules make together: the union of their shells (arrays are merged, the helpers
 * in the schema's order) and the rules in proposal order. `null` when nothing is proposed. Writing it to
 * `.codeplumb/recipe.json` and running `recipe adopt` approves it.
 */
export function proposedRecipeText(store: Store): string | null {
  const rows = store.db
    .prepare(
      "SELECT body, shell FROM recipe_rules WHERE repo = ? AND state = 'proposed' AND origin = 'template' ORDER BY rowid",
    )
    .all(store.repo()) as { body: string; shell: string }[];
  if (rows.length === 0) return null;
  const shell: Record<string, unknown> = {};
  const rules: unknown[] = [];
  for (const r of rows) {
    rules.push(JSON.parse(r.body));
    for (const [k, v] of Object.entries(JSON.parse(r.shell) as Record<string, unknown>)) {
      const prev = shell[k];
      shell[k] = Array.isArray(v) && Array.isArray(prev) ? [...new Set([...prev, ...v])] : (prev ?? v);
    }
  }
  const order = (h: unknown) => HELPER_NAMES.indexOf(h as (typeof HELPER_NAMES)[number]);
  if (Array.isArray(shell.helpers)) shell.helpers = [...shell.helpers].sort((a, b) => order(a) - order(b));
  return `${JSON.stringify({ ...shell, rules }, null, 2)}\n`;
}

/** A template's router rules whose routers none of `recipeRules` makes, with the template's rules that need them. */
export interface MissingRouter {
  router: string;
  /** The router rule as the template has it. */
  rule: unknown;
  needed_by: string[];
}

/**
 * A template's mount, verb and middleware rules make nothing without its router rule (a `router` emit with no `base`,
 * which only adds to a router). For each template of `ids`: its router rules that `recipeRules` lacks under any name.
 */
export function missingRouters(ids: readonly string[], recipeRules: readonly unknown[]): MissingRouter[] {
  const have = new Set(recipeRules.map(ruleSignature));
  const isRouter = (r: unknown) => {
    const emit = (r as { emit?: { kind?: string; base?: unknown } }).emit;
    return emit?.kind === "router" && emit.base === undefined;
  };
  return RECIPE_TEMPLATES.flatMap((t) => {
    const needed_by = ids.filter((id) => t.rules.some((r) => ruleId(r) === id && !isRouter(r)));
    if (needed_by.length === 0) return [];
    return t.rules
      .filter((r) => isRouter(r) && !have.has(ruleSignature(r)))
      .map((rule) => ({ router: ruleId(rule), rule, needed_by }));
  });
}
