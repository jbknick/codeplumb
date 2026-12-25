import { loadConfig } from "../config/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { type GateDeps, type GateReport, runGate } from "./gate.js";
import { loadRecipe, parseRecipe } from "./load.js";
import { loadRecipeLock, ruleHash, ruleStates } from "./lock.js";
import { HELPER_NAMES } from "./schema.js";
import axios from "./templates/axios.json" with { type: "json" };
import chi from "./templates/chi.json" with { type: "json" };
import drizzle from "./templates/drizzle.json" with { type: "json" };
import gin from "./templates/gin.json" with { type: "json" };
import hono from "./templates/hono.json" with { type: "json" };
import ky from "./templates/ky.json" with { type: "json" };
import platformFetch from "./templates/platform-fetch.json" with { type: "json" };
import tanstack from "./templates/tanstack.json" with { type: "json" };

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
const whenDeps = (r: unknown): string[] => {
  const when = (r as { when?: { dependency?: unknown } } | null)?.when;
  return asArray(when?.dependency).filter((d): d is string => typeof d === "string");
};

export interface TemplateProposal {
  /** Rule ids stored as `proposed`, per template id. */
  proposed: Record<string, string[]>;
  /** Rule ids that failed the gate and were dropped. */
  dropped: string[];
}

/** The recipe text of one template: its shell and the given rules. */
const templateText = (t: RecipeTemplate, rules: Record<string, unknown>[]): string =>
  JSON.stringify({ ...t.shell, rules });

/**
 * For each workspace dependency of the repo that has a template and that no approved rule names in `when.dependency`
 * (and, for a template with no dependency, when the repo has an app workspace), runs the template's rules through the gate (origin `template`) and stores the passing ones as `proposed` rules of
 * origin `template`, each with a `review` work item. Failing rules are dropped silently. A rule id that already has a
 * row (proposed, approved or rejected) is left alone, so a second run adds nothing. Calls no model.
 */
export async function proposeFromTemplates(
  store: Store,
  paths: CodePlumbPaths,
  deps: GateDeps = {},
): Promise<TemplateProposal> {
  const out: TemplateProposal = { proposed: {}, dropped: [] };
  const workspaces = store.listWorkspaces();
  const have = new Set(workspaces.flatMap((w) => w.deps));
  // An app workspace, or the one workspace of a single-package repo that is not a library.
  const hasApp =
    workspaces.some((w) => w.kind === "app") ||
    (workspaces.length === 1 && workspaces[0]?.kind !== "package");
  const repo = store.repo();

  const approved = new Set<string>();
  const working = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  if (working) {
    const states = ruleStates(working, loadRecipeLock(paths.root, { layer: "working" }).lock);
    for (const r of working.rules)
      if (states.get(r.id) === "approved") for (const d of whenDeps(r)) approved.add(d);
  }
  const rows = store.db.prepare("SELECT rule_id, state, body FROM recipe_rules WHERE repo = ?").all(repo) as {
    rule_id: string;
    state: string;
    body: string;
  }[];
  const stored = new Set(rows.map((r) => r.rule_id));
  for (const r of rows) {
    if (r.state !== "approved") continue;
    try {
      for (const d of whenDeps(JSON.parse(r.body))) approved.add(d);
    } catch {
      // an unreadable body names no dependency
    }
  }
  const takenIds = new Set([...stored, ...(working?.rules.map((r) => r.id) ?? [])]);
  // A template rule is vetted data: it needs one match in this repository, not the model-rule minimum.
  const minMatches = Math.min(1, loadConfig(paths).recipes.minMatches);

  for (const t of RECIPE_TEMPLATES) {
    const named = t.dependency.filter((d) => have.has(d));
    if (t.dependency.length === 0 ? !hasApp : named.length === 0) continue;
    if (named.some((d) => approved.has(d))) continue;
    const rules = t.rules.filter((r) => !takenIds.has(ruleId(r)));
    if (rules.length === 0) continue;
    const text = templateText(t, rules);
    const parsed = parseRecipe(text).recipe;
    if (!parsed) continue;
    const report: GateReport = await runGate(
      paths,
      text,
      { origin: "template", ruleIds: rules.map(ruleId), minMatches },
      deps,
    );
    const passed = report.rules.filter((g) => g.passed);
    for (const g of report.rules) if (!g.passed) out.dropped.push(g.id);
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
          `rule:${g.id}`,
          JSON.stringify({ origin: "template", template: t.id }),
        );
        out.proposed[t.id] = [...(out.proposed[t.id] ?? []), g.id];
      }
    });
  }
  return out;
}

/** One line per template that proposed rules; empty when none. */
export const templateLines = (p: TemplateProposal): string[] =>
  Object.entries(p.proposed).map(
    ([id, ids]) => `recipe template: ${id}, ${ids.length} ${ids.length === 1 ? "rule" : "rules"} proposed`,
  );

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
