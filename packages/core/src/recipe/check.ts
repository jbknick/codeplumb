import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@ast-grep/napi";
import { loadConfig } from "../config/index.js";
import { discoverFiles } from "../discover/index.js";
import { grammarAvailable } from "../lang/engine/grammar.js";
import { detectAllWorkspaces } from "../lang/index.js";
import { goPack } from "../lang/packs/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { RegexNeed } from "./clojure-match.js";
import {
  commonLanguageOf,
  commonRulesFor,
  constraintQueue,
  parseCommon,
  regexSession,
  runCommonExamples,
} from "./common.js";
import { listTextFiles } from "./data-access.js";
import { astLang, findRule, rulesFor, runExamples } from "./engine.js";
import { goRulesFor, isGoPath, runGoExamples } from "./go.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { matchText, runFailure, runTextExamples } from "./helpers/text-rules.js";
import { parseRecipe, RECIPE_PATH } from "./load.js";
import { isCommonRule, isGoRule, isTextRule } from "./schema.js";

/** What `codeplumb recipe check` reports for one rule. */
export interface RuleCheck {
  id: string;
  /** The rule passed its schema and ast-grep accepts it. */
  valid: boolean;
  examples: { passed: number; failed: string[] };
  /** Matches of the rule in this repository's files. */
  matches: number;
  /** Zero matches: a warning, never a failure (the rule may be for a construct the repo does not use yet). */
  warning?: string;
}

export interface RecipeCheck {
  rules: RuleCheck[];
  errors: string[];
}

/** Where a rule matched: repo-relative file and 1-based line. Collected by the gate; `recipe check` ignores it. */
export interface MatchSite {
  file: string;
  line: number;
}

export const recipeCheckOk = (c: RecipeCheck): boolean =>
  c.errors.length === 0 && c.rules.every((r) => r.valid && r.examples.failed.length === 0);

/**
 * Validates a recipe text: schema, every rule's examples, and how many matches each rule has in the repo. With
 * `sites`, the place of every match is added to it under the rule's id.
 */
export function checkRecipeText(
  paths: CodePlumbPaths,
  text: string,
  sites?: Map<string, MatchSite[]>,
): RecipeCheck {
  const loaded = parseRecipe(text);
  const out: RecipeCheck = { rules: [], errors: [...loaded.errors] };
  for (const id of loaded.skipped ?? []) {
    out.rules.push({ id, valid: false, examples: { passed: 0, failed: [] }, matches: 0 });
  }
  const recipe = loaded.recipe;
  if (!recipe) return out;

  const config = loadConfig(paths);
  const workspaces = detectAllWorkspaces(paths.root, config, paths.repo);
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const files = discoverFiles(paths, config, workspaces).filter(
    (f) => /\.(?:[cm]?[jt]sx?|go)$/.test(f.path) || commonLanguageOf(f.path) !== null,
  );

  const counts = new Map<string, number>(recipe.rules.map((r) => [r.id, 0]));
  const broken = new Map<string, string>();
  const session = regexSession();
  /** Matches of the common rules are counted once their regex constraints are tested, a batch of files at a time. */
  type Pending = { rule: { id: string }; needs?: readonly RegexNeed[] | undefined; line: number };
  const queue = constraintQueue<string, Pending>(session, (file, matches) => {
    for (const m of matches) {
      counts.set(m.rule.id, (counts.get(m.rule.id) ?? 0) + 1);
      if (!sites) continue;
      const list = sites.get(m.rule.id) ?? [];
      list.push({ file, line: m.line });
      sites.set(m.rule.id, list);
    }
  });
  for (const f of files) {
    const ws = f.workspaceId ? wsById.get(f.workspaceId) : undefined;
    if (!ws) continue;
    if (commonLanguageOf(f.path)) {
      const rules = commonRulesFor(recipe, ws, f.path, workspaces);
      if (rules.length === 0) continue;
      let parsed: ReturnType<typeof parseCommon> = null;
      try {
        parsed = parseCommon(f.path, readFileSync(join(paths.root, f.path), "utf8"), session);
      } catch {
        // deleted since it was discovered
      }
      if (!parsed) continue;
      const matches: Pending[] = [];
      for (const rule of rules) {
        if (broken.has(rule.id) || queue.failed.has(rule.id)) continue;
        const r = parsed.candidates(rule);
        if (r.error) broken.set(rule.id, r.error);
        for (const m of r.matches) matches.push({ rule, needs: m.needs, line: m.line });
      }
      queue.add(f.path, matches);
      continue;
    }
    const isGo = isGoPath(f.path);
    const rules = isGo
      ? goRulesFor(recipe, ws, f.path, workspaces)
      : rulesFor(recipe, ws, f.path, workspaces);
    if (rules.length === 0) continue;
    let root: ReturnType<ReturnType<typeof parse>["root"]>;
    try {
      const source = readFileSync(join(paths.root, f.path), "utf8");
      if (isGo && !grammarAvailable(goPack)) continue;
      root = parse(isGo ? ("go" as never) : astLang(f.path), source).root();
    } catch {
      continue;
    }
    for (const rule of rules) {
      const r = findRule(rule, root);
      if (r.error) broken.set(rule.id, r.error);
      counts.set(rule.id, (counts.get(rule.id) ?? 0) + r.nodes.length);
      if (sites) {
        const list = sites.get(rule.id) ?? [];
        for (const n of r.nodes) list.push({ file: f.path, line: n.range().start.line + 1 });
        sites.set(rule.id, list);
      }
    }
  }

  queue.flush();
  session.runner.close();
  for (const [id, error] of queue.failed) broken.set(id, error);

  for (const rule of recipe.rules) {
    const text = isTextRule(rule);
    // A recipe's own regular expressions run in a worker under a time budget, here as in the index.
    const runner = new RegexRunner();
    let error: string | undefined;
    let ex: { passed: number; failed: string[] };
    try {
      if (text) {
        const r = runTextExamples(runner, rule);
        ex = r;
        error = r.error ? `${r.error}` : undefined;
        if (!error) {
          let n = 0;
          const found: MatchSite[] = [];
          for (const f of listTextFiles(paths.root, rule.files)) {
            const m = matchText(runner, rule, f.text);
            if (!m.ok) {
              error = runFailure(m, runner);
              break;
            }
            n += m.matches.length;
            for (const hit of m.matches) found.push({ file: f.path, line: hit.line });
          }
          counts.set(rule.id, n);
          if (sites) sites.set(rule.id, found);
        }
        if (error) out.errors.push(`recipe rule ${rule.id} skipped: ${error}`);
      } else {
        const r = isGoRule(rule)
          ? runGoExamples(rule)
          : isCommonRule(rule)
            ? runCommonExamples(rule)
            : runExamples(rule);
        ex = r;
        error = r.error ?? broken.get(rule.id);
        if (error) {
          const who = rule.language === "clojure" ? "the matcher" : "ast-grep";
          out.errors.push(`recipe rule ${rule.id}: ${who} rejects the rule: ${error}`);
        }
        const decls = "receiverDecl" in rule.emit ? (rule.emit.receiverDecl ?? []) : [];
        for (const tpl of decls) {
          for (const snippet of rule.examples.match) {
            const m = runner.run(tpl.replaceAll("{prop}", "x"), "s", snippet, true);
            if (!m.ok) {
              error ??=
                m.reason === "invalid"
                  ? `invalid regex: ${m.error ?? ""}`
                  : `regex exceeded ${runner.jobBudgetMs} ms`;
              out.errors.push(`recipe rule ${rule.id} skipped: ${error}`);
            }
            if (!m.ok) break;
          }
          if (error) break;
        }
      }
    } finally {
      runner.close();
    }
    const matches = counts.get(rule.id) ?? 0;
    out.rules.push({
      id: rule.id,
      valid: error === undefined,
      examples: { passed: ex.passed, failed: ex.failed },
      matches,
      ...(matches === 0 ? { warning: "matches nothing in this repository" } : {}),
    });
  }
  out.rules.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** The text of `file` (default `.codeplumb/recipe.json` under the repo root), or null when it cannot be read. */
export function readRecipeFile(paths: CodePlumbPaths, file?: string): string | null {
  try {
    return readFileSync(join(file ? process.cwd() : paths.root, file ?? RECIPE_PATH), "utf8");
  } catch {
    return null;
  }
}

/** Reads `file` (default `.codeplumb/recipe.json` under the repo root) and checks it. */
export function checkRecipeFile(paths: CodePlumbPaths, file?: string): RecipeCheck {
  const text = readRecipeFile(paths, file);
  if (text === null) return { rules: [], errors: [`cannot read ${file ?? RECIPE_PATH}`] };
  return checkRecipeText(paths, text);
}
