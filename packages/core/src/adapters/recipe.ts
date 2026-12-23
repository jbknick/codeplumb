import { type CommonFacts, commonLanguageOf, commonRulesFor, matchCommonFiles } from "../recipe/common.js";
import { applyCommonRoutes } from "../recipe/common-routes.js";
import { applyDataAccess, sqlApplies } from "../recipe/data-access.js";
import { applyRecipe, type FileFacts, matchFile, rulesFor, whenApplies } from "../recipe/engine.js";
import { type GoFacts, goRulesFor, isGoFacts, isGoPath, matchGoFile } from "../recipe/go.js";
import { applyGoRoutes } from "../recipe/go-routes.js";
import { RegexRunner } from "../recipe/helpers/bounded-regex.js";
import { applyMessages } from "../recipe/messages.js";
import { isTextRule } from "../recipe/schema.js";
import type { RuleStatRecord } from "../types.js";
import { type Adapter, type AdapterNode, cmp } from "./framework.js";

/** A common file is matched in `link`, in one regex session; `extract` only marks it. */
type Facts = FileFacts | GoFacts | { lang: "pending" } | CommonFacts;

/**
 * What each rule did on this run: the matches it made in the files, and the nodes whose emits it made. A rule that
 * matched nothing is listed with zeros so a dead rule is visible. `unreadable` counts the nodes of the rule that carry
 * a `data.reason` (a name or path the recipe could not read); recipe drift compares its share of `nodes` with 20%.
 */
function ruleStatsOf(
  files: readonly { facts: Facts | undefined }[],
  nodes: readonly AdapterNode[],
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
  for (const f of files)
    for (const m of f.facts && "matches" in f.facts ? f.facts.matches : []) of(m.rule.id).matches++;
  for (const n of nodes) {
    const unreadable = typeof n.data.reason === "string";
    for (const id of n.rules ?? []) {
      const r = of(id);
      r.nodes++;
      if (unreadable) r.unreadable++;
    }
  }
  return [...stats.values()].sort((a, b) => cmp(a.ruleId, b.ruleId));
}

/**
 * The recipe adapter (spec section 9): routes, pages, endpoints, middleware, tables and the reads and writes of
 * tables from the repo's `.codeplumb/recipe.json`. It holds no framework or ORM knowledge. `extract` runs the rules of
 * the recipe on each file of a workspace the rules apply to; `link` runs the helpers across files (mounts and base
 * paths, file-system routes, table bindings, models, SQL text) and writes the nodes and edges. With no recipe it
 * does nothing. It reads the files of every code language; a rule's `language` says which.
 */
export const recipeAdapter: Adapter<Facts> = {
  id: "recipe",
  languages: ["typescript", "go", "java", "python", "csharp", "rust", "clojure"],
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
      (commonLanguageOf(file.path)
        ? commonRulesFor(recipe, file.ws, file.path, file.workspaces).length > 0
        : isGoPath(file.path)
          ? goRulesFor(recipe, file.ws, file.path, file.workspaces).length > 0
          : rulesFor(recipe, file.ws, file.path, file.workspaces).length > 0) ||
      recipe.rules.some(isTextRule) ||
      (recipe.helpers.includes("sql-text") && (recipe.sql?.sqlFiles?.length ?? 0) > 0) ||
      sqlApplies(recipe, file.path, file.source)
    );
  },
  extract(ctx) {
    if (commonLanguageOf(ctx.path)) {
      const recipe = ctx.recipe?.recipe;
      const read =
        recipe &&
        (commonRulesFor(recipe, ctx.ws, ctx.path, ctx.workspaces).length > 0 ||
          sqlApplies(recipe, ctx.path, ctx.source));
      return read ? { facts: { lang: "pending" } } : {};
    }
    const facts = isGoPath(ctx.path) ? matchGoFile(ctx, ctx.recipe) : matchFile(ctx, ctx.recipe);
    return facts ? { facts } : {};
  },
  link(ctx) {
    type File = (typeof ctx.files)[number]["file"];
    const ts: { file: File; facts: FileFacts | undefined }[] = [];
    const go: { file: File; facts: GoFacts | undefined }[] = [];
    const rest: File[] = [];
    for (const f of ctx.files) {
      if (commonLanguageOf(f.file.path)) rest.push(f.file);
      else if (isGoPath(f.file.path))
        go.push({ file: f.file, facts: isGoFacts(f.facts) ? f.facts : undefined });
      else ts.push({ file: f.file, facts: f.facts as FileFacts | undefined });
    }
    const recipe = ctx.recipe?.recipe ?? null;
    // Every regular expression a recipe brings runs under this one budget, whatever supplies it.
    const runner = new RegexRunner();
    const common = recipe && rest.length > 0 ? matchCommonFiles(recipe, rest, runner) : [];
    const routes = applyRecipe({
      root: ctx.root,
      repo: ctx.repo,
      workspaces: ctx.workspaces,
      recipe: ctx.recipe,
      files: ts,
      parsed: ctx.parsed,
      resolver: ctx.resolver,
      fileOf: ctx.file,
    });
    const goRoutes = applyGoRoutes({
      repo: ctx.repo,
      recipe,
      files: go,
      resolver: ctx.resolver,
      fileOf: ctx.file,
    });
    const commonRoutes = applyCommonRoutes({ repo: ctx.repo, recipe, files: common, fileOf: ctx.file });
    const messages = applyMessages({
      repo: ctx.repo,
      ts: ts.map((f) => f.facts),
      go: go.map((f) => f.facts),
      common: common.map((f) => f.facts),
      fileOf: ctx.file,
    });
    const data = applyDataAccess({
      repo: ctx.repo,
      root: ctx.root,
      workspaces: ctx.workspaces,
      recipe,
      files: ts,
      goFiles: go,
      commonFiles: common,
      resolver: ctx.resolver,
      fileOf: ctx.file,
      runner,
    });
    runner.close();
    const parts = [routes, goRoutes, commonRoutes, messages, data];
    const nodes = parts.flatMap((p) => p.nodes ?? []);
    const matched = new Map(common.map((f) => [f.file.fileId, f.facts]));
    return {
      nodes,
      edges: parts.flatMap((p) => p.edges ?? []),
      routersUsed: commonRoutes.routersUsed ?? {},
      httpNamed: messages.httpNamed ?? {},
      ruleStats: ruleStatsOf(
        ctx.files.map((f) => (matched.has(f.file.fileId) ? { facts: matched.get(f.file.fileId) } : f)),
        nodes,
      ),
    };
  },
};
