import { applyDataAccess, sqlApplies } from "../recipe/data-access.js";
import {
  applyRecipe,
  type FileFacts,
  matchFile,
  type RequestSite,
  rulesFor,
  whenApplies,
} from "../recipe/engine.js";
import { type GoFacts, goRulesFor, isGoFacts, isGoPath, matchGoFile } from "../recipe/go.js";
import { applyGoRoutes } from "../recipe/go-routes.js";
import { CompletedBudget } from "../recipe/helpers/bounded-regex.js";
import { isTextRule } from "../recipe/schema.js";
import type { RuleStatRecord } from "../types.js";
import { type Adapter, type AdapterNode, cmp } from "./framework.js";

/**
 * What each rule did on this run: the matches it made in the files, and the nodes whose emits it made. A rule that
 * matched nothing is listed with zeros so a dead rule is visible. `unreadable` counts the nodes of the rule that carry
 * a `data.reason` (a name or path the recipe could not read), and a request site counts as a node there; recipe drift compares its share of `nodes` with 20%.
 */
function ruleStatsOf(
  files: readonly { facts: FileFacts | GoFacts | undefined }[],
  nodes: readonly AdapterNode[],
  requests: readonly RequestSite[] = [],
): RuleStatRecord[] {
  const stats = new Map<string, RuleStatRecord>();
  const of = (id: string): RuleStatRecord => {
    let r = stats.get(id);
    if (!r) {
      r = { ruleId: id, matches: 0, nodes: 0, unreadable: 0 };
      stats.set(id, r);
    }
    return r;
  };
  for (const f of files) for (const m of f.facts?.matches ?? []) of(m.rule.id).matches++;
  for (const n of nodes) {
    const unreadable = typeof n.data.reason === "string";
    for (const id of n.rules ?? []) {
      const r = of(id);
      r.nodes++;
      if (unreadable) r.unreadable++;
    }
  }
  // A request site is no node; it counts as one here, and as unreadable when no path could be read.
  for (const q of requests) {
    const r = of(q.rule);
    r.nodes++;
    if (q.unreadable !== undefined) r.unreadable++;
  }
  // Text rules (e.g. Prisma schemas) emit nodes during `link` without AST matches in `extract`: count their emitted
  // nodes as matches so `recipe drift` does not falsely flag them as `match_drop`.
  for (const r of stats.values()) if (r.matches === 0 && r.nodes > 0) r.matches = r.nodes;
  return [...stats.values()].sort((a, b) => cmp(a.ruleId, b.ruleId));
}

/**
 * The recipe adapter (spec section 9): routes, pages, endpoints, middleware, tables and the reads and writes of
 * tables from the repo's `.codeplumb/recipe.json`. It holds no framework or ORM knowledge. `extract` runs the rules of
 * the recipe on each file of a workspace the rules apply to; `link` runs the helpers across files (mounts and base
 * paths, file-system routes, table bindings, models, SQL text) and writes the nodes and edges. With no recipe it
 * does nothing. It reads TypeScript and Go files; a rule's `language` says which.
 */
export const recipeAdapter: Adapter<FileFacts | GoFacts> = {
  id: "recipe",
  languages: ["typescript", "go"],
  appliesTo: (ws, run) => {
    const recipe = run.recipe?.recipe;
    if (!recipe) return false;
    // A text rule or SQL text reads files outside the syntax-tree index and needs a file of the workspace to hold
    // its nodes, so every workspace takes part.
    if (recipe.helpers.includes("sql-text") || recipe.rules.some(isTextRule)) return true;
    return recipe.rules.some((r) => !isTextRule(r) && whenApplies(r.when, ws, run.workspaces));
  },
  mayMatch: (file) => {
    const recipe = file.recipe?.recipe;
    if (!recipe) return false;
    return (
      (isGoPath(file.path)
        ? goRulesFor(recipe, file.ws, file.path, file.workspaces).length > 0
        : rulesFor(recipe, file.ws, file.path, file.workspaces).length > 0) ||
      recipe.rules.some(isTextRule) ||
      (recipe.helpers.includes("sql-text") && (recipe.sql?.sqlFiles?.length ?? 0) > 0) ||
      sqlApplies(recipe, file.path, file.source)
    );
  },
  extract(ctx) {
    const facts = isGoPath(ctx.path) ? matchGoFile(ctx, ctx.recipe) : matchFile(ctx, ctx.recipe);
    return facts ? { facts } : {};
  },
  link(ctx) {
    const ts: { file: (typeof ctx.files)[number]["file"]; facts: FileFacts | undefined }[] = [];
    const go: { file: (typeof ctx.files)[number]["file"]; facts: GoFacts | undefined }[] = [];
    for (const f of ctx.files) {
      if (isGoPath(f.file.path)) go.push({ file: f.file, facts: isGoFacts(f.facts) ? f.facts : undefined });
      else ts.push({ file: f.file, facts: isGoFacts(f.facts) ? undefined : f.facts });
    }
    // One ceiling for the completed jobs of every receiver check of this run, whichever runner they use.
    const receiverBudget = new CompletedBudget();
    const routes = applyRecipe({
      root: ctx.root,
      repo: ctx.repo,
      workspaces: ctx.workspaces,
      recipe: ctx.recipe,
      files: ts,
      parsed: ctx.parsed,
      resolver: ctx.resolver,
      fileOf: ctx.file,
      receiverBudget,
    });
    const goRoutes = applyGoRoutes({
      repo: ctx.repo,
      recipe: ctx.recipe?.recipe ?? null,
      files: go,
      resolver: ctx.resolver,
      fileOf: ctx.file,
      receiverBudget,
    });
    const data = applyDataAccess({
      repo: ctx.repo,
      root: ctx.root,
      workspaces: ctx.workspaces,
      recipe: ctx.recipe?.recipe ?? null,
      files: ts,
      goFiles: go,
      resolver: ctx.resolver,
      fileOf: ctx.file,
      receiverBudget,
    });
    const nodes = [...routes.nodes, ...goRoutes.nodes, ...data.nodes];
    // One list for both languages, in the order the TypeScript sites already have.
    const requestSites = [...routes.requestSites, ...(goRoutes.requestSites ?? [])].sort(
      (a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.rule, b.rule),
    );
    const rejectedReceivers: Record<string, number> = { ...routes.rejectedReceivers };
    for (const [id, n] of Object.entries(goRoutes.rejectedReceivers ?? {}))
      rejectedReceivers[id] = (rejectedReceivers[id] ?? 0) + n;
    const timedOut = new Map(
      [...(routes.timedOut ?? []), ...(goRoutes.timedOut ?? []), ...(data.timedOut ?? [])].map(
        (t) => [t.rule, t.why] as const,
      ),
    );
    return {
      nodes,
      edges: [...routes.edges, ...goRoutes.edges, ...data.edges],
      ruleStats: ruleStatsOf(ctx.files, nodes, requestSites),
      requestSites,
      rejectedReceivers,
      timedOut: [...timedOut].sort(([a], [b]) => cmp(a, b)).map(([rule, why]) => ({ rule, why })),
    };
  },
};
